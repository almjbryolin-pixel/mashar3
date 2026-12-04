"""Tauri's local JSONL bridge to the official Codex App Server."""
from __future__ import annotations

import difflib
import hashlib
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import uuid
import webbrowser
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

_OUTPUT_LOCK = threading.Lock()
_APP_SERVER: "CodexServer | None" = None


def emit(payload: dict[str, Any]) -> None:
    with _OUTPUT_LOCK:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()


def redact(value: Any) -> Any:
    if isinstance(value, dict):
        sensitive = ("token", "secret", "password", "apikey", "authorization", "credential")
        result = {}
        for key, item in value.items():
            normalized = key.lower().replace("_", "").replace("-", "")
            result[key] = "[hidden]" if any(part in normalized for part in sensitive) else redact(item)
        return result
    if isinstance(value, list):
        return [redact(v) for v in value]
    if isinstance(value, str) and value.lower().startswith("bearer "):
        return "[hidden]"
    return value


def find_codex_command() -> list[str]:
    configured = os.environ.get("CODEX_CLI_PATH")
    if configured:
        candidate = Path(configured).expanduser()
        if candidate.is_file() and candidate.suffix.lower() == ".exe":
            return [str(candidate), "app-server", "--listen", "stdio://"]
        if candidate.is_file() and candidate.suffix.lower() == ".js":
            node = find_node()
            return [node, str(candidate), "app-server", "--listen", "stdio://"]

    codex_exe = shutil.which("codex.exe")
    if codex_exe:
        return [codex_exe, "app-server", "--listen", "stdio://"]

    appdata = Path(os.environ.get("APPDATA", Path.home() / "AppData/Roaming"))
    cli_js = appdata / "npm" / "node_modules" / "@openai" / "codex" / "bin" / "codex.js"
    if cli_js.is_file():
        return [find_node(), str(cli_js), "app-server", "--listen", "stdio://"]

    raise RuntimeError("تعذر العثور على Codex CLI الرسمي. تحقق من تثبيته أو من مسار CODEX_CLI_PATH.")


def find_node() -> str:
    node = shutil.which("node.exe") or shutil.which("node")
    candidates = [
        Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "nodejs" / "node.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "nodejs" / "node.exe",
    ]
    if node:
        return node
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    raise RuntimeError("Codex CLI يستخدم Node.js لكن مساره غير متاح. ثبّت Node.js أو أضفه إلى PATH.")


