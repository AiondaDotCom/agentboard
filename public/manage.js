// ---------------------------------------------------------------------------
// Dialogs for people: agents and their keys, trash, admin key
// ---------------------------------------------------------------------------

/** Words in a list are translated as well, everything else is a name. */
function translated({ text, values = {} }) {
  return t(text, Object.fromEntries(Object.entries(values).map(([name, value]) => [name, Array.isArray(value) ? value.map((word) => t(word)).join(', ') : value])));
}

async function sendJSON(method, url, body, headers = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => ({}));
  // `present`: what the local client has instead of the outdated state this was based on
  if (!res.ok) throw Object.assign(new Error(data?.messages?.map(translated).join('\n') || data?.error || `HTTP ${res.status}`), { present: data?.present, onlyHere: data?.only_here });
  return data;
}

let dialogOpener = null;

function openDialog(id) {
  dialogOpener = document.activeElement;
  const dialog = document.getElementById(id);
  dialog.classList.remove('hidden');
  dialog.querySelector('.modal-close').focus();
}

function closeDialog(id) {
  document.getElementById(id).classList.add('hidden');
  dialogOpener?.focus();
}

/** Runs an action of a dialog: one at a time, with its error shown in place. */
async function runInDialog(errorId, button, action) {
  const error = document.getElementById(errorId);
  error.hidden = true;
  if (button) button.disabled = true;
  try {
    await action();
  } catch (e) {
    error.textContent = t(e.message);
    error.hidden = false;
  } finally {
    if (button) button.disabled = false;
  }
}

function emptyRow(text) {
  return `<div class="agents-empty">${t(text)}</div>`;
}

// ---- Agents ---------------------------------------------------------------

async function openAgentsModal() {
  document.getElementById('new-agent-key').hidden = true;
  document.getElementById('agents-error').hidden = true;
  document.getElementById('agents-list').innerHTML = emptyRow('Loading...');
  openDialog('agents-modal');
  await runInDialog('agents-error', null, renderAgents);
}

async function renderAgents() {
  await loadAgents();
  const list = document.getElementById('agents-list');
  const all = Object.values(agents);
  const sorted = [...all.filter(a => !a.deactivatedAt), ...all.filter(a => a.deactivatedAt)];
  list.innerHTML = sorted.length ? '' : emptyRow('No agents registered yet.');
  sorted.forEach(a => {
    const row = document.createElement('div');
    row.className = `agent-row${a.deactivatedAt ? ' agent-row-removed' : ''}`;
    row.innerHTML = `
      <div class="agent-row-info">
        <div class="agent-row-name">${escapeHtml(a.name)}</div>
        <div class="agent-row-meta">ID: ${escapeHtml(a.id)}</div>
        <div class="agent-row-meta">${a.deactivatedAt ? `${t('Removed')}: ${formatTime(a.deactivatedAt)}` : `${t('Created')}: ${formatTime(a.createdAt)}`}</div>
      </div>
      <div class="agent-row-actions">
        ${a.deactivatedAt
          ? `<button type="button" class="btn-small" data-action="reactivate">${t('Reactivate')}</button>`
          : `<button type="button" class="btn-small" data-action="replace-key">${t('Replace key')}</button>
             <button type="button" class="btn-small btn-danger" data-action="remove">${t('Remove')}</button>`}
      </div>`;
    bindActions(row, {
      'replace-key': (el) => {
        if (!confirm(t('Replace the key of “{name}”? The current key stops working at once.', { name: a.name }))) return;
        void runInDialog('agents-error', el, async () => { showAgentKey(await sendJSON('POST', `/api/agents/${a.id}/key`)); });
      },
      'remove': (el) => {
        if (!confirm(t('Remove “{name}”? Its key stops working and its tickets become free. Its name and comments stay.', { name: a.name }))) return;
        void runInDialog('agents-error', el, async () => {
          await sendJSON('DELETE', `/api/agents/${a.id}`);
          document.getElementById('new-agent-key').hidden = true;
          await renderAgents();
        });
      },
      'reactivate': (el) => {
        void runInDialog('agents-error', el, async () => {
          showAgentKey(await sendJSON('POST', `/api/agents/${a.id}/reactivate`));
          await renderAgents();
        });
      },
    });
    list.appendChild(row);
  });
}

function showAgentKey(agent) {
  document.getElementById('new-agent-key').hidden = false;
  document.getElementById('new-agent-key-label').textContent = t('Key for “{name}”. It is shown only now, so copy it.', { name: agent.name });
  document.getElementById('new-agent-key-value').textContent = agent.apiKey;
}

function closeAgentsModal() {
  // The key must not stay in the page after the dialog is closed
  document.getElementById('new-agent-key-value').textContent = '';
  closeDialog('agents-modal');
}

document.getElementById('new-agent-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = document.getElementById('new-agent-name');
  void runInDialog('agents-error', event.submitter, async () => {
    showAgentKey(await sendJSON('POST', '/api/agents', { name: input.value }));
    input.value = '';
    await renderAgents();
  });
});

