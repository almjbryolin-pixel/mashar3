#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::{json, Value};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, Write},
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

#[derive(Default)]
struct WorkspaceRegistry(Mutex<HashSet<PathBuf>>);

struct BridgeWorker {
    stdin: Arc<Mutex<std::process::ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    child: Child,
}

impl Drop for BridgeWorker {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

#[derive(Default)]
struct CodexBridge {
    worker: Mutex<Option<BridgeWorker>>,
    next_id: AtomicU64,
}

impl CodexBridge {
    fn start_worker(&self, app: &AppHandle) -> Result<BridgeWorker, String> {
        let resource_script = app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?
            .join("python")
            .join("bridge.py");
        let dev_script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("python")
            .join("bridge.py");
        let script = if resource_script.is_file() {
            resource_script
        } else {
            dev_script
        };
        if !script.is_file() {
            return Err(format!("ملف جسر Python غير موجود: {}", script.display()));
        }

        let mut errors = Vec::new();
        let mut child = None;
        for (program, args) in [
            (
                "py.exe",
                vec![
                    "-3".to_string(),
                    "-u".to_string(),
                    script.display().to_string(),
                ],
            ),
            (
                "python.exe",
                vec!["-u".to_string(), script.display().to_string()],
            ),
            (
                "python",
                vec!["-u".to_string(), script.display().to_string()],
            ),
        ] {
            let mut command = Command::new(program);
            command
                .args(&args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            #[cfg(windows)]
            command.creation_flags(0x08000000);
            match command.spawn() {
                Ok(process) => {
                    child = Some(process);
                    break;
                }
                Err(error) => errors.push(format!("{program}: {error}")),
            }
        }
        let mut child = child.ok_or_else(|| {
            format!(
                "تعذر تشغيل جسر Python. ثبّت Python 3 أو أضف py.exe إلى PATH. {}",
                errors.join("; ")
            )
        })?;
        let stdin = child.stdin.take().ok_or("تعذر فتح قناة Python.")?;
        let stdout = child.stdout.take().ok_or("تعذر قراءة جسر Python.")?;
        let stdin = Arc::new(Mutex::new(stdin));
        let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);
        let app_reader = app.clone();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                match message.get("type").and_then(Value::as_str) {
                    Some("response") => {
                        if let Some(id) = message.get("id").and_then(Value::as_u64) {
                            if let Some(sender) = pending_reader
                                .lock()
                                .ok()
                                .and_then(|mut map| map.remove(&id))
                            {
                                let _ = sender.send(message);
                            }
                        }
                    }
                    Some("event") => {
                        if let Some(payload) = message.get("payload") {
                            let _ = app_reader.emit("codex-event", payload.clone());
                        }
                    }
                    _ => {}
                }
            }
            if let Ok(mut map) = pending_reader.lock() {
                for (_, sender) in map.drain() {
                    let _ = sender.send(json!({"error":"انتهى جسر Codex."}));
                }
            }
            let _ = app_reader.emit(
                "codex-event",
                json!({"method":"codex/disconnected","params":{}}),
            );
        });

        Ok(BridgeWorker {
            stdin,
            pending,
            child,
        })
    }

    fn call(&self, app: &AppHandle, command: &str, params: Value) -> Result<Value, String> {
        let mut slot = self.worker.lock().map_err(|_| "تعذر قفل جسر Codex.")?;
        let worker_finished = slot
            .as_mut()
            .and_then(|worker| worker.child.try_wait().ok())
            .flatten()
            .is_some();
        if worker_finished {
            *slot = None;
        }
        if slot.is_none() {
            *slot = Some(self.start_worker(app)?);
        }
        let worker = slot.as_ref().ok_or("تعذر بدء جسر Codex.")?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::channel();
        worker
            .pending
            .lock()
            .map_err(|_| "تعذر قفل طلبات Codex.")?
            .insert(id, sender);
        let request = json!({"id":id,"command":command,"params":params});
        let write_result = (|| {
            let mut stdin = worker.stdin.lock().map_err(|_| "تعذر قفل إدخال Python.")?;
            serde_json::to_writer(&mut *stdin, &request).map_err(|error| error.to_string())?;
            stdin.write_all(b"\n").map_err(|error| error.to_string())?;
            stdin.flush().map_err(|error| error.to_string())
        })();
        if let Err(error) = write_result {
            worker.pending.lock().ok().map(|mut map| map.remove(&id));
            return Err(format!("تعذر إرسال الطلب إلى جسر Codex: {error}"));
        }
        drop(slot);
        let response = receiver
            .recv_timeout(Duration::from_secs(190))
            .map_err(|_| "انتهت مهلة جسر Codex.".to_string())?;
        if let Some(error) = response.get("error").and_then(Value::as_str) {
            return Err(error.to_string());
        }
        Ok(response.get("result").cloned().unwrap_or(Value::Null))
    }
}

