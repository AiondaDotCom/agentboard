// The keys of the owner: projects that still have to be changed, and the
// computers. Names come from others, so everything is set as text.
(() => {
  const $ = (id) => document.getElementById(id);
  const { t } = window.i18n;

  /** `text` is shown as it is, children are appended. */
  function make(tag, { text, ...properties } = {}, ...children) {
    const element = Object.assign(document.createElement(tag), properties);
    if (text !== undefined) element.textContent = text;
    element.append(...children);
    return element;
  }

  async function send(method, route = '', body) {
    const response = await fetch(`/api/local/owner${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.status === 423) { location.href = '/'; return new Promise(() => undefined); }
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error);
    return answer;
  }

  async function run(button, work) {
    $('error').textContent = '';
    if (button) button.disabled = true;
    try {
      await work();
    } catch (error) {
      $('error').textContent = t(error.message);
      // Changing the keys would confirm decisions that may be forged
      if (error.message.startsWith('This history contains deletions')) $('error').append(' ', make('a', { href: '/restore.html#4', text: t('Decide about them') }));
    } finally {
      if (button) button.disabled = false;
    }
  }

  function showMember(member) {
    if (member.computer) return make('p', {}, make('strong', { text: member.name }), ` ${t('Computer')}: ${t('loses access with its earlier key and joins again with its new one')}`);
    const box = make('input', { type: 'checkbox', value: member.key });
    return make('label', { className: 'door-member' }, box, make('span', {},
      make('strong', { text: member.name }), ` ${t('Agent')}`, make('br'),
      make('small', { text: `ID: ${member.id}` }), make('br'), make('code', { text: member.fingerprint }),
      ...(member.changedKey ? [make('br'), make('em', { text: t('Had another key before. Check this one with special care') })] : [])));
  }

  function showPlain(project) {
    const names = project.names.filter((name) => name !== project.name).map((name) => `"${name}"`).join(', ');
    return make('label', { className: 'door-member' }, make('input', { type: 'checkbox', value: project.id }), make('span', {},
      make('strong', { text: project.name }), make('br'), make('small', { text: `ID: ${project.id}` }),
      ...(names ? [make('br'), make('em', { text: t('It was allowed under another name: {names}', { names }) })] : []),
      ...(project.isOdd ? [make('br'), make('em', { text: t('Careful: the name contains invisible characters. It may only look like the name of another project.') })] : []),
      ...(project.isTwin ? [make('br'), make('em', { text: t('Careful: you also have an encrypted project with this name. Someone could have made this one to get at its content.') })] : [])));
  }

  async function loadPlain() {
    const plain = await send('GET', '/plain');
    $('plain').hidden = plain.length === 0;
    $('plain-projects').replaceChildren(...plain.map(showPlain));
    // Exactly the names shown here are allowed
    $('plain-form').onsubmit = (event) => {
      event.preventDefault();
      const chosen = [...$('plain-form').querySelectorAll('input:checked')].map((box) => box.value);
      void run(event.submitter, async () => {
        await send('POST', '/plain', { projects: plain.filter(({ id }) => chosen.includes(id)).map(({ id, name }) => ({ id, name })) });
        await loadPlain();
      });
    };
  }

  /** One question for each decision that whoever has the earlier keys could have signed as well. */
  function showDecision({ hash, time, project: isProject, tickets, closing }) {
    const at = (iso) => new Date(iso).toLocaleString(window.i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
    const what = isProject ? t('The whole project') : tickets.map(({ id, title }) => (id === title ? t('a ticket whose title is gone too, ID: {id}', { id }) : title)).join(', ');
    const lines = closing === null ? [t('I deleted this for good: {what}', { what }), t('Deleted on {time}', { time: at(time) })]
      : [t('I finished a restore, with everything up to {until}', { until: at(closing.until) }), t('Finished on {time}. What others had after that no longer counts.', { time: at(time) }), ...(what === '' ? [] : [t('It also deleted this for good: {what}', { what })])];
    return make('label', { className: 'door-member' }, make('input', { type: 'checkbox', className: 'decision', value: hash, required: true }), make('span', {}, lines[0], ...lines.slice(1).flatMap((text) => [make('br'), make('small', { text })])));
  }

  function showProject(project) {
    const isDisputed = project.disputed.length > 0;
    const isClosing = project.disputed.some(({ closing }) => closing !== null);
    const marks = [project.deleted && t('deleted'), project.hidden && t('The server does not list this project')].filter(Boolean);
    const title = make('legend', { text: [project.purged ? t('Removed for good') : project.name, ...marks].join(' · ') });
    const id = make('small', { text: `ID: ${project.id}` });
    if (project.problem !== null) return make('fieldset', {}, title, id, make('p', { className: 'door-error', text: t(project.problem) }));
    const button = make('button', { type: 'submit', text: t('Change this project') });
    // Changing the project confirms the decisions in it, so each of them is looked at first
    const warning = make('div', { className: 'door-warning' }, make('p', { text: t(isClosing ? 'In this project, a restore was finished with earlier keys. If it was not you, do not change the project here.' : 'Something in this project was deleted for good with earlier keys. If it was not you, do not change the project here.') }), make('a', { href: '/restore.html#4', text: t(isClosing ? 'It was not me' : 'Look at the deletions') }), ...project.disputed.map(showDecision));
    const form = make('form', {}, make('fieldset', {}, title, id, ...(isDisputed ? [warning] : []),
      make('p', { text: t('Last entry: {seq} ({hash}). Compare it with another computer or agent if you have one (agentboard-client status)', { seq: project.head.seq, hash: project.head.hash }) }),
      ...(project.purged ? [make('p', { text: t('This project was removed for good with the earlier keys.') })] : []),
      ...(project.heldBack.length > 0 && !isDisputed ? [make('p', {}, make('strong', { text: t('With the earlier keys, content was removed for good that this computer still has: {ids}. Confirm only if that was you. Otherwise a thief did it: do not confirm, and keep a copy of the folder of this client.', { ids: project.heldBack.join(', ') }) }))] : []),
      ...(project.members.length > 0 ? project.members.map(showMember) : project.purged ? [] : [make('p', { text: t('Nobody but you can read this project.') })]), button));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (project.heldBack.length > 0 && !confirm(t('The content removed with the earlier keys is then deleted from this computer too. Continue?'))) return;
      const boxes = [...form.querySelectorAll('input:not(.decision)')];
      const left = boxes.filter((box) => !box.checked).map((box) => project.members.find(({ key }) => key === box.value).name);
      if (left.length > 0 && !confirm(t('Not confirmed, so they lose access: {names}. Continue?', { names: left.join(', ') }))) return;
      void run(button, async () => {
        await send('POST', `/projects/${encodeURIComponent(project.id)}`, { confirmed: boxes.filter((box) => box.checked).map((box) => box.value), head: project.head, orders: project.disputed.map(({ hash }) => hash) });
        await load();
      });
    });
    return form;
  }

  function showComputer(computer) {
    const row = make('li', {}, make('strong', { text: computer.name }), ...(computer.current ? [` (${t('this computer')})`] : []), make('br'),
      make('small', { text: `ID: ${computer.id}` }), make('br'), make('code', { text: computer.fingerprint }));
    if (computer.current) return row;
    const button = make('button', { type: 'button', className: 'plain', text: t('Remove from all projects') });
    button.addEventListener('click', () => {
      if (!confirm(t('Remove {name} from all encrypted projects? New content will use a new key.', { name: computer.name }))) return;
      void run(button, async () => { await send('DELETE', `/computers/${encodeURIComponent(computer.id)}`); await load(); });
    });
    row.append(make('br'), button);
    return row;
  }

  async function load() {
    const status = await send('GET');
    const { warning } = await fetch('/api/local/door').then((answer) => answer.json());
    $('two-owners').hidden = !warning?.startsWith('After the same backup, new owner keys');
    const open = status.projects.filter((project) => project.open);
    $('fingerprint').textContent = status.fingerprint;
    $('open-projects').hidden = open.length === 0;
    $('projects').replaceChildren(...open.map((project) => showProject(project)));
    $('tell').hidden = status.formerFingerprints.length === 0;
    $('computers').replaceChildren(...status.computers.map(showComputer));
    await loadPlain();
  }

  $('renew').addEventListener('click', (event) => { void run(event.currentTarget, async () => { await send('POST', '/computer'); await load(); }); });
  window.addEventListener('app-languagechange', () => { void run(null, load); });
  window.i18n.apply();
  void run(null, load);
})();
