// ---------------------------------------------------------------------------
// Taking over projects without encryption. The client decides about the steps
// and asks; this page shows the questions and sends the answers.
// ---------------------------------------------------------------------------
(() => {
  const el = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const button = (key, className, work) => {
    const element = el('button', t(key), `btn-small ${className}`.trim());
    element.type = 'button';
    element.addEventListener('click', () => { void runInDialog('take-over-error', element, work); });
    return element;
  };
  /** Lists hold words that have a translation of their own. */
  const say = ({ text, values = {} }) => t(text, Object.fromEntries(Object.entries(values).map(([name, value]) => [name, Array.isArray(value) ? value.map((word) => t(word)).join(', ') : value])));
  const route = (id) => `/api/local/takeovers/${encodeURIComponent(id)}`;
  const read = async (url) => {
    const answer = await fetchJSON(url);
    if (answer?.error) throw new Error(answer.error);
    return answer;
  };
  const STATUS = {
    readable: 'Not encrypted',
    running: 'Takeover in progress',
    released: 'Taken over. The old project is a read-only archive.',
    purged: 'Taken over, but the new project was deleted for good. The old project is a read-only archive.',
    unknown: 'The server says this project was taken over, but the new one cannot be opened here.',
  };

  let dialog = null;
  let content = null;
  /** The open takeover: project id, its run and the last question shown. */
  let open = null;
  let timer = null;

  function openDialogWindow() {
    dialog = el('dialog', undefined, 'language-welcome key-dialog take-over');
    dialog.setAttribute('aria-labelledby', 'take-over-title');
    dialog.tabIndex = -1;
    const heading = el('div', undefined, 'settings-heading');
    const title = el('h2', t('Take over projects'));
    title.id = 'take-over-title';
    const close = button('×', '', () => { dialog.close(); });
    close.setAttribute('aria-label', t('Close dialog'));
    heading.append(title, close);
    content = el('div');
    const error = el('p', undefined, 'dialog-error');
    error.id = 'take-over-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    dialog.append(heading, content, error);
    document.body.append(dialog);
    dialog.addEventListener('close', () => {
      clearTimeout(timer);
      // An open question would block the next step. Work that is running goes on.
      if (open?.question) void answer(null).catch(() => undefined);
      open = null;
      dialog.remove();
      dialog = null;
    });
    dialog.showModal();
  }

  window.openTakeOver = (sourceId) => {
    document.getElementById('settings-dialog').close();
    openDialogWindow();
    void runInDialog('take-over-error', null, async () => {
      if (sourceId === undefined) { await showList(); return; }
      const source = (await read('/api/local/takeovers')).find(({ id }) => id === sourceId);
      if (source) await start(source, 'continue');
      else await showList();
    });
  };

  // ---- List ----

  async function showList() {
    open = null;
    const sources = await read('/api/local/takeovers');
    if (dialog === null) return;
    content.replaceChildren(
      el('p', t('Projects without encryption are readable for the server. A takeover copies one into a new encrypted project.')),
      el('p', t('To keep assignments, first invite the agents of the project under “{agents}”. They do not need a project for that.', { agents: t('Agents') })),
    );
    if (sources.length === 0) content.append(el('p', t('All projects of the server are encrypted.'), 'agent-row-meta'));
    for (const source of sources) {
      const row = el('div', undefined, 'agent-row');
      const info = el('div', undefined, 'agent-row-info');
      info.append(el('div', source.name, 'agent-row-name'), el('div', `ID: ${source.id}`, 'agent-row-meta'), el('div', t(STATUS[source.status]), 'take-over-status'));
      const actions = el('div', undefined, 'agent-row-actions');
      if (source.status === 'readable') actions.append(button('Take over', 'btn-primary', () => start(source, 'continue')));
      if (source.status === 'running') actions.append(button('Reject', 'btn-danger', () => start(source, 'reject')), button('Continue', 'btn-primary', () => start(source, 'continue')));
      if (source.status === 'released') {
        const link = el('a', t('Open new project'), 'btn-small');
        link.href = projectPath(source.projectId);
        actions.append(link, button('Delete old project', 'btn-danger', () => start(source, 'delete')));
      }
      if (source.status === 'purged') actions.append(button('Delete old project', 'btn-danger', () => start(source, 'delete')));
      row.append(info, actions);
      content.append(row);
    }
  }

  // ---- One takeover ----

  async function start({ id, name }, action) {
    const view = await sendJSON('POST', route(id), { action });
    open = { id, name, run: null, shown: null, question: null };
    show(view);
  }

  async function answer(value) {
    const { id, run, question } = open;
    open.question = null;
    try {
      show(await sendJSON('POST', `${route(id)}/answer`, { run, question: question.number, value }));
    } catch (error) {
      if (open) open.question = question;
      throw error;
    }
  }

  async function update() {
    const { id } = open;
    try {
      const view = await read(route(id));
      if (open?.id === id) show(view);
    } catch (error) {
      if (open?.id !== id) return;
      const line = document.getElementById('take-over-error');
      line.textContent = t(error.message);
      line.hidden = false;
      timer = setTimeout(() => { void update(); }, 3000);
    }
  }

  function show(view) {
    if (dialog === null || open === null) return;
    clearTimeout(timer);
    if (view === null) { void showList(); return; }
    if (view.status === 'working') timer = setTimeout(() => { void update(); }, 700);
    // The same state again: keep what was typed and the position
    const state = JSON.stringify(view);
    if (state === open.shown) return;
    open.shown = state;
    open.run = view.id;
    open.question = view.question;
    document.getElementById('take-over-error').hidden = true;
    const messages = el('div', undefined, `take-over-messages${view.status === 'failed' ? ' take-over-failed' : ''}`);
    messages.setAttribute('role', 'status');
    messages.append(...view.messages.map((message) => el('p', say(message))));
    content.replaceChildren(el('p', open.name, 'purge-name'), messages);
    if (view.status === 'working') content.append(progressOf(view.progress));
    if (view.question) content.append(formFor(view.question));
    if (view.status === 'done' || view.status === 'failed') {
      const actions = el('div', undefined, 'dialog-actions');
      actions.append(button('Back to the list', '', showList));
      content.append(actions);
    }
    dialog.scrollTop = 0;
    // The button that led here is gone. Without this, the keyboard would start again at the top of the page
    if (!dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
  }

  function progressOf(steps) {
    const box = el('div', undefined, 'take-over-progress');
    const bar = el('progress');
    bar.setAttribute('aria-label', t('Progress'));
    if (steps) { bar.max = steps.total; bar.value = steps.done; }
    box.append(bar, el('span', steps ? t('Step {done} of {total}', { done: steps.done + 1, total: steps.total }) : t('Please wait …')));
    return box;
  }

  function formFor(question) {
    const form = el('form', undefined, 'local-form');
    const actions = el('div', undefined, 'dialog-actions');
    const no = button(question.kind === 'confirm' ? 'No' : 'Cancel', '', () => answer(question.kind === 'confirm' ? false : null));
    const yes = el('button', t(question.action ?? 'Continue'), `btn-small ${question.kind === 'secret' || question.action === 'Reject' || question.action === 'Delete for good' || question.action === 'Give up' ? 'btn-danger' : 'btn-primary'}`);
    yes.type = 'submit';
    actions.append(no, yes);
    form.append(...fieldsOf(question), actions);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const value = { confirm: () => true, choose: () => values.get('option'), members: () => values.getAll('option'), secret: () => values.get('secret').trim() }[question.kind]();
      // The admin key is for this step only
      if (question.kind === 'secret') form.reset();
      void runInDialog('take-over-error', yes, () => answer(value));
    });
    return form;
  }

  function fieldsOf({ kind, text, options = [] }) {
    if (kind === 'confirm') return [el('p', say(text), 'take-over-question')];
    if (kind === 'secret') {
      const label = el('label', say(text));
      const input = el('input', undefined, 'dialog-input');
      Object.assign(input, { type: 'password', name: 'secret', required: true, autocomplete: 'off' });
      label.append(input);
      return [label, el('p', t('It is used for this step only and not stored.'), 'agent-row-meta')];
    }
    const list = el('fieldset', undefined, 'local-projects');
    list.append(el('legend', say(text)));
    for (const { id, name, isInvolved, label: isLabel } of options) {
      const label = el('label', undefined, 'dialog-check');
      const input = el('input');
      Object.assign(input, { type: kind === 'choose' ? 'radio' : 'checkbox', name: 'option', value: id, required: kind === 'choose', checked: isInvolved === true });
      const words = el('span', isLabel ? t(name) : name);
      if (!isLabel) words.append(el('span', id, 'take-over-id'));
      label.append(input, words);
      list.append(label);
    }
    window.addSelectAll(list);
    return [list];
  }

  // ---- Ways to get here ----

  const entry = el('button', t('Take over projects'), 'btn-logout');
  entry.type = 'button';
  entry.id = 'take-over-open';
  entry.dataset.i18n = 'Take over projects';
  entry.addEventListener('click', () => { window.openTakeOver(); });
  document.getElementById('settings-dialog').append(entry);

  const hint = el('p', undefined, 'take-over-hint');
  hint.hidden = true;
  document.querySelector('.overview-table-wrap').append(hint);
  async function showHint() {
    const count = (await read('/api/local/takeovers')).filter(({ status }) => status === 'readable' || status === 'running').length;
    hint.hidden = count === 0;
    const link = el('button', t('Take over projects'), 'btn-small');
    link.type = 'button';
    link.addEventListener('click', () => { window.openTakeOver(); });
    hint.replaceChildren(t(count === 1 ? '{count} project on the server is not encrypted.' : '{count} projects on the server are not encrypted.', { count }), link);
  }
  const refreshHint = () => { void showHint().catch(() => { hint.hidden = true; }); };
  window.addEventListener('app-languagechange', refreshHint);
  refreshHint();
})();