fn canonical_workspace(path: &str, registry: &WorkspaceRegistry) -> Result<PathBuf, String> {
    let root = Path::new(path)
        .canonicalize()
        .map_err(|error| format!("تعذر فتح مجلد مساحة العمل: {error}"))?;
    if !root.is_dir() {
        return Err("مساحة العمل المحددة ليست مجلداً.".into());
    }
    let registered = registry
        .0
        .lock()
        .map_err(|_| "تعذر التحقق من مساحة العمل.")?;
    if !registered.contains(&root) {
        return Err("يجب فتح المجلد أو اختياره أولاً قبل الوصول إليه.".into());
    }
    Ok(root)
}

fn resolve_workspace_path(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let relative_path = Path::new(relative);
    if relative_path.is_absolute()
        || relative_path.components().any(|part| {
            matches!(
                part,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err("المسار خارج مساحة العمل غير مسموح.".into());
    }
    let target = root.join(relative_path);
    let canonical = target
        .canonicalize()
        .map_err(|error| format!("المسار غير موجود: {error}"))?;
    if !canonical.starts_with(root) {
        return Err("لا يمكن الوصول إلى ملفات خارج مساحة العمل.".into());
    }
    Ok(canonical)
}

#[tauri::command]
fn choose_workspace_folder(app: AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .blocking_pick_folder()
        .map(|folder| folder.to_string())
}

#[tauri::command]
fn register_workspace(
    path: String,
    registry: State<'_, WorkspaceRegistry>,
) -> Result<String, String> {
    let root = Path::new(&path)
        .canonicalize()
        .map_err(|error| format!("تعذر فتح المجلد: {error}"))?;
    if !root.is_dir() {
        return Err("اختر مجلداً موجوداً.".into());
    }
    registry
        .0
        .lock()
        .map_err(|_| "تعذر تسجيل مساحة العمل.")?
        .insert(root.clone());
    Ok(root.to_string_lossy().into_owned())
}

#[tauri::command]
fn workspace_list_files(
    root: String,
    relative: String,
    registry: State<'_, WorkspaceRegistry>,
) -> Result<Vec<Value>, String> {
    let root = canonical_workspace(&root, &registry)?;
    let directory = if relative.is_empty() {
        root.clone()
    } else {
        resolve_workspace_path(&root, &relative)?
    };
    if !directory.is_dir() {
        return Err("المسار المحدد ليس مجلداً.".into());
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let metadata = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        if metadata.file_type().is_symlink()
            || [
                ".git",
                ".hg",
                ".svn",
                "node_modules",
                "target",
                ".venv",
                "venv",
                "dist",
                "build",
                ".next",
            ]
            .contains(&name.as_str())
        {
            continue;
        }
        let canonical = path.canonicalize().map_err(|error| error.to_string())?;
        if !canonical.starts_with(&root) {
            continue;
        }
        let relative_path = canonical
            .strip_prefix(&root)
            .map_err(|_| "المسار خارج مساحة العمل.")?
            .to_string_lossy()
            .replace('\\', "/");
        entries.push(json!({
            "name": name,
            "path": relative_path,
            "isDir": metadata.is_dir(),
            "size": if metadata.is_file() { Some(metadata.len()) } else { None },
        }));
    }
    entries.sort_by(|left, right| {
        let left_dir = left["isDir"].as_bool().unwrap_or(false);
        let right_dir = right["isDir"].as_bool().unwrap_or(false);
        right_dir.cmp(&left_dir).then_with(|| {
            left["name"]
                .as_str()
                .unwrap_or("")
                .to_lowercase()
                .cmp(&right["name"].as_str().unwrap_or("").to_lowercase())
        })
    });
    Ok(entries)
}

#[tauri::command]
fn workspace_read_file(
    root: String,
    relative: String,
    registry: State<'_, WorkspaceRegistry>,
) -> Result<Value, String> {
    let root = canonical_workspace(&root, &registry)?;
    let path = resolve_workspace_path(&root, &relative)?;
    if !path.is_file() {
        return Err("المسار المحدد ليس ملفاً.".into());
    }
    let size = fs::metadata(&path)
        .map_err(|error| error.to_string())?
        .len();
    if size > 5 * 1024 * 1024 {
        return Err("الملف أكبر من 5 ميغابايت ولا يمكن عرضه في المحرر.".into());
    }
    let content = fs::read_to_string(&path).map_err(|_| "الملف ثنائي أو لا يستخدم ترميز UTF-8.")?;
    Ok(json!({"path":relative,"content":content,"size":size}))
}

#[tauri::command]
fn codex_connect(app: AppHandle, bridge: State<'_, CodexBridge>) -> Result<Value, String> {
    bridge.call(&app, "connect", json!({}))
}

#[tauri::command]
fn codex_login(app: AppHandle, bridge: State<'_, CodexBridge>) -> Result<Value, String> {
    bridge.call(&app, "login", json!({}))
}

#[tauri::command]
fn codex_account_status(app: AppHandle, bridge: State<'_, CodexBridge>) -> Result<Value, String> {
    bridge.call(&app, "account_status", json!({}))
}

#[tauri::command]
fn codex_start_thread(
    app: AppHandle,
    bridge: State<'_, CodexBridge>,
    registry: State<'_, WorkspaceRegistry>,
    root: String,
    thread_id: Option<String>,
) -> Result<Value, String> {
    let root = canonical_workspace(&root, &registry)?;
    bridge.call(
        &app,
        "start_thread",
        json!({"workspace":root,"threadId":thread_id}),
    )
}

#[tauri::command]
fn codex_start_turn(
    app: AppHandle,
    bridge: State<'_, CodexBridge>,
    registry: State<'_, WorkspaceRegistry>,
    root: String,
    thread_id: String,
    text: String,
) -> Result<Value, String> {
    let root = canonical_workspace(&root, &registry)?;
    if text.trim().is_empty() || text.len() > 100_000 {
        return Err("اكتب رسالة لا تتجاوز 100 ألف حرف.".into());
    }
    bridge.call(
        &app,
        "start_turn",
        json!({"workspace":root,"threadId":thread_id,"text":text}),
    )
}

#[tauri::command]
fn codex_interrupt(
    app: AppHandle,
    bridge: State<'_, CodexBridge>,
    thread_id: String,
    turn_id: String,
) -> Result<Value, String> {
    bridge.call(
        &app,
        "interrupt",
        json!({"threadId":thread_id,"turnId":turn_id}),
    )
}

#[tauri::command]
fn codex_respond(
    app: AppHandle,
    bridge: State<'_, CodexBridge>,
    request_id: Value,
    decision: String,
) -> Result<Value, String> {
    if !["accept", "decline", "cancel"].contains(&decision.as_str()) {
        return Err("قرار الموافقة غير صالح.".into());
    }
    bridge.call(
        &app,
        "respond",
        json!({"requestId":request_id,"result":{"decision":decision}}),
    )
}

#[tauri::command]
fn workspace_review_changes(
    app: AppHandle,
    bridge: State<'_, CodexBridge>,
    registry: State<'_, WorkspaceRegistry>,
    root: String,
    snapshot_id: String,
) -> Result<Value, String> {
    let root = canonical_workspace(&root, &registry)?;
    bridge.call(
        &app,
        "review",
        json!({"workspace":root,"snapshotId":snapshot_id}),
    )
}

#[tauri::command]
fn workspace_finish_review(
    app: AppHandle,
    bridge: State<'_, CodexBridge>,
    registry: State<'_, WorkspaceRegistry>,
    root: String,
    snapshot_id: String,
    accept: bool,
) -> Result<Value, String> {
    let root = canonical_workspace(&root, &registry)?;
    bridge.call(
        &app,
        if accept { "accept" } else { "reject" },
        json!({"workspace":root,"snapshotId":snapshot_id}),
    )
}

#[tauri::command]
fn terminal_run(
    app: AppHandle,
    bridge: State<'_, CodexBridge>,
    registry: State<'_, WorkspaceRegistry>,
    root: String,
    command: String,
    approved: bool,
) -> Result<Value, String> {
    let root = canonical_workspace(&root, &registry)?;
    if command.trim().is_empty() || command.len() > 10_000 {
        return Err("اكتب أمراً صالحاً لا يتجاوز 10 آلاف حرف.".into());
    }
    bridge.call(
        &app,
        "run_terminal",
        json!({"workspace":root,"command":command,"approved":approved}),
    )
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(WorkspaceRegistry::default())
        .manage(CodexBridge::default())
        .invoke_handler(tauri::generate_handler![
            choose_workspace_folder,
            register_workspace,
            workspace_list_files,
            workspace_read_file,
            codex_connect,
            codex_login,
            codex_account_status,
            codex_start_thread,
            codex_start_turn,
            codex_interrupt,
            codex_respond,
            workspace_review_changes,
            workspace_finish_review,
            terminal_run,
        ])
        .run(tauri::generate_context!())
        .expect("تعذر تشغيل تطبيق إدارة المشاريع وCodex Workspace");
}