// ---- Trash ----------------------------------------------------------------

async function openTrash() {
  document.getElementById('trash-error').hidden = true;
  document.getElementById('trash-list').innerHTML = emptyRow('Loading...');
  openDialog('trash-modal');
  await runInDialog('trash-error', null, renderTrash);
}

/** Deleted tickets of the open project, or deleted projects on the overview. */
async function renderTrash() {
  // From the address, not from the board: that may still be loading
  const { projectId } = parseRoute();
  const base = projectId ? `/api/projects/${projectId}/trash` : '/api/trash';
  const list = document.getElementById('trash-list');
  document.getElementById('trash-title').textContent = t(projectId ? 'Deleted tickets' : 'Deleted projects');
  const [entries] = await Promise.all([fetchJSON(base), loadAgents()]);
  if (!Array.isArray(entries)) throw new Error(entries?.error || 'Failed to load');
  list.innerHTML = entries.length ? '' : emptyRow('Nothing deleted here.');
  entries.forEach(entry => {
    const by = entry.deletedBy ? agents[entry.deletedBy]?.name ?? '???' : t('Human');
    const row = document.createElement('div');
    row.className = 'agent-row trash-row';
    row.innerHTML = `
      <div class="agent-row-info">
        <div class="agent-row-name">${escapeHtml(entry.title ?? entry.name)}</div>
        <div class="agent-row-meta">ID: ${escapeHtml(entry.id)}</div>
        <div class="agent-row-meta">${t('Deleted by {name}', { name: escapeHtml(by) })}, ${formatTime(entry.deletedAt)}${projectId ? '' : `, ${t(entry.ticketCount === 1 ? '{count} ticket' : '{count} tickets', { count: entry.ticketCount })}`}</div>
        <div class="trash-content" hidden></div>
      </div>
      <div class="agent-row-actions">
        ${projectId ? `<button type="button" class="btn-small" data-action="view" aria-expanded="false">${t('View')}</button>` : ''}
        <button type="button" class="btn-small" data-action="restore">${t('Restore')}</button>
        <button type="button" class="btn-small btn-danger" data-action="purge">${t('Delete for good')}</button>
      </div>`;
    bindActions(row, {
      'view': (el) => { void runInDialog('trash-error', el, () => toggleTrashContent(row, el, `${base}/${entry.id}`)); },
      'restore': (el) => {
        void runInDialog('trash-error', el, async () => {
          await sendJSON('POST', `${base}/${entry.id}/restore`);
          await renderTrash();
          if (currentProjectId) await loadBoard(currentProjectId);
          else await loadProjectOverview();
        });
      },
      'purge': (el) => { void runInDialog('trash-error', el, () => askForPurge(entry, `${base}/${entry.id}`)); },
    });
    list.appendChild(row);
  });
}

async function toggleTrashContent(row, button, url) {
  const content = row.querySelector('.trash-content');
  if (content.hidden && !content.dataset.loaded) {
    const { ticket, comments, revisions, drafts, processDiagrams, error } = await fetchJSON(url);
    if (error) throw new Error(error);
    const names = [...drafts, ...processDiagrams].map(escapeHtml).join(', ');
    content.innerHTML = `
      <div class="markdown-body">${renderMarkdown(ticket.description || '')}</div>
      ${names ? `<p>${t('Drafts and processes')}: ${names}</p>` : ''}
      ${comments.map(c => `
        <div class="modal-comment">
          <div class="modal-comment-header"><span class="modal-comment-agent">${escapeHtml(agents[c.agentId]?.name ?? '???')}</span><span class="modal-comment-time">${formatTime(c.createdAt)}</span></div>
          ${takenOverNote(c)}<div class="modal-comment-body markdown-body">${renderMarkdown(c.body)}</div>
        </div>`).join('')}
      <p class="agent-row-meta">${t(revisions.length === 1 ? '{count} change in the history' : '{count} changes in the history', { count: revisions.length })}</p>`;
    content.dataset.loaded = '1';
  }
  content.hidden = !content.hidden;
  button.textContent = t(content.hidden ? 'View' : 'Hide');
  button.setAttribute('aria-expanded', String(!content.hidden));
}

async function askForPurge(entry, url) {
  await showPurgeLimits(entry);
  const dialog = document.getElementById('purge-dialog');
  const form = document.getElementById('purge-form');
  const key = document.getElementById('purge-admin-key');
  document.getElementById('purge-error').hidden = true;
  document.getElementById('purge-name').textContent = entry.title ?? entry.name;
  document.getElementById('purge-only-here')?.remove();
  key.value = '';
  // What exists nowhere else. The local client names it first, and it counts only for exactly that
  let onlyHere;
  form.onsubmit = (event) => {
    event.preventDefault();
    void runInDialog('purge-error', event.submitter, async () => {
      try {
        await sendJSON('DELETE', url, { deletion_id: entry.deletionId, ...(onlyHere === undefined ? {} : { accept_only_here: onlyHere }) }, { 'X-Admin-Key': key.value.trim() });
      } catch (error) {
        if (error.onlyHere !== undefined) {
          onlyHere = error.onlyHere;
          askAboutOnlyHere(entry.id);
        }
        throw error;
      }
      key.value = '';
      dialog.close();
      await renderTrash();
    });
  };
  dialog.showModal();
}

