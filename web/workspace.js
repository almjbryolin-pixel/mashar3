(() => {
  const STORE_KEY = 'mashari3-codex-workspaces-v1';
  const state = { workspaces: [], activeRoot: null, busy: false, authenticated: false, loginInProgress: false, turnId: null, snapshotId: null, currentAssistant: null, pendingCompletion: false, pendingApproval: null, approvalQueue: [], terminalCommand: null, fileTree: { expanded: new Set(), entries: new Map() } };
  const $ = selector => document.querySelector(selector);
  const api = window.__TAURI__?.core?.invoke;
  const html = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const active = () => state.workspaces.find(workspace => workspace.root === state.activeRoot) || null;
  const appInvoke = async (name, args = {}) => {
    if (!api) throw new Error('يجب تشغيل هذه الميزة من تطبيق سطح المكتب.');
    return api(name, args);
  };
  const save = () => localStorage.setItem(STORE_KEY, JSON.stringify({ workspaces: state.workspaces.map(({ root, name, threadId, messages, lastReview, pendingReview, terminalLog }) => ({ root, name, threadId, messages, lastReview, pendingReview, terminalLog })), activeRoot: state.activeRoot }));
  const setStatus = (label, kind = '') => { const pill = $('#codexStatus'); pill.className = `status-pill ${kind}`; pill.innerHTML = `<i></i>${html(label)}`; };
  const showLoginGate = show => {
    $('#codexLoginGate').classList.toggle('hidden', !show);
    $('#codexChatColumn').classList.toggle('login-required', show);
  };
  const message = (text, role = 'system') => {
    const workspace = active(); if (!workspace) return;
    workspace.messages ||= []; workspace.messages.push({ role, text, at: new Date().toISOString() }); save(); renderMessages();
  };
  const renderMessages = () => {
    const workspace = active(); const box = $('#chatMessages');
    if (!workspace) { box.innerHTML = '<div class="welcome-card"><div class="welcome-mark">⌘</div><h2>طوّر مشروعك مع Codex</h2><p>افتح مجلداً للبدء. سيعمل Codex داخل مساحة العمل المحددة فقط.</p></div>'; return; }
    const messages = workspace.messages || [];
    if (!messages.length) { box.innerHTML = '<div class="welcome-card"><div class="welcome-mark">⌘</div><h2>مساحة العمل جاهزة</h2><p>أرسل رسالة إلى Codex لبدء العمل على هذا المشروع.</p></div>'; return; }
    box.innerHTML = messages.map(item => `<article class="chat-message ${html(item.role)}"><div class="message-label">${item.role === 'user' ? 'أنت' : item.role === 'assistant' ? 'Codex' : 'النظام'}</div>${html(item.text || (item.role === 'assistant' ? 'يعمل Codex…' : ''))}</article>`).join('');
    box.scrollTop = box.scrollHeight;
  };
  const renderWorkspaceList = () => {
    const list = $('#workspaceList'); const tabs = $('#workspaceTabs');
    list.innerHTML = state.workspaces.map(workspace => `<button class="workspace-entry ${workspace.root === state.activeRoot ? 'active' : ''}" data-root="${html(workspace.root)}" title="${html(workspace.root)}"><span class="folder-mark">▰</span><span>${html(workspace.name)}</span></button>`).join('') || '<div class="pane-empty">افتح مجلداً لإضافته إلى قائمة مشاريعك.</div>';
    tabs.innerHTML = state.workspaces.map(workspace => `<button class="workspace-tab ${workspace.root === state.activeRoot ? 'active' : ''}" data-root="${html(workspace.root)}" title="${html(workspace.root)}">${html(workspace.name)}</button>`).join('');
    document.querySelectorAll('[data-root]').forEach(button => button.addEventListener('click', () => activateWorkspace(button.dataset.root)));
  };
  const renderFileTree = () => {
    const workspace = active(); const host = $('#fileExplorer');
    if (!workspace) { host.innerHTML = '<div class="pane-empty">افتح مجلداً لعرض الملفات.</div>'; return; }
    const entries = state.fileTree.entries;
    const renderPath = (parentPath, depth) => (entries.get(parentPath) || []).map(entry => {
      const open = state.fileTree.expanded.has(entry.path); const prefix = '　'.repeat(Math.min(depth, 6));
      const row = `<button class="file-row ${entry.isDir ? 'directory' : ''}" data-file="${html(entry.path)}" data-is-dir="${entry.isDir}" style="padding-right:${7 + depth * 10}px"><span class="file-icon">${entry.isDir ? (open ? '▾' : '▸') : '·'}</span><span class="file-name">${html(entry.name)}</span></button>`;
      return row + (entry.isDir && open ? renderPath(entry.path, depth + 1) : '');
    }).join('');
    host.innerHTML = renderPath('', 0) || '<div class="pane-empty">هذا المجلد فارغ.</div>';
    host.querySelectorAll('[data-file]').forEach(button => button.addEventListener('click', async () => {
      const path = button.dataset.file; const isDir = button.dataset.isDir === 'true';
      if (isDir) {
        if (state.fileTree.expanded.has(path)) state.fileTree.expanded.delete(path);
        else { state.fileTree.expanded.add(path); await loadFiles(path); }
        renderFileTree();
      } else showFile(path);
    }));
  };
  const loadFiles = async (relative = '') => {
    const workspace = active(); if (!workspace) return;
    try { state.fileTree.entries.set(relative, await appInvoke('workspace_list_files', { root: workspace.root, relative })); renderFileTree(); }
    catch (error) { terminalNotice(`تعذر تحميل الملفات: ${error.message || error}`); }
  };
  const showFile = async path => {
    const workspace = active(); if (!workspace) return;
    const panel = $('#filePreview'); panel.classList.remove('hidden'); panel.innerHTML = '<div class="pane-empty">جارٍ فتح الملف…</div>';
    try {
      const file = await appInvoke('workspace_read_file', { root: workspace.root, relative: path });
      panel.innerHTML = `<div class="file-preview-head"><span dir="ltr">${html(file.path)}</span><button class="icon-button" id="closeFilePreview" aria-label="إغلاق">×</button></div><pre>${html(file.content)}</pre>`;
      $('#closeFilePreview').addEventListener('click', () => panel.classList.add('hidden'));
    } catch (error) { panel.innerHTML = `<div class="pane-empty">${html(error.message || error)}</div>`; }
  };
  const terminalNotice = text => { const out = $('#terminalOutput'); out.textContent += `${out.textContent ? '\n' : ''}${text}`; out.scrollTop = out.scrollHeight; };
  const renderChanges = (review = active()?.lastReview) => {
    const list = $('#changesList'); const actions = $('#reviewActions'); const workspace = active();
    if (!workspace || !review?.changes?.length) {
      $('#changeCount').textContent = '0';
      list.innerHTML = `<div class="pane-empty">${review ? 'لا توجد تغييرات في هذه المهمة.' : 'ستظهر تغييرات Codex هنا بعد انتهاء المهمة.'}</div>`;
      actions.classList.add('hidden'); return;
    }
    $('#changeCount').textContent = String(review.changes.length);
    list.innerHTML = review.changes.map(change => {
      const diff = String(change.diff || '').split('\n').map(line => `<span class="${line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : ''}">${html(line)}</span>`).join('\n');
      const status = { added: 'جديد', modified: 'معدّل', deleted: 'محذوف' }[change.status] || change.status;
      return `<article class="change-card"><div class="change-file"><span>${html(change.path)}</span><small class="change-status ${html(change.status)}">${html(status)}</small></div><pre class="change-diff">${diff || 'لا يوجد فرق نصي متاح.'}</pre></article>`;
    }).join('');
    const pending = !!workspace.pendingReview;
    actions.classList.toggle('hidden', !pending);
    $('#acceptChangesBtn').disabled = !pending; $('#rejectChangesBtn').disabled = !pending;
  };
  const renderActive = async () => {
    const workspace = active(); renderWorkspaceList(); renderMessages(); renderChanges();
    const enabled = !!workspace;
    $('#chatWorkspaceName').textContent = workspace?.name || 'اختر مساحة عمل';
    $('#chatWorkspacePath').textContent = workspace?.root || 'المحادثات والتعديلات محفوظة لكل مشروع';
    $('#explorerRootName').textContent = workspace?.name || 'مستكشف الملفات';
    $('#terminalCwd').textContent = workspace?.root || 'يفتح داخل مساحة العمل';
    ['messageInput', 'sendMessageBtn', 'terminalInput', 'runTerminalBtn'].forEach(selector => { $(`#${selector}`).disabled = !enabled || state.busy || !state.authenticated; });
    $('#connectCodexBtn').disabled = state.busy; $('#codexLoginBtn').disabled = state.loginInProgress;
    $('#stopCodexBtn').classList.toggle('hidden', !state.busy); $('#stopCodexBtn').disabled = !state.busy;
    $('#terminalOutput').textContent = workspace?.terminalLog || (workspace ? `PowerShell · ${workspace.root}` : 'اختر مساحة عمل لبدء استخدام الطرفية.');
    state.fileTree.entries.clear(); state.fileTree.expanded.clear();
    if (workspace) await loadFiles(''); else renderFileTree();
  };
  const persistWorkspace = workspace => { save(); renderWorkspaceList(); };
  const activateWorkspace = async root => {
    if (state.busy) { terminalNotice('أوقف المهمة الحالية أو انتظر اكتمالها قبل تبديل المشروع.'); return; }
    state.activeRoot = root; state.snapshotId = null; state.turnId = null; state.currentAssistant = null; save();
    await renderActive();
    if (active()) connectCodex();
  };
  const openFolder = async () => {
    try {
      const path = await appInvoke('choose_workspace_folder'); if (!path) return;
      const root = await appInvoke('register_workspace', { path });
      let workspace = state.workspaces.find(item => item.root === root);
      if (!workspace) {
        const segments = root.replace(/\\/g, '/').split('/').filter(Boolean);
        workspace = { root, name: segments.at(-1) || root, threadId: null, messages: [], terminalLog: '', lastReview: null, pendingReview: null };
        state.workspaces.push(workspace);
      }
      state.activeRoot = root; save(); await renderActive(); connectCodex();
    } catch (error) { setStatus('تعذر فتح المجلد', 'error'); terminalNotice(error.message || String(error)); }
  };
  const connectCodex = async () => {
    const workspace = active();
    setStatus('جارٍ الاتصال…'); $('#connectCodexBtn').disabled = true;
    try {
      const connection = await appInvoke('codex_connect');
      state.authenticated = !!connection.authenticated;
      if (!state.authenticated) {
        showLoginGate(true); setStatus('يلزم تسجيل الدخول', 'error');
        $('#connectCodexBtn').textContent = 'تسجيل الدخول'; $('#connectCodexBtn').disabled = false;
        await renderActive(); return;
      }
      showLoginGate(false);
      if (workspace) {
        const thread = await appInvoke('codex_start_thread', { root: workspace.root, threadId: workspace.threadId || null });
        workspace.threadId = thread.threadId; persistWorkspace(workspace);
      }
      setStatus('Codex متصل', 'connected'); $('#connectCodexBtn').textContent = workspace ? 'متصل' : 'تم تسجيل الدخول';
      $('#connectCodexBtn').disabled = false;
      await renderActive();
    } catch (error) {
      setStatus('تعذر الاتصال', 'error'); $('#connectCodexBtn').disabled = false; $('#connectCodexBtn').textContent = 'إعادة الاتصال';
      if (!state.authenticated) showLoginGate(false);
      message(`تعذر الاتصال بـ Codex: ${error.message || error}`, 'system');
    }
  };
  const loginCodex = async () => {
    if (state.loginInProgress) return;
    state.loginInProgress = true; $('#codexLoginBtn').disabled = true;
    $('#codexLoginStatus').textContent = 'أكمل تسجيل الدخول في المتصفح، ثم سنكمل تلقائياً…';
    setStatus('بانتظار تسجيل الدخول…');
    try {
      await appInvoke('codex_login');
      for (let attempt = 0; attempt < 150; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        const account = await appInvoke('codex_account_status');
        if (account.authenticated) {
          state.authenticated = true; state.loginInProgress = false;
          $('#codexLoginStatus').textContent = 'تم تسجيل الدخول بنجاح.';
          await connectCodex(); return;
        }
      }
      throw new Error('انتهت مهلة تسجيل الدخول. أعد المحاولة بعد إكمالها في المتصفح.');
    } catch (error) {
      $('#codexLoginStatus').textContent = error.message || String(error);
      setStatus('تسجيل الدخول لم يكتمل', 'error');
    } finally {
      state.loginInProgress = false; $('#codexLoginBtn').disabled = false;
    }
  };
  const addAssistant = () => {
    const workspace = active(); workspace.messages ||= [];
    const item = { role: 'assistant', text: '', at: new Date().toISOString() }; workspace.messages.push(item); state.currentAssistant = item; save(); renderMessages();
  };
  const sendMessage = async () => {
    const workspace = active(); const input = $('#messageInput'); const text = input.value.trim();
    if (!workspace || !text || state.busy || workspace.pendingReview) return;
    if (!workspace.threadId) { await connectCodex(); if (!workspace.threadId) return; }
    workspace.messages ||= []; workspace.messages.push({ role: 'user', text, at: new Date().toISOString() }); addAssistant(); input.value = '';
    state.busy = true; state.pendingCompletion = false; state.snapshotId = null; state.turnId = null; $('#connectCodexBtn').disabled = true;
    renderMessages(); await renderActive(); setStatus('Codex يعمل…', 'connected');
    try {
      const result = await appInvoke('codex_start_turn', { root: workspace.root, threadId: workspace.threadId, text });
      state.snapshotId = result.snapshotId; state.turnId = result.turnId || null;
      (result.warnings || []).forEach(warning => message(`تنبيه المراجعة: ${warning}`, 'system'));
      save(); if (state.pendingCompletion) await completeTurn();
    } catch (error) {
      state.busy = false; state.currentAssistant.text = `تعذر بدء المهمة: ${error.message || error}`; state.currentAssistant.role = 'system'; state.currentAssistant = null; save(); renderMessages(); await renderActive(); setStatus('Codex متصل', 'connected');
    }
  };
  const appendAssistant = text => {
    if (!state.currentAssistant) addAssistant();
    state.currentAssistant.text += text; save();
    const box = $('#chatMessages'); const last = box.lastElementChild;
    if (last?.classList.contains('assistant')) { last.innerHTML = `<div class="message-label">Codex</div>${html(state.currentAssistant.text)}`; box.scrollTop = box.scrollHeight; }
  };
  const completeTurn = async () => {
    const workspace = active(); if (!workspace || state.reviewing) return;
    if (!state.snapshotId) { if (state.busy) state.pendingCompletion = true; return; }
    state.busy = true; state.pendingCompletion = false; state.reviewing = true; state.currentAssistant = null; $('#connectCodexBtn').disabled = true; $('#stopCodexBtn').classList.add('hidden');
    const snapshotId = state.snapshotId; state.snapshotId = null; state.turnId = null;
    try {
      const review = await appInvoke('workspace_review_changes', { root: workspace.root, snapshotId });
      workspace.lastReview = { ...review, status: review.changes.length ? 'pending' : 'accepted', createdAt: new Date().toISOString() };
      workspace.pendingReview = review.changes.length ? snapshotId : null;
      if (!review.changes.length) await appInvoke('workspace_finish_review', { root: workspace.root, snapshotId, accept: true });
      (review.warnings || []).forEach(warning => message(`تنبيه: ${warning}`, 'system'));
      if (review.changes.length) message(`اكتملت المهمة مع ${review.changes.length} ملفاً متغيراً. راجع الفروقات ثم اختر قبول أو رفض.`, 'system');
      else message('اكتملت المهمة، ولم تتغير ملفات مساحة العمل.', 'system');
      save(); renderChanges(); await loadFiles('');
    } catch (error) {
      message(`انتهت المهمة، لكن تعذرت مقارنة الملفات: ${error.message || error}. لم تُحذف ملفات اللقطة.`, 'system');
    }
    state.busy = false; state.reviewing = false; $('#connectCodexBtn').disabled = false;
    renderMessages(); await renderActive(); setStatus('Codex متصل', 'connected');
  };
  const acceptChanges = async accept => {
    const workspace = active(); if (!workspace?.pendingReview) return;
    $('#acceptChangesBtn').disabled = true; $('#rejectChangesBtn').disabled = true;
    try {
      const result = await appInvoke('workspace_finish_review', { root: workspace.root, snapshotId: workspace.pendingReview, accept });
      if (!accept && result.conflicts?.length) {
        message(`لم تُستعد ${result.conflicts.length} ملفاً لأن محتواها تغيّر بعد عرض المراجعة. لا تزال اللقطة متاحة؛ أعد المحاولة بعد حفظ عملك أو اقبل الحالة الحالية.`, 'system');
        $('#acceptChangesBtn').disabled = false; $('#rejectChangesBtn').disabled = false; return;
      }
      workspace.pendingReview = null; workspace.lastReview.status = accept ? 'accepted' : 'rejected';
      const restored = result.restored?.length || 0;
      message(accept ? 'تم قبول التغييرات. أصبحت التعديلات جزءاً من مساحة العمل.' : `تم رفض التغييرات واستعادة ${restored} ملفاً.`, 'system');
      save(); renderChanges(); await loadFiles(''); renderMessages();
    } catch (error) { message(`تعذرت مراجعة الملفات: ${error.message || error}`, 'system'); $('#acceptChangesBtn').disabled = false; $('#rejectChangesBtn').disabled = false; }
  };
  const stopTurn = async () => {
    const workspace = active(); if (!workspace?.threadId || !state.turnId) return;
    $('#stopCodexBtn').disabled = true;
    try { await appInvoke('codex_interrupt', { threadId: workspace.threadId, turnId: state.turnId }); }
    catch (error) {
      const details = String(error.message || error);
      if (/no active turn to interrupt/i.test(details)) {
        if (!state.currentAssistant?.text && state.currentAssistant) {
          state.currentAssistant.role = 'system';
          state.currentAssistant.text = 'لم يصل رد من Codex قبل انتهاء المهمة. تمت مزامنة الحالة؛ يمكنك إرسال الطلب مجدداً.';
          state.currentAssistant = null;
          save(); renderMessages();
        }
        await completeTurn();
        return;
      }
      message(`تعذر إيقاف المهمة: ${details}`, 'system'); $('#stopCodexBtn').disabled = false;
    }
  };
  const showApproval = payload => {
    if (!payload || payload.id == null) return;
    const params = payload.params || {}; const method = payload.method || 'طلب موافقة';
    const request = { id: payload.id, method, params };
    state.approvalQueue.push(request); showNextApproval();
  };
  const showNextApproval = () => {
    if (state.pendingApproval || !state.approvalQueue.length) return;
    const request = state.pendingApproval = state.approvalQueue.shift();
    const command = request.params.command || request.params.commandLine || request.params.cmd || '';
    const details = command || JSON.stringify(request.params, null, 2);
    $('#approvalTitle').textContent = request.method.includes('command') ? 'السماح بتشغيل أمر' : request.method.includes('fileChange') ? 'السماح بتغيير الملفات' : 'موافقة مطلوبة من Codex';
    $('#approvalDescription').textContent = request.method.includes('command') ? `سيطلب Codex تنفيذ هذا الأمر. ${request.params.cwd ? `المجلد: ${request.params.cwd}` : ''}` : 'راجع تفاصيل الطلب. لن يُنفّذ الإجراء قبل موافقتك الصريحة.';
    $('#approvalDetails').textContent = String(details).slice(0, 20000);
    $('#approvalDialog').showModal();
  };
  const answerApproval = async decision => {
    const request = state.pendingApproval; if (!request) return;
    state.pendingApproval = null; $('#approvalDialog').close();
    try { await appInvoke('codex_respond', { requestId: request.id, decision }); }
    catch (error) { message(`تعذر إرسال قرار الموافقة: ${error.message || error}`, 'system'); }
    showNextApproval();
  };
  const handleEvent = async payload => {
    if (!payload || typeof payload !== 'object') return;
    const method = payload.method || ''; const params = payload.params || {}; const workspace = active();
    if (payload.id != null && method) { showApproval(payload); return; }
    if (method === 'codex/disconnected') { setStatus('انقطع الاتصال', 'error'); return; }
    if (!workspace || params.threadId && params.threadId !== workspace.threadId) return;
    if (method === 'item/agentMessage/delta' || method.endsWith('/agentMessage/delta')) {
      appendAssistant(params.delta || params.text || ''); return;
    }
    if (method === 'item/completed' || method.endsWith('/item/completed')) {
      const item = params.item || {};
      if (item.type === 'agentMessage' && !state.currentAssistant?.text) {
        const text = (item.content || []).filter(part => part.type === 'text').map(part => part.text).join('');
        if (text) appendAssistant(text);
      }
      return;
    }
    if (method === 'turn/started' || method.endsWith('/turn/started')) {
      const turn = params.turn || {}; state.turnId = turn.id || state.turnId; return;
    }
    if (method === 'turn/completed' || method.endsWith('/turn/completed')) {
      const turn = params.turn || {}; state.turnId = turn.id || state.turnId;
      if (turn.status === 'failed' && (turn.error?.message || turn.error)) appendAssistant(`\n\n${turn.error.message || turn.error}`);
      await completeTurn(); return;
    }
    if (method === 'turn/failed' || method.endsWith('/turn/failed')) {
      appendAssistant(`\n\nتعذر إكمال المهمة: ${params.error?.message || params.message || 'خطأ غير معروف'}`); await completeTurn(); return;
    }
    if (method === 'turn/plan/updated') {
      const plan = params.plan || []; if (plan.length) terminalNotice(`خطة Codex: ${plan.map(step => step.step || step.title || '').filter(Boolean).join(' · ')}`);
    }
  };
  const runTerminal = async command => {
    const workspace = active(); if (!workspace || !command.trim()) return;
    state.terminalCommand = command; $('#terminalApprovalCommand').textContent = command; $('#terminalApprovalDialog').showModal();
  };
  const confirmTerminal = async () => {
    const workspace = active(); const command = state.terminalCommand; if (!workspace || !command) return;
    state.terminalCommand = null; $('#terminalApprovalDialog').close(); $('#runTerminalBtn').disabled = true;
    terminalNotice(`❯ ${command}`);
    try {
      const result = await appInvoke('terminal_run', { root: workspace.root, command, approved: true });
      terminalNotice(`${result.stdout || ''}${result.stderr ? `\n${result.stderr}` : ''}${result.exitCode !== undefined ? `\n[exit ${result.exitCode}]` : ''}`);
      workspace.terminalLog = $('#terminalOutput').textContent.slice(-50000); save();
    } catch (error) { terminalNotice(`تعذر تشغيل الأمر: ${error.message || error}`); }
    finally { $('#runTerminalBtn').disabled = false; $('#terminalInput').focus(); }
  };
  const init = async () => {
    document.querySelector('#codexModeBtn').addEventListener('click', () => {
      document.body.classList.toggle('codex-mode'); $('#codexWorkspace').classList.toggle('hidden', !document.body.classList.contains('codex-mode'));
      $('#crumbTitle').textContent = document.body.classList.contains('codex-mode') ? 'Codex Workspace' : 'كل المشاريع';
      if (document.body.classList.contains('codex-mode')) { renderWorkspaceList(); renderActive(); connectCodex(); }
    });
    $('#openWorkspaceBtn').addEventListener('click', openFolder); $('#addWorkspaceBtn').addEventListener('click', openFolder);
    $('#connectCodexBtn').addEventListener('click', connectCodex); $('#codexLoginBtn').addEventListener('click', loginCodex); $('#refreshFilesBtn').addEventListener('click', () => loadFiles(''));
    $('#sendMessageBtn').addEventListener('click', sendMessage);
    $('#messageInput').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendMessage(); } });
    $('#stopCodexBtn').addEventListener('click', stopTurn);
    $('#acceptChangesBtn').addEventListener('click', () => acceptChanges(true)); $('#rejectChangesBtn').addEventListener('click', () => acceptChanges(false));
    $('#terminalForm').addEventListener('submit', event => { event.preventDefault(); runTerminal($('#terminalInput').value).then(() => {}); });
    $('#confirmTerminalCommandBtn').addEventListener('click', confirmTerminal);
    ['#cancelTerminalApprovalBtn', '#denyTerminalCommandBtn'].forEach(selector => $(selector).addEventListener('click', () => { state.terminalCommand = null; $('#terminalApprovalDialog').close(); }));
    $('#terminalApprovalDialog').addEventListener('cancel', () => { state.terminalCommand = null; });
    $('#clearTerminalBtn').addEventListener('click', () => { $('#terminalOutput').textContent = ''; const workspace = active(); if (workspace) { workspace.terminalLog = ''; save(); } });
    $('#acceptApprovalBtn').addEventListener('click', () => answerApproval('accept'));
    $('#declineApprovalBtn').addEventListener('click', () => answerApproval('decline'));
    $('#closeApprovalBtn').addEventListener('click', () => answerApproval('decline'));
    $('#approvalDialog').addEventListener('cancel', event => { event.preventDefault(); answerApproval('decline'); });
    if (window.__TAURI__?.event?.listen) await window.__TAURI__.event.listen('codex-event', event => handleEvent(event.payload));
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
      for (const workspace of Array.isArray(saved.workspaces) ? saved.workspaces : []) {
        if (!workspace.root) continue;
        try { workspace.root = await appInvoke('register_workspace', { path: workspace.root }); state.workspaces.push({ messages: [], terminalLog: '', ...workspace }); }
        catch { /* Stale or unavailable folders are omitted; existing notes and projects are untouched. */ }
      }
      state.activeRoot = state.workspaces.some(item => item.root === saved.activeRoot) ? saved.activeRoot : state.workspaces[0]?.root || null;
      save(); renderWorkspaceList();
      if (state.activeRoot) await renderActive();
    } catch (error) { setStatus('المساحات غير متاحة', 'error'); }
  };
  init();
})();
