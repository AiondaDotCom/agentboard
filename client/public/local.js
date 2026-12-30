// ---------------------------------------------------------------------------
// Additions of the local client: write tickets and comments, create projects,
// invite agents. Uses the helpers of app.js and manage.js.
// ---------------------------------------------------------------------------
(() => {
  const el = (html) => {
    const template = document.createElement('template');
    template.innerHTML = html.trim();
    return template.content.firstElementChild;
  };
  const label = (key) => escapeHtml(t(key));

  /** Puts "Select all" above the checkboxes of a list. It has no name, so the form does not send it. */
  window.addSelectAll = (list) => {
    const boxes = [...list.querySelectorAll('input[type=checkbox]:not(:disabled)')];
    if (boxes.length < 2) return;
    const row = el(`<label class="dialog-check select-all"><input type="checkbox"><span>${label('Select all')}</span></label>`);
    const all = row.querySelector('input');
    const show = () => {
      const count = boxes.filter((box) => box.checked).length;
      all.checked = count === boxes.length;
      all.indeterminate = count > 0 && count < boxes.length;
    };
    all.addEventListener('change', () => { for (const box of boxes) box.checked = all.checked; show(); });
    list.addEventListener('change', show);
    list.querySelector('legend').after(row);
    show();
  };

  // The key of the owner decides here, there is no admin key to enter
  document.getElementById('purge-admin-key').required = false;

  const header = document.querySelector('.header-right');
  const create = el('<button type="button" class="btn-small btn-primary" id="local-create"></button>');
  header.prepend(create);
  document.querySelector('.header-left').append(el('<span class="local-badge" data-i18n="Encrypted on this computer"></span>'));

  // Here the person creates the projects, and not an agent
  document.getElementById('overview-empty').dataset.i18n = 'No projects yet. Create one with “New project”. Existing projects of the server can be taken over: in the settings under “Take over projects”.';

  function showCreateLabel() {
    create.textContent = t(parseRoute().projectId ? 'New ticket' : 'New project');
  }
  // The board changes its address without reloading the page
  let address = location.pathname;
  showCreateLabel();
  setInterval(() => { if (address !== location.pathname) { address = location.pathname; showCreateLabel(); } }, 200);
  window.addEventListener('app-languagechange', () => { showCreateLabel(); });

  /** Names a request, so that sending the same form again after a lost answer saves nothing twice. Typing or another ticket begins a new one. */
  function requestOf(form) {
    let id;
    let place;
    form.addEventListener('input', () => { id = undefined; });
    return { current: () => { if (id === undefined || place !== location.pathname) [id, place] = [crypto.randomUUID(), location.pathname]; return id; }, done: () => { id = undefined; } };
  }

  function openForm(title, body, submit) {
    const dialog = el(`<dialog class="language-welcome key-dialog" aria-label="${label(title)}">
      <h2>${label(title)}</h2>
      <form class="local-form">${body}
        <p id="local-error" class="dialog-error" role="alert" hidden></p>
        <div class="dialog-actions">
          <button type="button" class="btn-small" data-action="cancel">${label('Cancel')}</button>
          <button type="submit" class="btn-small btn-primary">${label('Create')}</button>
        </div>
      </form></dialog>`);
    document.body.append(dialog);
    dialog.addEventListener('close', () => { dialog.remove(); });
    bindActions(dialog, { cancel: () => { dialog.close(); } });
    const request = requestOf(dialog.querySelector('form'));
    dialog.querySelector('form').addEventListener('submit', (event) => {
      event.preventDefault();
      const values = { ...Object.fromEntries(new FormData(event.target)), request_id: request.current() };
      void runInDialog('local-error', event.submitter, async () => { await submit(values); dialog.close(); });
    });
    dialog.showModal();
  }

  create.addEventListener('click', () => {
    const { projectId } = parseRoute();
    if (projectId) {
      const priorities = Object.keys(PRIORITY_META).map((id) => `<option value="${id}"${id === 'medium' ? ' selected' : ''}>${escapeHtml(priorityMeta(id).label)}</option>`).join('');
      openForm('New ticket', `
        <label>${label('Title')}<input class="dialog-input" name="title" required maxlength="500" autocomplete="off"></label>
        <label>${label('Description')}<textarea class="dialog-input" name="description"></textarea></label>
        <label>${label('Priority')}<select class="dialog-input" name="priority">${priorities}</select></label>`,
      async (values) => {
        await sendJSON('POST', `/api/projects/${projectId}/tickets`, values);
        await loadBoard(projectId);
      });
    } else {
      openForm('New project', `
        <label>${label('Name')}<input class="dialog-input" name="name" required maxlength="200" autocomplete="off"></label>
        <label>${label('Description')}<textarea class="dialog-input" name="description"></textarea></label>`,
      async (values) => {
        const project = await sendJSON('POST', '/api/projects', values);
        await selectProject(project.id, project.name);
      });
    }
  });

  // ---- Comments ----

  const comment = el(`<form class="local-comment">
    <textarea class="dialog-input" id="local-comment" required aria-label="${label('Write a comment')}" data-i18n-aria-label="Write a comment" placeholder="${label('Write a comment')}" data-i18n-placeholder="Write a comment"></textarea>
    <p id="local-comment-error" class="dialog-error" role="alert" hidden></p>
    <button type="submit" class="btn-small btn-primary" data-i18n="Add comment"></button>
  </form>`);
  document.getElementById('tab-comments').prepend(comment);
  const commentRequest = requestOf(comment);
  comment.addEventListener('submit', (event) => {
    event.preventDefault();
    const { projectId, ticketId } = parseRoute();
    const input = document.getElementById('local-comment');
    void runInDialog('local-comment-error', event.submitter, async () => {
      await sendJSON('POST', `/api/projects/${projectId}/tickets/${ticketId}/comments`, { body: input.value, request_id: commentRequest.current() });
      commentRequest.done();
      input.value = '';
      await refreshOpenModal();
    });
  });

  // ---- Members ----

  let polling = null;

  async function openMembers() {
    const [projects, existing, door, memberships] = await Promise.all([fetchJSON('/api/projects'), fetchJSON('/api/local/server-agents').catch(() => []), fetchJSON('/api/local/door'), loadMemberships(), loadAgents()]);
    start = door.start;
    const dialog = el(`<dialog class="language-welcome key-dialog" aria-label="${label('Members')}">
      <div class="settings-heading"><h2>${label('Members')}</h2><button type="button" class="btn-small" data-action="close" aria-label="${label('Close dialog')}">×</button></div>
      <div id="local-members" class="agents-list"></div>
      <form class="local-form" id="local-invite">
        <label>${label('Invite')}<select class="dialog-input" name="agent"><option value="">${label('New agent')}</option>
          ${existing.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join('')}</select></label>
        <label id="local-new-name">${label('Name of the new agent')}<input class="dialog-input" name="name" required maxlength="100" autocomplete="off"></label>
        <div id="local-existing" class="local-warning" role="status" hidden></div>
        <fieldset class="local-projects"${projects.length === 0 ? ' hidden' : ''}><legend>${label('Projects this agent may read')}</legend>
          ${projects.map((p) => `<label class="dialog-check"><input type="checkbox" name="project" value="${escapeHtml(p.id)}"${p.id === parseRoute().projectId || projects.length === 1 ? ' checked' : ''}> <span>${escapeHtml(p.name)}</span></label>`).join('')}
        </fieldset>
        <p class="agent-row-meta">${label('Without a project the agent is only prepared, for example as a member for a takeover.')}</p>
        <p class="agent-row-meta">${label('Projects without encryption stay readable for every agent of the server.')}</p>
        <div class="dialog-actions"><button type="submit" class="btn-small btn-primary">${label('Create code')}</button></div>
      </form>
      <div id="local-invitation" role="status" hidden></div>
      <p id="local-error" class="dialog-error" role="alert" hidden></p>
    </dialog>`);
    document.body.append(dialog);
    window.addSelectAll(dialog.querySelector('.local-projects'));
    dialog.addEventListener('close', () => { clearInterval(polling); dialog.remove(); });
    bindActions(dialog, { close: () => { dialog.close(); } });
    renderMembers(dialog, memberships);
    const chosen = () => existing.find((agent) => agent.id === dialog.querySelector('[name=agent]').value);
    dialog.querySelector('[name=agent]').addEventListener('change', () => {
      const agent = chosen();
      const name = dialog.querySelector('#local-new-name');
      name.hidden = agent !== undefined;
      name.querySelector('input').required = agent === undefined;
      const warning = dialog.querySelector('#local-existing');
      warning.hidden = agent === undefined;
      warning.innerHTML = agent === undefined ? '' : `<div>ID: ${escapeHtml(agent.id)}</div><p>${label(keyWarning(agent))}</p>${agent.paired ? `<p>${label('Only for further projects you need no code: choose them above under the agent.')}</p>` : ''}<p>${label('This name comes from the server. Only the comparison of the numbers shows that the right agent has answered.')}</p>`;
    });
    dialog.querySelector('#local-invite').addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(event.target);
      void runInDialog('local-error', event.submitter, async () => {
        const agent = chosen();
        const invitation = await sendJSON('POST', '/api/local/invitations', { ...(agent ? { agent_id: agent.id } : { name: values.get('name') }), project_ids: values.getAll('project') });
        event.target.hidden = true;
        showInvitation(dialog, agent ?? { name: values.get('name') }, invitation);
      });
    });
    dialog.showModal();
  }

  /** How this client is started. From the server of this page. */
  let start = '';
  /** Every agent has its own keys on its computer, kept under this name. The client checks the same form. */
  const nameOption = (name) => `--as ${name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'agent'}`;
  const mcpCommand = (name) => `${start} mcp ${nameOption(name)}`;

  /** What an agent needs to add the MCP server on its own. The JSON is the form most programs understand. */
  function mcpConfig(name) {
    const [command, ...args] = mcpCommand(name).split(' ');
    return JSON.stringify({ mcpServers: { 'agentboard-encrypted': { command, args } } }, null, 2);
  }

  const mcpPrompt = (name) => `${t('Add this MCP server permanently to your own configuration, for all projects:')}\n\n${mcpConfig(name)}\n\n${t('Then tell me to restart you. After the restart, check the connection with the tool “whoami”.')}`;

  /** For everyone who sets up the MCP server later, by the agent or by hand. */
  function connectHelp(name) {
    const block = (title, text) => `<div class="local-command">${title ? `<strong>${title}</strong>` : ''}<code class="agent-row-key local-code">${escapeHtml(text)}</code><button type="button" class="btn-copy" data-action="copy-mcp">${label('Copy')}</button></div>`;
    const help = el(`<details class="local-connect"><summary>${label('Set up the MCP server later')}</summary>
      <p>${label('Copy this text into the prompt of the agent. It then sets up the MCP server on its own.')}</p>
      ${block('', mcpPrompt(name))}
      <details class="local-connect"><summary>${label('Set it up by hand')}</summary>
        ${block('JSON', mcpConfig(name))}
        ${block('Claude Code', `claude mcp add -s user agentboard-encrypted -- ${mcpCommand(name)}`)}
        ${block('Codex', `codex mcp add agentboard-encrypted -- ${mcpCommand(name)}`)}
      </details>
    </details>`);
    bindActions(help, { 'copy-mcp': (button) => { copyText(button, button.previousElementSibling.textContent); } });
    return help;
  }

  /** By agent. Without an answer of the server there is nothing to choose from. */
  const loadMemberships = () => fetchJSON('/api/local/members').then((views) => new Map(views.map((view) => [view.id, view])), () => new Map());
  const sayMessage = ({ text, values }) => t(text, values);

  /**
   * In which projects an agent is, with the form to change that. After an attempt, `result` says how it
   * went, and `wanted` keeps the ticks that could not be saved, so that saving again repeats only those.
   */
  function membershipOf(dialog, agent, view, { wanted, result, failed } = {}) {
    const isWanted = ({ id, member }) => wanted?.has(id) ?? member;
    const names = view.projects.filter(({ member }) => member).map(({ name }) => name);
    const rows = view.projects.map((project) => {
      const isFixed = project.problem !== null || (!project.member && (project.deleted || view.problem !== null));
      return `<label class="dialog-check"><input type="checkbox" value="${escapeHtml(project.id)}"${(isFixed ? project.member : isWanted(project)) ? ' checked' : ''}${isFixed ? ' disabled' : ''}>
        <span>${escapeHtml(project.name)}<span class="take-over-id">${escapeHtml(project.id)}</span>${project.deleted ? `<span class="local-note">${label('In the trash')}</span>` : ''}${project.problem ? `<span class="local-note">${escapeHtml(sayMessage(project.problem))}</span>` : ''}</span></label>`;
    });
    const box = el(`<div class="local-membership">
      <p class="agent-row-meta">${names.length ? `${label('Projects')}: ${escapeHtml(names.join(', '))}` : label('Set up, but in no project at the moment.')}</p>
      <details class="local-choose"${result ? ' open' : ''}><summary>${label('Choose projects')}</summary>
        <form class="local-form">
          ${view.problem ? `<div class="local-warning">${escapeHtml(sayMessage(view.problem))}</div>` : ''}
          <fieldset class="local-projects"><legend>${label('Projects this agent may read')}</legend>${rows.join('')}</fieldset>
          <p class="agent-row-meta">${label('No code is needed, and the agent keeps its keys. Once added, it can also read everything written there before.')}</p>
          <p class="local-result${failed ? ' dialog-error' : ''}" role="${failed ? 'alert' : 'status'}">${escapeHtml(result ?? '')}</p>
          <div class="dialog-actions"><button type="submit" class="btn-small btn-primary">${label('Save projects')}</button></div>
        </form>
      </details>
    </div>`);
    const form = box.querySelector('form');
    const fieldset = form.querySelector('fieldset');
    const button = form.querySelector('[type=submit]');
    if (view.projects.length === 0) box.querySelector('details').hidden = true;
    window.addSelectAll(fieldset);
    const changes = () => {
      const ticked = new Set([...fieldset.querySelectorAll('input[value]:checked')].map(({ value }) => value));
      return { ticked, add: view.projects.filter(({ id, member }) => !member && ticked.has(id)), remove: view.projects.filter(({ id, member }) => member && !ticked.has(id)) };
    };
    const showButton = () => { const { add, remove } = changes(); button.disabled = add.length + remove.length === 0; };
    fieldset.addEventListener('change', () => { showButton(); if (!failed) form.querySelector('.local-result').textContent = ''; });
    showButton();
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const { ticked, add, remove } = changes();
      if (remove.length > 0 && !confirm(removalQuestion(agent, view, ticked, remove))) return;
      button.disabled = true;
      fieldset.disabled = true;
      void saveMembership(dialog, agent, box, ticked, { add: add.map(({ id }) => id), remove: remove.map(({ id }) => id) });
    });
    return box;
  }

  function removalQuestion({ name }, { stays }, ticked, remove) {
    const question = t('Remove {name} from these projects: {projects}? Its tickets there become free, and new content will use a new key. What it has already read stays known to it.', { name, projects: remove.map((project) => `${project.name} (${project.id})`).join(', ') });
    if (ticked.size > 0) return question;
    return `${question}\n\n${t(stays ? 'It is then in no project any more, but stays set up. You can add it again here without a code.' : 'It is then in no project any more. This computer cannot add it again by itself: it needs a new code for that.')}`;
  }

  async function saveMembership(dialog, agent, box, wanted, change) {
    let outcome = { result: t('Saved.') };
    try {
      await sendJSON('PATCH', `/api/local/members/${encodeURIComponent(agent.id)}/projects`, change);
    } catch (error) {
      outcome = { result: t(error.message), failed: true, wanted };
    }
    const memberships = await loadMemberships();
    await loadAgents().catch(() => undefined);
    const view = memberships.get(agent.id);
    if (view) {
      const next = membershipOf(dialog, agent, view, outcome);
      box.replaceWith(next);
      next.querySelector('summary').focus();
    } else if (outcome.failed) {
      // Nothing new is known, so everything stays as it was chosen
      const result = box.querySelector('.local-result');
      result.classList.add('dialog-error');
      result.textContent = outcome.result;
      box.querySelector('fieldset').disabled = false;
      box.querySelector('[type=submit]').disabled = false;
    } else renderMembers(dialog, memberships);
  }

  function renderMembers(dialog, memberships) {
    const list = dialog.querySelector('#local-members');
    const active = Object.values(agents).filter((agent) => !agent.deactivatedAt);
    list.innerHTML = active.length ? '' : `<p class="agent-row-meta">${label('Nobody has been added yet.')}</p>`;
    for (const agent of active) {
      const row = el(`<div class="agent-row"><div class="agent-row-info"><div class="agent-row-name">${escapeHtml(agent.name)}</div><div class="agent-row-meta">ID: ${escapeHtml(agent.id)}</div></div>
        <div class="agent-row-actions"><button type="button" class="btn-small btn-danger" data-action="remove">${label('Remove from all projects')}</button></div></div>`);
      bindActions(row, {
        remove: (button) => {
          if (!confirm(`${t('Remove {name} from all encrypted projects? New content will use a new key.', { name: agent.name })}\n\n${t('This also ends its setup: to come back, it needs a new code.')}`)) return;
          void runInDialog('local-error', button, async () => {
            await sendJSON('DELETE', `/api/local/members/${encodeURIComponent(agent.id)}`);
            await loadAgents();
            renderMembers(dialog, await loadMemberships());
          });
        },
      });
      const view = memberships.get(agent.id);
      if (view) row.append(membershipOf(dialog, agent, view));
      list.append(row, connectHelp(agent.name));
    }
  }

  /** What the approval ends. Said before the code is made and again before the approval. */
  const keyWarning = ({ paired }) => (paired
    ? 'This agent is already set up. If you approve, its keys are replaced and the computer that has them now loses access.'
    : 'If you approve, the current key of this agent stops working on its own. From then on the agent only works through agentboard-client.');

  const warnings = (notes) => notes.map(({ text, values }) => `<p class="local-warning">${escapeHtml(t(text, values))}</p>`).join('');

  function showInvitation(dialog, agent, { id, command, notes }) {
    const box = dialog.querySelector('#local-invitation');
    const prompt = `${t('Set up Agentboard for yourself.')}\n\n1. ${t('Run this command. Tell me the number it shows, and wait until I have allowed the access:')}\n\n${command} ${nameOption(agent.name)}\n\n2. ${mcpPrompt(agent.name)}`;
    box.hidden = false;
    box.innerHTML = `<p>${label('Copy this text into the prompt of the agent. The code works once, for ten minutes.')}</p>
      <code class="agent-row-key local-code" id="local-code">${escapeHtml(prompt)}</code>
      <div class="dialog-actions"><button type="button" class="btn-copy" data-action="copy">${label('Copy')}</button></div>
      ${warnings(notes)}
      <p id="local-waiting">${label('Waiting for the agent …')}</p>`;
    bindActions(box, { copy: (button) => { copyText(button, prompt); } });
    let asked = false;
    polling = setInterval(() => {
      if (asked) return;
      void fetchJSON(`/api/local/invitations/${id}`).then((request) => {
        if (request === null || asked) return;
        asked = true;
        clearInterval(polling);
        askForApproval(box, id, agent, request, notes);
      }, (error) => {
        clearInterval(polling);
        box.querySelector('#local-waiting').textContent = error.message;
      });
    }, 1000);
  }

  function askForApproval(box, id, agent, { number, host }, notes) {
    const { name } = agent;
    box.innerHTML = `<p>${escapeHtml(t('{name} on {host} wants access. Does the agent show the same number?', { name, host }))}</p>
      <p class="local-number" id="local-number">${escapeHtml(`${number.slice(0, 3)} ${number.slice(3)}`)}</p>
      ${agent.id ? `<div class="local-warning">ID: ${escapeHtml(agent.id)}<p>${label(keyWarning(agent))}</p>${warnings(notes)}</div>` : ''}
      <div class="dialog-actions">
        <button type="button" class="btn-small" data-action="refuse">${label('Refuse')}</button>
        <button type="button" class="btn-small btn-primary" data-action="allow">${label('Allow')}</button>
      </div>`;
    const decide = (route, text, more = []) => (button) => {
      void runInDialog('local-error', button, async () => {
        await sendJSON('POST', `/api/local/invitations/${id}/${route}`);
        box.innerHTML = `<p>${escapeHtml(t(text, { name }))}</p>${warnings(more)}`;
        await loadAgents();
        renderMembers(box.closest('dialog'), await loadMemberships());
      });
    };
    bindActions(box, { allow: decide('approve', '{name} is set up.', notes), refuse: decide('reject', 'Refused. The code no longer works.') });
  }

  // Instead of the dialog for API keys, which this client does not manage
  document.getElementById('agent-count').addEventListener('click', (event) => {
    event.stopImmediatePropagation();
    void openMembers();
  }, true);

  // ---- Lock ----

  const lock = el('<button type="button" class="btn-small" id="local-lock" data-i18n="Lock"></button>');
  document.querySelector('.header-right').append(lock);
  lock.addEventListener('click', () => { void sendJSON('POST', '/api/local/door/lock').then(() => { location.href = '/'; }, (error) => { alert(error.message); }); });
  document.querySelector('.settings-logout').before(el('<p><a href="/protect" id="local-protect" data-i18n="Change password, passkey or recovery phrase"></a></p>'), el('<p><a href="/owner-keys.html" id="local-owner-keys" data-i18n="Owner keys and computers, also after a theft"></a></p>'), el('<p hidden><a href="/restore.html" id="local-restore" data-i18n="After a restore of the server"></a></p>'));

  // ---- Warnings ----

  function showOutdated(count) {
    let link = document.querySelector('.local-outdated');
    if (!count) { link?.remove(); return; }
    if (!link) { link = el('<a class="local-problem local-outdated" href="/owner-keys.html"></a>'); document.body.prepend(link); }
    link.textContent = t(count === 1 ? '{count} project still uses the earlier owner keys and can only be read. Change it now' : '{count} projects still use the earlier owner keys and can only be read. Change them now', { count });
  }

  /** Only while something is left to do after a backup of the server was restored. */
  async function checkRestore() {
    const { open, agents, targets, unknown, disputed, keyless } = await fetchJSON('/api/local/owner/restore/status');
    document.getElementById('local-restore').parentElement.hidden = !(open > 0 || agents > 0 || targets > 0 || unknown > 0 || disputed.length > 0 || keyless.length > 0);
    let link = document.querySelector('.local-restore');
    if (!open && disputed.length === 0 && keyless.length === 0) { link?.remove(); return; }
    const text = open ? 'The server was restored from a backup. Encrypted projects are locked until you have looked at them. Continue here' : disputed.length === 0 ? 'A project key is missing. Decide here how the project goes on' : 'Something was deleted for good, or a restore was finished, with earlier owner keys. Check here whether it was you';
    if (!link) { link = el('<a class="local-problem local-restore" href="/restore.html"></a>'); document.body.prepend(link); }
    link.dataset.i18n = text;
    i18n.apply(link.parentElement);
  }

  async function checkServer() {
    const status = await fetch('/api/local/status');
    // Locked in another tab
    if (status.status === 423) { location.href = '/'; return; }
    // An error is all there is without the address from the terminal
    const { error, problem = error, outdated } = await status.json();
    showOutdated(outdated);
    let banner = document.querySelector('.local-problem:not(.local-outdated, .local-restore)');
    if (!problem) { banner?.remove(); return; }
    if (!banner) { banner = el('<div class="local-problem" role="alert"></div>'); document.body.prepend(banner); }
    banner.textContent = t(problem);
  }
  setInterval(() => { checkServer().catch(() => undefined); }, 5000);
  void checkServer().catch(() => undefined);
  setInterval(() => { checkRestore().catch(() => undefined); }, 60_000);
  void checkRestore().catch(() => undefined);
  i18n.apply();
})();