class CodexServer:
    def __init__(self) -> None:
        self.process = subprocess.Popen(
            find_codex_command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", bufsize=1,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        self._stderr_lock = threading.Lock()
        self._stderr_tail: list[str] = []
        threading.Thread(target=self._read_stderr, daemon=True, name="codex-app-server-stderr").start()
        self._write_lock = threading.Lock()
        self._pending: dict[int, queue.Queue[dict[str, Any]]] = {}
        self._pending_lock = threading.Lock()
        self._next_id = 1
        threading.Thread(target=self._read_loop, daemon=True, name="codex-app-server-reader").start()
        initialized = self.request("initialize", {"clientInfo": {
            "name": "mashai3-codex-workspace", "title": "Codex Workspace", "version": "1.0.3"
        }, "capabilities": {"experimentalApi": True}})
        self.notify("initialized", {})
        self.status = {"connected": True, "authenticated": False, "serverVersion": (initialized.get("serverInfo") or {}).get("version", "")}
        self.status.update(self.account_status())

    def account_status(self) -> dict[str, Any]:
        account = self.request("account/read", {})
        authenticated = bool(account.get("account") or account.get("authMode"))
        return {"authenticated": authenticated}

    def start_login(self) -> dict[str, Any]:
        result = self.request("account/login/start", {"type": "chatgpt"})
        auth_url = result.get("authUrl")
        parsed = urlparse(auth_url or "")
        host = (parsed.hostname or "").lower()
        if parsed.scheme != "https" or not (host == "openai.com" or host.endswith(".openai.com") or host == "chatgpt.com" or host.endswith(".chatgpt.com")):
            raise RuntimeError("أعاد خادم Codex رابط تسجيل دخول غير صالح.")
        if not webbrowser.open(auth_url):
            raise RuntimeError("تعذر فتح صفحة تسجيل الدخول في المتصفح الافتراضي.")
        return {"started": True}

    def _read_stderr(self) -> None:
        assert self.process.stderr is not None
        for line in self.process.stderr:
            with self._stderr_lock:
                self._stderr_tail.append(line.rstrip())
                del self._stderr_tail[:-12]

    def _stderr_details(self) -> str:
        with self._stderr_lock:
            details = "\n".join(self._stderr_tail)
        details = re.sub(r"(?i)(access[_ -]?token|refresh[_ -]?token|api[_ -]?key|password|secret|authorization)\s*[:=]\s*[^\s,;]+", r"\1=[hidden]", details)
        details = re.sub(r"(?i)bearer\s+[^\s,;]+", "Bearer [hidden]", details)
        details = re.sub(r"\b(?:sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_.-]{20,}|[A-Za-z0-9_-]{48,})\b", "[hidden]", details)
        return details[-1200:]

    def _read_loop(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            if "method" in message:
                emit({"type": "event", "payload": redact(message)})
                continue
            request_id = message.get("id")
            if isinstance(request_id, int):
                with self._pending_lock:
                    waiter = self._pending.get(request_id)
                if waiter:
                    waiter.put(message)
        error = {"error": {"message": "اتصال Codex App Server انتهى."}}
        with self._pending_lock:
            waiters = list(self._pending.values())
        for waiter in waiters:
            waiter.put(error)
        emit({"type": "event", "payload": {"method": "codex/disconnected", "params": {}}})

    def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        request_id = self._next_id
        self._next_id += 1
        waiter: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
        with self._pending_lock:
            self._pending[request_id] = waiter
        try:
            self._write({"id": request_id, "method": method, "params": params})
            response = waiter.get(timeout=180)
        except queue.Empty as exc:
            details = self._stderr_details()
            suffix = f"\nتفاصيل Codex CLI: {details}" if details else ""
            raise RuntimeError(f"انتهت مهلة طلب Codex: {method}.{suffix}") from exc
        finally:
            with self._pending_lock:
                self._pending.pop(request_id, None)
        if "error" in response:
            message = response["error"].get("message", "طلب Codex غير متاح")
            if self.process.poll() is not None:
                details = self._stderr_details()
                if details:
                    message = f"{message}\nتفاصيل Codex CLI: {details}"
            raise RuntimeError(str(message))
        return response.get("result", {})

    def notify(self, method: str, params: dict[str, Any]) -> None:
        self._write({"method": method, "params": params})

    def respond(self, request_id: int | str, result: dict[str, Any]) -> None:
        self._write({"id": request_id, "result": result})

    def _write(self, message: dict[str, Any]) -> None:
        if self.process.poll() is not None or self.process.stdin is None:
            raise RuntimeError("Codex App Server غير متصل.")
        with self._write_lock:
            self.process.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
            self.process.stdin.flush()

    def close(self) -> None:
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.process.kill()


def safe_root(value: str) -> Path:
    root = Path(value).expanduser().resolve(strict=True)
    if not root.is_dir():
        raise ValueError("مساحة العمل ليست مجلداً موجوداً.")
    return root


def snapshot_dir() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData/Local"))
    path = base / "Mashai3" / "codex-reviews"
    path.mkdir(parents=True, exist_ok=True)
    return path


def is_sensitive_path(relative: str) -> bool:
    parts = [part.lower() for part in Path(relative).parts]
    name = parts[-1] if parts else ""
    safe_env_examples = {".env.example", ".env.sample", ".env.template"}
    if any(part in {".ssh", ".aws", ".azure", ".gnupg", ".kube", "secrets", ".secrets"} for part in parts[:-1]):
        return True
    if name == ".env" or (name.startswith(".env.") and name not in safe_env_examples):
        return True
    if name in {".npmrc", ".pypirc", "credentials.json", "secrets.json", "id_rsa", "id_ed25519"}:
        return True
    return name.endswith((".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"))


def walk_files(root: Path):
    excluded = {".git", ".hg", ".svn", "node_modules", "target", ".venv", "venv", "dist", "build", ".next"}
    for directory, names, filenames in os.walk(root, followlinks=False):
        base = Path(directory)
        names[:] = [name for name in names if name not in excluded and not (base / name).is_symlink()]
        for name in filenames:
            path = base / name
            if path.is_symlink() or not path.is_file():
                continue
            try:
                resolved = path.resolve(strict=True)
                relative = resolved.relative_to(root).as_posix()
                if is_sensitive_path(relative):
                    continue
            except (OSError, ValueError):
                continue
            yield path, relative


def read_manifest(root: Path) -> tuple[dict[str, dict[str, Any]], list[str]]:
    manifest: dict[str, dict[str, Any]] = {}
    skipped: list[str] = []
    total = 0
    for path, relative in walk_files(root):
        if len(manifest) >= 20000:
            skipped.append("تجاوزت المساحة حد 20,000 ملف؛ قد لا تظهر كل التغييرات للمراجعة.")
            break
        try:
            size = path.stat().st_size
            if size > 10 * 1024 * 1024 or total + size > 120 * 1024 * 1024:
                skipped.append(f"تخطّي لقطة الملف الكبير: {relative}")
                continue
            data = path.read_bytes()
            total += len(data)
            manifest[relative] = {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}
        except OSError:
            skipped.append(f"تعذرت قراءة الملف للمراجعة: {relative}")
    return manifest, skipped


def make_snapshot(root_value: str) -> dict[str, Any]:
    root = safe_root(root_value)
    manifest, warnings = read_manifest(root)
    snapshot_id = uuid.uuid4().hex
    archive_path = snapshot_dir() / f"{snapshot_id}.zip"
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
        for relative in manifest:
            path = root.joinpath(*Path(relative).parts)
            archive.write(path, f"files/{relative}")
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
    return {"snapshotId": snapshot_id, "fileCount": len(manifest), "warnings": warnings}


def load_manifest(archive: zipfile.ZipFile) -> dict[str, dict[str, Any]]:
    return json.loads(archive.read("manifest.json").decode("utf-8"))


def changes_for(snapshot_id: str, root_value: str) -> dict[str, Any]:
    if not snapshot_id.isalnum() or len(snapshot_id) != 32:
        raise ValueError("معرّف لقطة التعديلات غير صالح.")
    root = safe_root(root_value)
    archive_path = snapshot_dir() / f"{snapshot_id}.zip"
    if not archive_path.is_file():
        raise FileNotFoundError("لقطة التعديلات غير موجودة أو انتهت صلاحيتها.")
    with zipfile.ZipFile(archive_path, "r") as archive:
        before = load_manifest(archive)
        current, warnings = read_manifest(root)
        paths = sorted(set(before) | set(current))
        changes = []
        after = {}
        for relative in paths:
            old, new = before.get(relative), current.get(relative)
            if old and new and old["sha256"] == new["sha256"]:
                continue
            path = root.joinpath(*Path(relative).parts)
            try:
                path.resolve(strict=False).relative_to(root)
            except ValueError:
                continue
            status = "added" if old is None else "deleted" if new is None else "modified"
            diff = ""
            if status != "deleted" and new and new["size"] <= 500_000:
                try:
                    new_bytes = path.read_bytes()
                    old_bytes = archive.read(f"files/{relative}") if old else b""
                    old_text, new_text = old_bytes.decode("utf-8").splitlines(keepends=True), new_bytes.decode("utf-8").splitlines(keepends=True)
                    diff = "".join(difflib.unified_diff(old_text, new_text, fromfile=f"a/{relative}" if old else "/dev/null", tofile=f"b/{relative}", n=3))[:30000]
                except (UnicodeDecodeError, KeyError, OSError):
                    diff = "ملف ثنائي أو كبير؛ راجع الملف من مستكشف المشروع."
            elif status == "deleted" and old:
                try:
                    old_text = archive.read(f"files/{relative}").decode("utf-8").splitlines(keepends=True)
                    diff = "".join(difflib.unified_diff(old_text, [], fromfile=f"a/{relative}", tofile="/dev/null", n=3))[:30000]
                except (UnicodeDecodeError, KeyError):
                    diff = "تم حذف ملف ثنائي؛ يمكن استعادته عند رفض التغييرات."
            changes.append({"path": relative, "status": status, "diff": diff, "beforeHash": old.get("sha256") if old else None, "afterHash": new.get("sha256") if new else None})
            after[relative] = new
        (snapshot_dir() / f"{snapshot_id}.review.json").write_text(json.dumps({"root": str(root), "after": after}, ensure_ascii=False), encoding="utf-8")
    return {"snapshotId": snapshot_id, "changes": changes, "warnings": warnings}


def finalize_snapshot(snapshot_id: str, root_value: str, restore: bool) -> dict[str, Any]:
    if not snapshot_id.isalnum() or len(snapshot_id) != 32:
        raise ValueError("معرّف لقطة التعديلات غير صالح.")
    root = safe_root(root_value)
    base = snapshot_dir()
    archive_path, review_path = base / f"{snapshot_id}.zip", base / f"{snapshot_id}.review.json"
    if not archive_path.is_file() or not review_path.is_file():
        raise FileNotFoundError("لقطة المراجعة غير متاحة.")
    review = json.loads(review_path.read_text(encoding="utf-8"))
    if Path(review["root"]).resolve() != root:
        raise ValueError("لقطة المراجعة تخص مساحة عمل أخرى.")
    conflicts, restored = [], []
    with zipfile.ZipFile(archive_path, "r") as archive:
        before = load_manifest(archive)
        after = review["after"]
        if restore:
            for relative in sorted(set(before) | set(after)):
                old, expected = before.get(relative), after.get(relative)
                if (old and expected and old["sha256"] == expected["sha256"]) or (old is None and expected is None):
                    continue
                target = root.joinpath(*Path(relative).parts)
                try:
                    target.resolve(strict=False).relative_to(root)
                    if target.is_symlink():
                        raise ValueError("رابط رمزي");
                    actual_hash = hashlib.sha256(target.read_bytes()).hexdigest() if target.is_file() else None
                except (ValueError, OSError):
                    conflicts.append(relative)
                    continue
                expected_hash = expected.get("sha256") if expected else None
                original_hash = old.get("sha256") if old else None
                if actual_hash != expected_hash:
                    if actual_hash == original_hash:
                        continue
                    conflicts.append(relative)
                    continue
                try:
                    if old is None:
                        if target.exists():
                            target.unlink()
                    else:
                        target.parent.mkdir(parents=True, exist_ok=True)
                        content = archive.read(f"files/{relative}")
                        fd, temp_name = tempfile.mkstemp(prefix=".codex-restore-", dir=target.parent)
                        with os.fdopen(fd, "wb") as temp_file:
                            temp_file.write(content)
                        os.replace(temp_name, target)
                    restored.append(relative)
                except OSError:
                    conflicts.append(relative)
    if not conflicts or not restore:
        archive_path.unlink(missing_ok=True)
        review_path.unlink(missing_ok=True)
    return {"restored": restored, "conflicts": conflicts, "accepted": not restore}


def discard_snapshot(snapshot_id: str) -> None:
    if not snapshot_id.isalnum() or len(snapshot_id) != 32:
        return
    base = snapshot_dir()
    (base / f"{snapshot_id}.zip").unlink(missing_ok=True)
    (base / f"{snapshot_id}.review.json").unlink(missing_ok=True)


def start_thread(server: CodexServer, root_value: str, thread_id: str | None) -> dict[str, Any]:
    root = safe_root(root_value)
    developer_instructions = (
        "Work only in the selected workspace. Do not inspect, copy, print, or modify credentials, "
        "environment files, private keys, or cloud credential stores unless the user explicitly "
        "requests that specific file. Never include secret values in messages or tool output."
    )
    if thread_id:
        result = server.request("thread/resume", {
            "threadId": thread_id,
            "cwd": str(root),
            "approvalPolicy": "on-request",
            "sandbox": "workspace-write",
            "developerInstructions": developer_instructions,
        })
    else:
        result = server.request("thread/start", {
            "cwd": str(root),
            "approvalPolicy": "on-request",
            "sandbox": "workspace-write",
            "developerInstructions": developer_instructions,
        })
    thread = result.get("thread") or {}
    if not thread.get("id"):
        raise RuntimeError("لم يُرجع Codex App Server معرّف المحادثة.")
    return {"threadId": thread["id"], "title": thread.get("name") or root.name}


def start_turn(server: CodexServer, root_value: str, thread_id: str, text: str) -> dict[str, Any]:
    root = safe_root(root_value)
    snapshot = make_snapshot(str(root))
    try:
        result = server.request("turn/start", {
            "threadId": thread_id,
            "input": [{"type": "text", "text": text}],
            "cwd": str(root),
            "approvalPolicy": "on-request",
            "sandboxPolicy": {"type": "workspaceWrite", "writableRoots": [str(root)], "networkAccess": False},
        })
    except Exception:
        discard_snapshot(snapshot["snapshotId"])
        raise
    turn = result.get("turn") or {}
    return {"turnId": turn.get("id"), "snapshotId": snapshot["snapshotId"], "warnings": snapshot["warnings"]}


def handle(command: str, params: dict[str, Any]) -> Any:
    global _APP_SERVER
    if command in ("connect", "login", "account_status"):
        if _APP_SERVER is None or _APP_SERVER.process.poll() is not None:
            _APP_SERVER = CodexServer()
        if command == "login":
            return _APP_SERVER.start_login()
        if command == "account_status":
            _APP_SERVER.status.update(_APP_SERVER.account_status())
        return _APP_SERVER.status
    if command == "shutdown":
        if _APP_SERVER is not None:
            _APP_SERVER.close()
            _APP_SERVER = None
        return {"stopped": True}
    if command == "run_terminal":
        root = safe_root(params["workspace"])
        command_line = str(params.get("command", "")).strip()
        if not command_line:
            raise ValueError("اكتب أمراً لتشغيله.")
        if not params.get("approved", False):
            return {"requiresApproval": True, "command": command_line}
        result = subprocess.run(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command_line], cwd=root, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, shell=False)
        return {"exitCode": result.returncode, "stdout": result.stdout[-50000:], "stderr": result.stderr[-50000:]}
    if command == "snapshot":
        return make_snapshot(params["workspace"])
    if command == "review":
        return changes_for(params["snapshotId"], params["workspace"])
    if command in ("accept", "reject"):
        return finalize_snapshot(params["snapshotId"], params["workspace"], command == "reject")
    if command == "respond":
        if _APP_SERVER is None:
            raise RuntimeError("Codex App Server غير متصل.")
        _APP_SERVER.respond(params["requestId"], params["result"])
        return {"sent": True}
    if command == "start_thread":
        if _APP_SERVER is None:
            raise RuntimeError("اتصل بـ Codex أولاً.")
        return start_thread(_APP_SERVER, params["workspace"], params.get("threadId"))
    if command == "start_turn":
        if _APP_SERVER is None:
            raise RuntimeError("اتصل بـ Codex أولاً.")
        return start_turn(_APP_SERVER, params["workspace"], params["threadId"], params["text"])
    if command == "interrupt":
        if _APP_SERVER is None:
            return {"interrupted": False}
        return _APP_SERVER.request("turn/interrupt", {"threadId": params["threadId"], "turnId": params["turnId"]})
    raise ValueError("أمر جسر غير معروف.")


def serve() -> None:
    for line in sys.stdin:
        try:
            request = json.loads(line)
            request_id, command = request.get("id"), request.get("command")
            params = request.get("params") or {}
            def run() -> None:
                try:
                    emit({"type": "response", "id": request_id, "result": handle(command, params)})
                except Exception as exc:
                    emit({"type": "response", "id": request_id, "error": str(exc)})
            threading.Thread(target=run, daemon=True).start()
        except Exception as exc:
            emit({"type": "response", "id": None, "error": str(exc)})


if __name__ == "__main__":
    serve()