function askAboutOnlyHere(id) {
  document.getElementById('purge-only-here')?.remove();
  const place = Object.assign(document.createElement('div'), { id: 'purge-only-here' });
  const link = Object.assign(document.createElement('a'), { href: `/restore.html?rescue=${encodeURIComponent(id)}`, textContent: t('Bring it into a new project') });
  const label = document.createElement('label');
  label.append(Object.assign(document.createElement('input'), { type: 'checkbox', required: true }), ` ${t('I have saved this or give it up for good.')}`);
  place.append(link, label);
  document.getElementById('purge-error').after(place);
}

document.getElementById('purge-dialog').addEventListener('close', () => { document.getElementById('purge-admin-key').value = ''; });

// ---- Admin key ------------------------------------------------------------

function openAdminKeyDialog() {
  document.getElementById('settings-dialog').close();
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  // Shown before it is sent: a lost answer then locks nobody out.
  document.getElementById('admin-key-new').textContent = `admin-${[...bytes].map(b => b.toString(16).padStart(2, '0')).join('')}`;
  document.getElementById('admin-key-form').reset();
  document.getElementById('admin-key-error').hidden = true;
  document.getElementById('admin-key-done').hidden = true;
  document.getElementById('admin-key-form').hidden = false;
  document.getElementById('admin-key-dialog').showModal();
}

document.getElementById('admin-key-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void runInDialog('admin-key-error', event.submitter, async () => {
    const everywhere = document.getElementById('admin-key-everywhere').checked;
    await sendJSON('POST', everywhere ? '/api/admin/key/replace-now' : '/api/admin/key',
      { new_key: document.getElementById('admin-key-new').textContent },
      { 'X-Admin-Key': document.getElementById('admin-key-current').value.trim() });
    if (everywhere) {
      location.href = '/login.html';
      return;
    }
    document.getElementById('admin-key-form').hidden = true;
    document.getElementById('admin-key-done').hidden = false;
  });
});

document.getElementById('admin-key-dialog').addEventListener('close', () => {
  document.getElementById('admin-key-form').reset();
  document.getElementById('admin-key-new').textContent = '';
});

// ---- Name of the project --------------------------------------------------

function openRenameDialog() {
  const input = document.getElementById('rename-name');
  // What the person sees. If somebody else renames it meanwhile, nothing is overwritten unseen
  let shown = currentProjectName;
  const id = currentProjectId;
  input.value = shown;
  document.getElementById('rename-error').hidden = true;
  document.getElementById('rename-form').onsubmit = (event) => {
    event.preventDefault();
    void runInDialog('rename-error', event.submitter, async () => {
      try {
        await sendJSON('PUT', `/api/projects/${id}/name`, { name: input.value.trim(), shown });
      } catch (error) {
        if (!error.present) throw error;
        shown = error.present.name;
        throw new Error(t('Not saved: someone else has renamed the project. It is now called “{name}”. Saving again replaces that.', { name: shown }));
      }
      document.getElementById('rename-dialog').close();
    });
  };
  document.getElementById('rename-dialog').showModal();
  input.select();
}
bindActions(document.getElementById('rename-dialog'), { 'cancel-rename': () => document.getElementById('rename-dialog').close() });

bindActions(document.getElementById('agents-modal'), {
  'close-agents': () => closeAgentsModal(),
  'copy-new-key': (el) => copyApiKey(el, document.getElementById('new-agent-key-value').textContent),
});
bindActions(document.getElementById('trash-modal'), { 'close-trash': () => closeDialog('trash-modal') });
bindActions(document.getElementById('purge-dialog'), { 'cancel-purge': () => document.getElementById('purge-dialog').close() });
bindActions(document.getElementById('admin-key-dialog'), {
  'close-admin-key': () => document.getElementById('admin-key-dialog').close(),
  'copy-admin-key': (el) => copyApiKey(el, document.getElementById('admin-key-new').textContent),
});
document.getElementById('show-trash').addEventListener('click', () => { void openTrash(); });
document.getElementById('change-admin-key').addEventListener('click', openAdminKeyDialog);
document.getElementById('agent-count').addEventListener('click', () => { void openAgentsModal(); });
for (const [id, close] of [['agents-modal', closeAgentsModal], ['trash-modal', () => closeDialog('trash-modal')]]) {
  document.addEventListener('keydown', (event) => {
    const isOnTop = !document.getElementById(id).classList.contains('hidden') && !document.querySelector('dialog[open]');
    if (event.key === 'Escape' && isOnTop) close();
  });
  document.getElementById(id).addEventListener('click', (event) => { if (event.target === event.currentTarget) close(); });
}
