const STORAGE_KEY = 'mashari3-data-v1';
const state = { projects: [], selectedProjectId: null, activeNoteId: null, query: '' };
const content = document.querySelector('#content');
const projectList = document.querySelector('#projectList');
const projectDialog = document.querySelector('#projectDialog');

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    state.projects = Array.isArray(saved.projects) ? saved.projects : [];
    state.selectedProjectId = saved.selectedProjectId || null;
    state.activeNoteId = saved.activeNoteId || null;
  } catch { state.projects = []; }
}
function save() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ projects: state.projects, selectedProjectId: state.selectedProjectId, activeNoteId: state.activeNoteId }));
  render();
}
function id() { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; }
function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function dateLabel(value) {
  return new Intl.DateTimeFormat('ar', { day: 'numeric', month: 'short' }).format(new Date(value));
}
function matches(project) {
  const query = state.query.trim().toLocaleLowerCase('ar');
  return !query || `${project.name} ${project.description} ${project.notes.map(note => `${note.title} ${note.body}`).join(' ')}`.toLocaleLowerCase('ar').includes(query);
}
function renderSidebar() {
  document.querySelector('#projectCount').textContent = state.projects.length;
  projectList.innerHTML = state.projects.map(project => `<button class="project-link ${project.id === state.selectedProjectId ? 'selected' : ''}" data-project="${escapeHtml(project.id)}"><i class="project-dot"></i><span>${escapeHtml(project.name)}</span><small class="project-note-count">${project.notes.length}</small></button>`).join('');
  projectList.querySelectorAll('[data-project]').forEach(button => button.addEventListener('click', () => openProject(button.dataset.project)));
}
function projectCard(project) {
  return `<article class="project-card" data-open="${escapeHtml(project.id)}"><div class="card-top"><span class="card-icon">▱</span><button class="card-menu" data-delete-project="${escapeHtml(project.id)}" aria-label="حذف المشروع" title="حذف المشروع">···</button></div><h3>${escapeHtml(project.name)}</h3><p>${escapeHtml(project.description || 'لا يوجد وصف لهذا المشروع بعد')}</p><div class="card-bottom"><span>${project.notes.length} ملاحظات</span><span>آخر تحديث ${dateLabel(project.updatedAt)}</span></div></article>`;
}
function bindCards() {
  content.querySelectorAll('[data-open]').forEach(card => card.addEventListener('click', event => {
    if (event.target.closest('[data-delete-project]')) return;
    openProject(card.dataset.open);
  }));
  content.querySelectorAll('[data-delete-project]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation(); deleteProject(button.dataset.deleteProject);
  }));
}
function renderHome() {
  const visible = state.projects.filter(matches);
  document.querySelector('#crumbTitle').textContent = state.query ? 'نتائج البحث' : 'كل المشاريع';
  const noteCount = state.projects.reduce((total, project) => total + project.notes.length, 0);
  content.innerHTML = `<div class="page-heading"><div><div class="eyebrow">أهلاً بك في مساحة عملك</div><h1>${state.query ? 'نتائج البحث' : 'كل المشاريع'}</h1><p>نظّم أفكارك وتابع تفاصيل كل مشروع في مكان واحد.</p></div></div>
    <div class="stats"><div class="stat"><strong>${state.projects.length}</strong><span>مشروع</span></div><div class="stat"><strong>${noteCount}</strong><span>ملاحظة</span></div></div>
    <div class="section-title">${state.query ? 'المشاريع المطابقة' : 'مشاريعك'}</div>
    ${visible.length ? `<div class="project-grid">${visible.map(projectCard).join('')}</div>` : `<div class="empty-state"><div class="empty-symbol">${state.query ? '⌕' : '＋'}</div><h2>${state.query ? 'لا توجد نتائج' : 'ابدأ بمشروعك الأول'}</h2><p>${state.query ? 'جرّب البحث بكلمات مختلفة.' : 'أنشئ مشروعاً جديداً وأضف إليه ملاحظاتك وأفكارك.'}</p>${state.query ? '' : '<button class="button primary" id="emptyNewProject">＋ مشروع جديد</button>'}</div>`}`;
  bindCards();
  document.querySelector('#emptyNewProject')?.addEventListener('click', showProjectDialog);
}
function renderProject() {
  const project = state.projects.find(item => item.id === state.selectedProjectId);
  if (!project) { state.selectedProjectId = null; renderHome(); return; }
  document.querySelector('#crumbTitle').textContent = project.name;
  const notes = project.notes.filter(note => !state.query || `${note.title} ${note.body}`.toLocaleLowerCase('ar').includes(state.query.toLocaleLowerCase('ar')));
  let active = project.notes.find(note => note.id === state.activeNoteId);
  if (!active || (state.query && !notes.includes(active))) active = notes[0] || null;
  state.activeNoteId = active?.id || null;
  content.innerHTML = `<div class="page-heading"><div><div class="eyebrow">مشروعك</div><h1>${escapeHtml(project.name)}</h1><p>تابع تفاصيلك واحتفظ بكل أفكارك هنا.</p></div><button class="button primary" id="addNote">＋ ملاحظة جديدة</button></div>
    <div class="workspace"><section class="workspace-info"><h1>${escapeHtml(project.name)}</h1><p>${escapeHtml(project.description || 'أضف وصفاً للمشروع عند إنشائه لمساعدتك على تذكّر هدفك.')}</p><div class="project-meta">أُنشئ في ${dateLabel(project.createdAt)} · ${project.notes.length} ملاحظات</div>
      <div class="section-title">الملاحظات ${state.query ? 'المطابقة' : ''}</div>
      ${notes.length ? notes.map(note => `<button class="project-link ${note.id === active?.id ? 'selected' : ''}" data-note="${escapeHtml(note.id)}"><i class="project-dot"></i><span>${escapeHtml(note.title || 'ملاحظة بدون عنوان')}</span></button>`).join('') : '<small style="color:#999;font-size:10px">لا توجد ملاحظات بعد.</small>'}
    </section><section class="notes-panel"><div class="notes-head"><h2>${active ? 'محرر الملاحظة' : 'ملاحظات المشروع'}</h2><span>${active ? `آخر تعديل ${dateLabel(active.updatedAt)}` : ''}</span></div>${active ? `<div class="note-editor"><input class="note-title" id="noteTitle" maxlength="100" value="${escapeHtml(active.title)}" placeholder="عنوان الملاحظة"><textarea class="note-body" id="noteBody" placeholder="اكتب أفكارك وملاحظاتك هنا…">${escapeHtml(active.body)}</textarea><div class="note-toolbar"><small>يتم الحفظ تلقائياً</small><button class="delete-note" id="deleteNote">حذف هذه الملاحظة</button></div></div>` : `<div class="empty-state" style="margin:18px;border:0"><div class="empty-symbol">✎</div><h2>مساحة لأفكارك</h2><p>أنشئ ملاحظة جديدة لهذا المشروع.</p><button class="button primary" id="addFirstNote">＋ ملاحظة جديدة</button></div>`}</section></div>`;
  content.querySelectorAll('[data-note]').forEach(button => button.addEventListener('click', () => { state.activeNoteId = button.dataset.note; render(); }));
  document.querySelector('#addNote')?.addEventListener('click', createNote);
  document.querySelector('#addFirstNote')?.addEventListener('click', createNote);
  document.querySelector('#deleteNote')?.addEventListener('click', () => deleteNote(project, active));
  const updateNote = () => {
    active.title = document.querySelector('#noteTitle').value;
    active.body = document.querySelector('#noteBody').value;
    active.updatedAt = new Date().toISOString(); project.updatedAt = active.updatedAt;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ projects: state.projects, selectedProjectId: state.selectedProjectId, activeNoteId: state.activeNoteId }));
    const noteButton = content.querySelector(`[data-note="${CSS.escape(active.id)}"] span`);
    if (noteButton) noteButton.textContent = active.title || 'ملاحظة بدون عنوان';
    const time = content.querySelector('.notes-head span'); if (time) time.textContent = `آخر تعديل ${dateLabel(active.updatedAt)}`;
    renderSidebar();
  };
  document.querySelector('#noteTitle')?.addEventListener('input', updateNote);
  document.querySelector('#noteBody')?.addEventListener('input', updateNote);
}
function render() {
  renderSidebar();
  if (state.selectedProjectId && !state.query) renderProject();
  else if (state.selectedProjectId && state.query && state.projects.find(project => project.id === state.selectedProjectId)?.notes.some(note => `${note.title} ${note.body}`.toLocaleLowerCase('ar').includes(state.query.toLocaleLowerCase('ar')))) renderProject();
  else { if (state.query) state.selectedProjectId = null; renderHome(); }
}
function openProject(projectId) { state.selectedProjectId = projectId; state.activeNoteId = state.projects.find(project => project.id === projectId)?.notes[0]?.id || null; state.query = ''; document.querySelector('#searchInput').value = ''; render(); }
function showProjectDialog() { projectDialog.showModal(); document.querySelector('#projectName').focus(); }
function addProject(name, description) {
  const now = new Date().toISOString();
  const project = { id: id(), name: name.trim(), description: description.trim(), createdAt: now, updatedAt: now, notes: [] };
  state.projects.unshift(project); state.selectedProjectId = project.id; state.activeNoteId = null; state.query = ''; document.querySelector('#searchInput').value = ''; save();
}
function createNote() {
  const project = state.projects.find(item => item.id === state.selectedProjectId); if (!project) return;
  const now = new Date().toISOString(); const note = { id: id(), title: '', body: '', createdAt: now, updatedAt: now };
  project.notes.unshift(note); project.updatedAt = now; state.activeNoteId = note.id; save(); document.querySelector('#noteTitle')?.focus();
}
function deleteNote(project, note) {
  if (!confirm('هل تريد حذف هذه الملاحظة؟ لا يمكن التراجع عن هذا الإجراء.')) return;
  project.notes = project.notes.filter(item => item.id !== note.id); project.updatedAt = new Date().toISOString(); state.activeNoteId = project.notes[0]?.id || null; save();
}
function deleteProject(projectId) {
  const project = state.projects.find(item => item.id === projectId); if (!project) return;
  if (!confirm(`هل تريد حذف مشروع «${project.name}» وجميع ملاحظاته؟ لا يمكن التراجع عن هذا الإجراء.`)) return;
  state.projects = state.projects.filter(item => item.id !== projectId); state.selectedProjectId = null; state.activeNoteId = null; save();
}
document.querySelector('#newProjectBtn').addEventListener('click', showProjectDialog);
document.querySelector('.add-project-side').addEventListener('click', showProjectDialog);
document.querySelectorAll('.close-dialog').forEach(button => button.addEventListener('click', () => projectDialog.close()));
document.querySelector('#projectForm').addEventListener('submit', event => {
  event.preventDefault(); const name = document.querySelector('#projectName').value; const description = document.querySelector('#projectDescription').value;
  projectDialog.close(); event.target.reset(); addProject(name, description);
});
document.querySelector('#allProjects').addEventListener('click', () => { state.selectedProjectId = null; state.activeNoteId = null; state.query = ''; document.querySelector('#searchInput').value = ''; render(); });
document.querySelector('#searchInput').addEventListener('input', event => { state.query = event.target.value; render(); });
load(); render();
