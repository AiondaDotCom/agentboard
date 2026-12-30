// Leads the owner through a restored backup of the server. The local client checks
// and signs, this page explains and asks. Names, titles and texts come from others,
// so everything is set as text.
(() => {
  const $ = (id) => document.getElementById(id);
  const { t } = window.i18n;
  const ROUTE = '/api/local/owner/restore';
  const NOTES = 'agentboard.restore';

  let view = null;
  /** What the server had when `view` was loaded. */
  let seen = null;
  let step = 0;
  /** A code that waits for an agent. Its box must not be replaced meanwhile. */
  let invitation = null;
  let isWorking = false;
  /** What was entered for each project. It counts only for what was shown then. */
  const drafts = new Map();
  let chosenProject = null;
  /** A finished project the owner wants to change once more. */
  let again = null;
  let hasClosed = false;
  let hasTwoOwners = false;
  let notes = read();

  function read() {
    try { return JSON.parse(localStorage.getItem(NOTES)) ?? {}; } catch { return {}; }
  }
  function note(change) {
    notes = { ...notes, ...change };
    try { localStorage.setItem(NOTES, JSON.stringify(notes)); } catch { /* Asked again next time */ }
  }

  // ---- Helpers ----

  /** `text` is shown as it is, children are appended. */
  function make(tag, { text, ...properties } = {}, ...children) {
    const element = Object.assign(document.createElement(tag), properties);
    if (text !== undefined) element.textContent = text;
    element.append(...children.flat().filter((child) => child !== null && child !== undefined));
    return element;
  }
  const say = (key, values, className = '') => make('p', { text: t(key, values), className });
  const time = (iso) => new Date(iso).toLocaleString(window.i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
  const button = (key, work, className = 'plain', values = {}) => {
    const element = make('button', { type: 'button', text: t(key, values), className });
    element.addEventListener('click', () => { void run(element, work); });
    return element;
  };
  const list = (items) => make('ul', {}, items.map((item) => make('li', {}, item)));
  /** Long lists scroll, also with the keyboard. */
  function box(label, ...children) {
    const element = make('div', { className: 'restore-list', tabIndex: 0 }, ...children);
    element.setAttribute('role', 'group');
    element.setAttribute('aria-label', label);
    return element;
  }
  function check(label, isOn, change, { must = false, disabled = false } = {}) {
    const input = make('input', { type: 'checkbox', checked: isOn, disabled, required: must });
    input.addEventListener('change', () => { change(input.checked); });
    return make('label', { className: must ? 'check must' : 'check' }, input, make('span', {}, label));
  }

  class Failure extends Error {
    constructor(message, hint) { super(message); this.hint = hint; }
  }

  async function send(method, route = '', body) {
    let response;
    try {
      response = await fetch(`${ROUTE}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    } catch {
      throw new Failure('The program on this computer is not running any more.', 'Start it again with "agentboard-client ui" and open the address it shows. Nothing is lost.');
    }
    if (response.status === 423) { location.href = '/'; return new Promise(() => undefined); }
    const answer = await response.json();
    if (response.ok) return answer;
    if (response.status === 502) throw new Failure('The server cannot be reached.', 'Nothing is lost. Check whether it is running, then try again.');
    if (response.status === 401 || response.status === 403) throw new Failure(answer.error, 'After a restore, sign in on this computer again: end agentboard-client, run "agentboard-client init" with the address of the server and enter the new admin key.');
    throw new Failure(answer.error);
  }

  function showError(error, retry) {
    $('error').replaceChildren(make('strong', { text: t(error.message) }), ...(error.hint ? [make('p', { text: t(error.hint) })] : []), ...(retry ? [make('p', {}, button('Try again', load))] : []));
  }

  async function run(element, work) {
    $('error').replaceChildren();
    if (element) element.disabled = true;
    isWorking = true;
    try {
      await work();
    } catch (error) {
      showError(error);
      $('error').scrollIntoView({ block: 'nearest' });
    } finally {
      isWorking = false;
      if (element) element.disabled = false;
    }
  }

  // ---- What a change was ----

  const KINDS = {
    'project.create': 'Project created', 'project.update': 'Project changed', 'project.delete': 'Project deleted', 'project.restore': 'Project restored', 'project.purge': 'Project deleted for good',
    'ticket.create': 'Ticket created', 'ticket.update': 'Ticket changed', 'ticket.delete': 'Ticket deleted', 'ticket.restore': 'Ticket restored', 'ticket.purge': 'Ticket deleted for good',
    'comment.create': 'Comment written', 'members.update': 'Members changed', 'owner.change': 'Owner keys changed', 'restore.close': 'Earlier restore finished',
    'draft.save': 'HTML draft saved', 'draft.screenshot': 'Screenshot added', 'draft.review': 'HTML draft reviewed', 'draft.approve': 'HTML draft approved',
    'diagram.save': 'Process diagram saved', 'diagram.delete': 'Process diagram deleted',
    'project.state': 'Project after an earlier restore', 'state.project': 'Project after an earlier restore', 'state.ticket': 'Ticket after an earlier restore',
    'takeover.start': 'Takeover of a readable project started', 'takeover.delete-source': 'Deletion of the readable project ordered', 'takeover.release': 'Takeover released', 'takeover.reject': 'Takeover rejected',
  };
  const FIELDS = {
    title: 'Title', description: 'Description', body: 'Comment', name: 'Name', column: 'Column', columns: 'Columns', priority: 'Priority', workType: 'Work type', group: 'Group',
    assignee: 'Assignee', dependsOn: 'Depends on', blockedReason: 'Blocked because', file: 'File', review: 'Review', info: 'Screenshot', diagram: 'Process diagram', html: 'HTML draft', origin: 'Origin', history: 'History',
  };
  const kindName = (kind) => t(kind === null ? 'A change nobody can tell anything about' : KINDS[kind] ?? kind);
  const fieldName = (field) => (field.startsWith('column:') ? t('Column title') : field.startsWith('instruction:') ? t('Instruction for AI agents') : t(FIELDS[field] ?? field));

  /** Titles also of tickets that only another history has. */
  function titlesOf(project) {
    const found = {};
    for (const { objectId, kind, texts } of project.histories.flatMap(({ changes }) => changes)) if (kind.startsWith('ticket.') && texts.title !== undefined) found[objectId] = texts.title;
    return { ...found, ...project.tickets };
  }
  const agentName = (id) => view.agents.find((agent) => agent.id === id)?.name ?? id;

  function valueText(project, field, value) {
    if (value === null || value === undefined || value === '') return '–';
    if (field === 'column') return project.columns.find(({ id }) => id === value)?.title ?? value;
    if (field === 'assignee') return agentName(value);
    if (Array.isArray(value)) return value.map((id) => (field === 'dependsOn' ? titlesOf(project)[id] : undefined) ?? id).join(', ') || '–';
    return String(value);
  }

  function describe(project, change) {
    const title = change.kind.startsWith('project.') || change.ticketId === null ? undefined : titlesOf(project)[change.ticketId] ?? change.ticketId;
    const texts = Object.entries(change.texts).filter(([field]) => ['title', 'description', 'body', 'name', 'blockedReason'].includes(field) && !(field === 'title' && change.kind.startsWith('ticket.')))
      .map(([field, text]) => `${fieldName(field)}: ${text.length > 300 ? `${text.slice(0, 300)} …` : text}`);
    const values = change.kind === 'ticket.update' ? Object.entries(change.values).map(([field, value]) => `${fieldName(field)}: ${valueText(project, field, value)}`) : [];
    return make('li', {}, make('strong', { text: kindName(change.kind) }), ...(title === undefined ? [] : [`: ${title}`]), ' ',
      make('time', { dateTime: change.time, text: `(${[time(change.time), change.author].filter(Boolean).join(', ')})` }),
      [...texts, ...values].map((text) => make('small', { text })));
  }
  const changeList = (project, changes) => (changes.length === 0 ? say('No changes.') : box(t('Changes'), make('ul', {}, changes.map((change) => describe(project, change)))));

  // ---- 1 What happened ----

  function showStart() {
    const open = view.projects.filter(isWaiting);
    if (isWithoutRestore()) {
      const isClosing = hasDecisions();
      return [
        ...(open.some(({ heldEpochs }) => heldEpochs.length > 0) ? [say(HELD, {}, 'restore-text')] : []),
        ...(open.some((project) => isKeyless(project) && project.missingEpochs.length > 0) ? [say('A project key is gone on the server and on this computer. The project can only be used again when a computer or agent brings the key back, or when you accept the loss.', {}, 'restore-text')] : []),
        ...(open.length > 0 && open.every(isKeyless) ? [] : [say(isClosing ? 'A restore was finished, signed with earlier owner keys of yours. Perhaps you did that yourself before you changed the keys. But somebody who has stolen the earlier keys could have done it too, so that changes disappear.' : 'Something was deleted for good, signed with earlier owner keys of yours. Perhaps you did that yourself before you changed the keys. But somebody who has stolen the earlier keys could have done it too.', {}, 'restore-text')]),
        list([t('These projects can only be read until you have decided: {count}', { count: open.length })]),
        make('h3', { text: t('You can take your time') }),
        say('Waiting does no harm. Nothing is given up without asking you first. You can leave this page at any time and continue later under Settings.'),
        say(open.length > 0 && open.every(isKeyless) ? 'No backup of the server was restored. Your computers and agents may still have the key, so leave them as they are until then.' : isClosing ? 'No restore is open at the moment. Your computers and agents may still have what is no longer in the project, so leave them as they are until then.' : 'No backup of the server was restored. Your computers and agents may still have what was deleted, so leave them as they are until then.'),
      ];
    }
    return [
      say('The server was set back to an earlier backup. What was changed after that backup is missing there. Your computers and agents have their own copies, and this page brings back what they still have.', {}, 'restore-text'),
      make('h3', { text: t('What is locked until you have finished') }),
      list([
        t('Encrypted projects can only be read. Waiting for you: {count}', { count: open.length }),
        t('All agents are signed out. To be set up again: {count}', { count: view.agents.filter(({ suspended }) => suspended).length }),
      ]),
      make('h3', { text: t('You can take your time') }),
      say('Waiting does no harm. Nothing is given up without asking you first. You can leave this page at any time and continue later under Settings.'),
      make('div', { className: 'restore-danger' }, say('Has nobody restored a backup? Then do not continue. The server may be in the wrong hands. Ask whoever runs it first.')),
    ];
  }

  // ---- 2 Owner keys ----

  const joinLink = () => make('a', { href: '/join-keys', text: t('Join both owner keys') });
  function showKeys() {
    const answer = make('div', { className: 'door-row' },
      button('No, it is different', () => { note({ fingerprint: undefined }); warning.hidden = false; showSteps(); }),
      button('Yes, it is the same', () => { note({ fingerprint: view.fingerprint }); go(2); }, ''));
    const warning = make('div', { className: 'restore-danger', hidden: true }, say('Then stop here and change nothing. Either this is another sheet, or somebody else has put their keys on this computer. Lock the board and compare with another computer of yours.'));
    return [
      ...(hasTwoOwners ? [make('div', { className: 'restore-danger' }, say('There are two owner keys, made in two places after the same backup. Join them first. Otherwise the projects of the other keys stay unreadable here.'), joinLink())] : []),
      say('Your owner keys decide what counts in every project. Compare this fingerprint with your printed sheet, all 40 characters.', {}, 'restore-text'),
      make('p', {}, make('code', { id: 'fingerprint', text: view.fingerprint })),
      ...(notes.fingerprint === view.fingerprint ? [make('p', { className: 'restore-state good', text: `✓ ${t('You have compared it.')}` })] : []),
      make('h3', { text: t('Is it the same?') }), answer, warning,
    ];
  }

  // ---- 3 Bring back, and 5 set up agents ----

  /** What was given up does not wait for anything any more. */
  const isWaiting = ({ open, disputed, stuck, missingEpochs, heldEpochs }) => (open || disputed || missingEpochs.length + heldEpochs.length > 0) && !stuck?.givenUp;
  /** Only a key is gone, without a restore. */
  const isKeyless = ({ open, disputed, missingEpochs, heldEpochs }) => !open && !disputed && missingEpochs.length + heldEpochs.length > 0;
  /** Deletions of a former key wait here, but nobody has restored a backup. The first look decides: a choice locks the project like a restore. */
  const isWithoutRestore = () => notes.withoutRestore === true;
  const looksWithoutRestore = () => view.projects.some((project) => !project.open && isWaiting(project)) && !view.projects.some(({ open }) => open) && !view.agents.some(({ suspended }) => suspended) && view.refused.length === 0;
  const hasDecisions = () => view.projects.some((project) => isWaiting(project) && hasClosing(disputedIn(project, currentOf(project))));
  const isWaste = (project) => project.stuck?.givenUp === true;
  const isOpen = () => view.projects.some(isWaiting);
  const hasReported = (agent) => agent.claims.length > 0;
  /** Without a restore nobody is signed out, but whoever is not set up again is no member after the project is finished. */
  const needsSetup = (agent) => agent.suspended || !agent.paired || agent.blocked !== null
    || (isWithoutRestore() && view.projects.some((project) => project.open && project.agents.some(({ id, ready }) => id === agent.id && !ready)));
  function stateOf(agent) {
    if (agent.blocked !== null) return ['Blocked: there seem to be two copies of it', 'open'];
    if (needsSetup(agent)) return ['Not set up again yet', 'open'];
    if (!isOpen()) return ['Is set up again', 'good'];
    return hasReported(agent) ? ['Has reported and handed over its copy', 'good'] : ['Set up again, but not heard from yet. Start this agent once', 'open'];
  }
  const nameOf = (id) => [...view.projects, ...view.closed].find((project) => project.id === id)?.name ?? id;

  function showAgent(agent) {
    const [text, className] = stateOf(agent);
    const place = make('div', {});
    const isDone = !needsSetup(agent);
    const extra = agent.claims.filter((id) => !agent.projects.includes(id) && !agent.checks.includes(id) && view.projects.some((project) => project.id === id && isWaiting(project)));
    return make('div', { className: 'restore-card' },
      make('strong', { text: agent.name }), make('small', { text: `ID: ${agent.id}` }),
      make('p', { className: `restore-state ${className}`, text: t(text) }),
      ...(extra.length === 0 ? [] : [make('p', { text: t('It says that it also has a copy of: {names}. Only the agent says so. Allow it only if you remember that.', { names: extra.map(nameOf).join(', ') }) }),
        button('Let it bring back these projects as well', async () => { await send('POST', `/agents/${encodeURIComponent(agent.id)}/checks`, { projects: [...new Set([...agent.checks, ...extra])] }); await load(); })]),
      ...(agent.blocked === null ? [] : [showBlocked(agent)]),
      ...(isDone ? [] : [make('div', { className: 'door-row' }, button('Set up again', () => { askProjects(agent, place); }, ''))]), place);
  }

  function showBlocked(agent) {
    const input = make('input', { autocomplete: 'off', required: true });
    const form = make('form', {}, make('label', {}, t('Fingerprint of the agent, read on its computer'), input), make('button', { type: 'submit', className: 'plain', text: t('Let it in again') }));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void run(event.submitter, async () => { await send('POST', `/agents/${encodeURIComponent(agent.id)}/unblock`, { fingerprint: input.value }); await load(); });
    });
    return make('details', {}, make('summary', { text: t('Was the computer of this agent restored as well?') }),
      say('Setting it up again with a new code is easier. Only if you have restored that computer yourself, you can let the same keys in again:'), form,
      say('Then run on that computer: agentboard-client renew-access'));
  }

  /** Proposed are the projects a signed member list names. */
  function askProjects(agent, place) {
    const all = [...view.projects.filter((project) => !project.purged && !isWaste(project)), ...view.closed];
    const chosen = new Set(agent.projects);
    const known = all.filter(({ id }) => agent.projects.includes(id));
    const others = all.filter(({ id }) => !agent.projects.includes(id));
    const row = ({ id, name }) => check([name, make('small', { text: `ID: ${id}` })], chosen.has(id), (isOn) => { if (isOn) chosen.add(id); else chosen.delete(id); });
    const form = make('form', {},
      ...(known.length === 0 ? [say('No project names this agent as a member.')] : [make('h3', { text: t('It was a member of these projects') }), ...known.map(row)]),
      ...(others.length === 0 ? [] : [make('details', {}, make('summary', { text: t('Other projects') }), say('It was no member there as far as anybody knows.'), ...others.map(row))]),
      say('Its old keys are replaced. A computer that still uses them loses access.'),
      make('button', { type: 'submit', text: t('Create code') }));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void run(event.submitter, async () => {
        if (invitation) throw new Failure('Another agent is being set up. Finish or cancel that first.');
        const { id, command, notes: warnings } = await send('POST', '/invitations', { agent_id: agent.id, project_ids: [...chosen] });
        showCode(agent, place, id, command, warnings);
      });
    });
    place.replaceChildren(form);
    form.querySelector('input, button').focus();
  }

  function showCode(agent, place, id, command, warnings) {
    const prompt = `${t('Set up Agentboard:')} ${command} --as ${agent.name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'agent'}`;
    const waiting = make('p', { text: t('Waiting for the agent …') });
    waiting.setAttribute('role', 'status');
    const own = { timer: null };
    invitation = own;
    const end = () => { clearInterval(own.timer); if (invitation === own) invitation = null; };
    const cancel = button('Cancel', async () => { end(); await send('POST', `/invitations/${id}/reject`).catch(() => undefined); await load(); });
    const copy = button('Copy', async () => {
      await navigator.clipboard.writeText(prompt);
      copy.textContent = `✓ ${t('Copied to the clipboard')}`;
      copy.classList.add('copied');
      setTimeout(() => { copy.textContent = t('Copy'); copy.classList.remove('copied'); }, 2000);
    });
    place.replaceChildren(say('Copy this text into the prompt of the agent. The code works once, for ten minutes.'), make('code', { className: 'restore-prompt', text: prompt }), say('Is the agent still set up with earlier owner keys of yours? Then a person runs this command in a terminal on its computer and types the fingerprint of your keys.'),
      ...warnings.map(({ text, values }) => say(text, values)),
      make('div', { className: 'door-row' }, copy, cancel), waiting);
    place.querySelector('button').focus();
    let isAsking = false;
    own.timer = setInterval(() => {
      if (isAsking) return;
      isAsking = true;
      send('GET', `/invitations/${id}`).then((request) => {
        isAsking = false;
        if (request === null || invitation !== own) return;
        clearInterval(own.timer);
        const { number, host } = request;
        const refuse = button('Refuse', async () => { await send('POST', `/invitations/${id}/reject`); end(); await load(); });
        const allow = button('Allow', async () => {
          const { agents } = await send('GET', '/status');
          await send('POST', `/invitations/${id}/approve`);
          end();
          place.replaceChildren(make('p', { text: t('Allowed. The agent finishes the setup by itself …') }));
          // It fetches its new access within a few seconds. If it does not, the page shows that
          for (let attempt = 0; attempt < 10 && agent.suspended && (await send('GET', '/status')).agents >= agents; attempt++) await new Promise((resolve) => { setTimeout(resolve, 1000); });
          await load();
        }, '');
        place.replaceChildren(make('p', { className: 'restore-text', text: t('{name} on {host} wants access. Does the agent show the same number?', { name: agent.name, host }) }),
          make('p', { className: 'restore-number', text: `${number.slice(0, 3)} ${number.slice(3)}` }), make('div', { className: 'door-row' }, refuse, allow));
        refuse.focus();
      }, (error) => { end(); waiting.textContent = t(error.message); });
    }, 1000);
  }

  /** Its copy comes from the server as it is now, so nothing can be compared here. */
  const askOther = () => (view.withoutCopy && isOpen() ? [make('div', { className: 'restore-danger' }, say('This computer has no copy of its own. If another one of yours has one, use that.'))] : []);

  function showCopies() {
    const open = view.projects.filter(isWaiting);
    const withheld = view.projects.filter((project) => project.withheld);
    const known = (project) => [make('strong', { text: project.name }), make('small', { text: project.until === null ? t('Nothing of it could be checked yet') : t('Last change that is there: {time}', { time: time(project.until) }) })];
    const computers = new Map(open.flatMap((project) => project.computers).filter(({ own }) => !own).map((computer) => [computer.key, computer]));
    return [
      say('Each computer and each agent still has what it saw last. The more of them report, the more comes back.', {}, 'restore-text'),
      make('h3', { text: t('This computer') }),
      ...(withheld.length > 0 ? [make('div', { className: 'restore-danger' }, say(withheld[0].problem), list(withheld.map(known)))]
        : view.refused.length > 0 ? [] : view.withoutCopy ? askOther() : [make('p', { className: 'restore-state good', text: `✓ ${t('It has handed over everything it has.')}` })]),
      ...(open.length === 0 ? [] : [list(open.map(known))]),
      ...(view.refused.length === 0 ? [] : [make('div', { className: 'restore-danger' }, say(hasTwoOwners
        ? 'The server does not take these projects yet, because it names other owner keys. Join both first. Until then keep this computer as it is:'
        : 'The server did not take these projects. Keep this computer as it is, and look again later:'),
      list(view.refused.map(({ id, name }) => [make('strong', { text: name }), make('small', { text: `ID: ${id}` })])), ...(hasTwoOwners ? [joinLink()] : []))]),
      make('h3', { text: t('Your other computers') }),
      say('Is this the computer you used last? If not, open Agentboard there as well: run agentboard-client init {server}, unlock, and open "After a restore". Opening this page is enough to hand over its copy.', { server: view.server }),
      ...(computers.size === 0 ? [] : [make('details', {}, make('summary', { text: t('Computers in your projects, besides this one') }), say('The server does not say which of them have reported:'), list([...computers.values()].map(({ name, fingerprint }) => [make('strong', { text: name }), make('small', { text: fingerprint })])))]),
      make('h3', { text: t('Agents') }),
      say('Start with the agent that worked last. After you have set it up again, it must be started once. Then it hands over its copy by itself. It cannot read or change anything until you have finished a project.'),
      ...(view.agents.length === 0 ? [say('The server knows no agents.')] : view.agents.map(showAgent)),
      make('div', { className: 'door-row' }, button('Look again', load)),
      say('This page also notices by itself when something arrives. Go on as soon as nobody is missing, or if you expect nothing more.'),
    ];
  }

  // ---- 4 Decide ----

  /** Whoever comes back with something new changes what has to be decided. */
  function draftOf(project) {
    const about = JSON.stringify([project.head, project.histories.map(({ hash }) => hash), project.missing, project.missingEpochs, project.heldEpochs, project.doubtfulEpochs, project.gaps, project.orders, project.steps, project.onlyHere?.digest]);
    const known = drafts.get(project.id);
    if (known?.about === about) return known;
    const draft = { about, at: 0, choice: known?.choice, confirmed: [], owner: false, computers: new Set(), orders: new Set(), lost: false, gaps: false, dropped: false, alone: false, onlyHere: false };
    drafts.set(project.id, draft);
    return draft;
  }
  const readyAgents = (project) => project.agents.filter(({ ready }) => ready);

  const letter = (index) => String.fromCharCode(65 + index);
  const orderText = (order) => (order.project ? [t('The whole project')] : order.tickets.map(({ id, title }) => (id === title ? t('a ticket whose title is gone too, ID: {id}', { id }) : title))).join(', ');
  const workLost = (order) => (order.tickets.some(({ changedLater }) => changedLater) ? [make('small', { text: t('Somebody has worked on it since. That is lost as well.') })] : []);
  const currentOf = (project) => project.histories.find(({ current }) => current);
  /** Deletions and finished restores the history can only go on with, although nobody can prove them. */
  const disputedIn = (project, history) => (history?.disputed ?? []).map((each) => ({ ...each, tickets: project.orders.find(({ hash }) => hash === each.hash)?.tickets ?? each.tickets }));
  const hasClosing = (orders) => orders.some(({ closing }) => closing);
  const isDeletion = (order) => order.project || order.tickets.length > 0;
  /** The title of what was deleted for good is often gone as well. The time helps to remember. */
  const decisionText = (order) => (order.closing
    ? [t('I finished a restore, with everything up to {until}', { until: time(order.closing.until) }), make('small', { text: t('Finished on {time}. What others had after that no longer counts.', { time: time(order.time) }) }),
      ...(isDeletion(order) ? [make('small', { text: t('It also deleted this for good: {what}', { what: orderText(order) }) })] : []), ...workLost(order)]
    : [t('I deleted this for good: {what}', { what: orderText(order) }), make('small', { text: t('Deleted on {time}', { time: time(order.time) }) }), ...workLost(order)]);
  const forgedText = (orders) => (hasClosing(orders) ? FORGED_CLOSING : FORGED);
  const disputedTitle = (orders) => (hasClosing(orders) ? 'Did you decide this?' : 'Was this deleted for good by you?');
  const FORGED_CLOSING = 'These decisions are signed with an earlier owner key only. Somebody who has stolen it could have made them up, so that changes disappear. This history can only go on with all of them. Choose what you remember:';
  const FORGED = 'These deletions are signed with an earlier owner key only. Somebody who has stolen it could have made them up. This history can only go on with all of them. Choose what you remember:';
  const TAKEOVERS = { running: 'The takeover from the older project was still running', released: 'The takeover from the older project was released', rejected: 'The takeover from the older project was rejected' };

  /** Another state goes on. Everything is loaded again, so what was answered is set after that. */
  async function choose(project, hash, orders) {
    if (hash !== currentOf(project)?.hash || !project.open) {
      await send('POST', `/projects/${encodeURIComponent(project.id)}/choice`, { hash, orders, set: view.set, head: project.head?.hash ?? '' });
      await load();
    }
    const now = view.projects.find(({ id }) => id === project.id);
    if (now === undefined) return;
    const draft = draftOf(now);
    Object.assign(draft, { choice: hash, confirmed: orders, at: 1 });
    show();
  }

  function submits(form, work) {
    form.addEventListener('submit', (event) => { event.preventDefault(); void run(event.submitter, work); });
    return form;
  }

  function askHistory(project) {
    const card = (history, index) => {
      const orders = disputedIn(project, history);
      const found = make('details', { open: history.newer || history.changes.length <= 5 }, make('summary', { text: t('Only in this one: {count}. If you choose another, you lose this', { count: history.changes.length }) }), changeList(project, history.changes), ...(history.newer ? [say('This history uses newer rules, so its changes cannot be shown. Update agentboard-client')] : []));
      return submits(make('form', { className: 'restore-card' },
        make('strong', { text: t('History {letter}', { letter: letter(index) }) }), ...(history.current ? [` · ${t('on the server now')}`] : []),
        ...(history.recommended ? [make('small', { text: t(history.closing > 0 ? 'Suggested: it has your latest decision after an earlier restore.' : 'Suggested: it is the longest one.') })] : []),
        make('small', { text: t('From {from} until {until}', { from: time(history.from), until: time(history.until) }) }),
        ...(history.takeover === null ? [] : [make('small', { text: t(TAKEOVERS[history.takeover] ?? history.takeover) })]), found,
        ...(orders.length === 0 ? [] : [make('div', { className: 'restore-danger' }, say(forgedText(orders)), ...orders.map((order) => check(decisionText(order), false, () => undefined, { must: true })))]),
        make('button', { type: 'submit', className: 'plain', text: t('Go on with history {letter}', { letter: letter(index) }) })), () => choose(project, history.hash, orders.map(({ hash }) => hash)));
    };
    return [
      project.head === null ? say('The server has this project only from other copies, and none of them counts there yet. Choose the one that goes on.') : say('After {time}, work went on in different ways, for example because an older backup was restored. Only one can go on. The changes of the others are kept aside, and you can enter them again later.', { time: time(project.histories.map(({ from }) => from).sort()[0]) }),
      ...project.histories.map(card), ...askBack(project),
    ];
  }

  /** The way out for somebody who does not remember the deletions. */
  function askBack(project) {
    const { back, histories, steps } = project;
    if (back === null) return [];
    if (steps.length > 1) return [askSteps(project)];
    const isClosing = histories.some(({ disputed }) => hasClosing(disputed));
    return [submits(make('form', { className: 'restore-card' }, make('strong', { text: t(histories.length > 1 ? 'None of them' : isClosing ? 'I did not decide this' : 'I did not delete this') }),
      say(isClosing ? 'If you do not remember these decisions, go on from the last state before them, of {time}. Then they do not count. All later changes are kept aside.'
        : 'If you do not remember these deletions, go on from the last state before them, of {time}. Then they do not count. All later changes are kept aside.', { time: time(back.until) }),
      ...(histories.some(({ takeover }) => takeover !== back.takeover) ? [make('div', { className: 'restore-danger' }, say('The takeover from the older project was released or rejected after that. That does not count any more either.'))] : []),
      check(t('All changes after {time} no longer count.', { time: time(back.until) }), false, () => undefined, { must: true }),
      make('button', { type: 'submit', className: 'plain', text: t('Go on from the state before') })), () => choose(project, back.hash, []))];
  }

  /** Several deletions in a row. Those before the first one that is refused can stay. */
  function askSteps(project) {
    const { steps, histories } = project;
    const mine = new Set();
    const text = make('p', {});
    const start = () => steps.find(({ order }) => order === null || !mine.has(order));
    const warning = make('div', { className: 'restore-danger' }, say('The takeover from the older project was released or rejected after that. That does not count any more either.'));
    const submit = make('button', { type: 'submit', className: 'plain', text: t('Go on from the state before') });
    const showStart = () => {
      const step = start();
      submit.disabled = step === undefined;
      text.textContent = step === undefined ? t('You remember all of them. Then confirm them above and go on with that history.') : t('It goes on from the state of {time}. All later changes are kept aside and no longer count.', { time: time(step.until) });
      warning.hidden = step === undefined || !histories.some(({ takeover }) => takeover !== step.takeover);
    };
    const orders = disputedIn(project, currentOf(project));
    const rows = steps.filter(({ order }) => order !== null).map(({ order }) => {
      const found = orders.find(({ hash }) => hash === order);
      return check(decisionText(found), false, (isOn) => { if (isOn) mine.add(order); else mine.delete(order); showStart(); });
    });
    showStart();
    return submits(make('form', { className: 'restore-card' }, make('strong', { text: t(histories.length > 1 ? 'None of them' : hasClosing(orders) ? 'I did not decide all of this' : 'I did not delete all of this') }),
      say('Choose what you remember, from the oldest to the newest. It goes on from the last state before the first one you do not remember.'), ...rows, text, warning,
      check(t('All later changes no longer count.'), false, () => undefined, { must: true }), submit), () => choose(project, start().hash, [...mine]));
  }

  const lostCount = ({ missing, missingEpochs, doubtfulEpochs }) => missing.length + missingEpochs.length + doubtfulEpochs.length;

  const lostText = ({ kind, ticketId, title, time: at }) => [...(ticketId === null ? [] : [make('strong', { text: title }), ': ']), kindName(kind), ' ', make('time', { dateTime: at, text: `(${time(at)})` })];

  function askMissing(project, draft) {
    return [
      say('It is missing in every copy so far. Another computer or agent may still have it. You can also go on searching: nothing gets worse by waiting.'),
      ...(project.missingEpochs.length === 0 ? [] : [make('h3', { text: t('Keys of the project that are gone') }),
        say('The texts and files from these times are still there, but nobody can open them without the key. If you give it up, they stay unreadable for good:'),
        list(project.missingEpochs.map((epoch) => {
          const period = project.missingPeriods.find((each) => each.epoch === epoch);
          return period === undefined ? t('Key {epoch}', { epoch }) : t('Key {epoch}, used from {from} until {until}', { epoch, from: time(period.from), until: time(period.until) });
        }))]),
      ...(project.doubtfulEpochs.length === 0 ? [] : [make('h3', { text: t('Perhaps the wrong key') }),
        say('Some changes do not open with the project key this computer has. You signed another key before, but the server does not show it. Somebody could be hiding your changes. Finish this project on a computer you have used for longer: it may still have the right key.')]),
      ...(project.missing.length === 0 ? [] : [box(t('Missing content'), list(project.missing.map(lostText))),
        say('Where a value is needed, the last known one takes its place, or else the usual one. You can change it afterwards.')]),
      check(t('I give up this content. It will be shown as lost.'), draft.lost, (isOn) => { draft.lost = isOn; }, { must: true }),
    ];
  }

  const askOnlyHere = (project, draft) => [
    say(project.onlyHere.isOldThere ? 'This project was taken over from a readable one and released later. The state you go on with has no release. So the new project is hidden once you reject the takeover, and this is only in the new one:'
      : 'This project was taken over from a readable one and released later. The state you go on with has no release. The old project does not exist any more, so all of this is only here:'),
    box(t('Only in the new project'), list(project.onlyHere.tickets.map(({ title, parts }) => [make('strong', { text: title }), `: ${parts.map((part) => t(part)).join(', ')}`]))),
    say('Below you can bring what you need into another project first.'),
    check(t('I have saved this or give it up for good.'), draft.onlyHere, (isOn) => { draft.onlyHere = isOn; }, { must: true }),
  ];

  const askGaps = (project, draft) => [
    say('Parts of another history were found, but what came before them is missing. So nobody can check them.'),
    list(project.gaps.map(({ missingUntil, known }) => t('Missing: entries up to {seq}. Found after them: {kinds}', { seq: missingUntil, kinds: known.map(({ seq, kinds }) => `${String(seq)} ${kinds.map(kindName).join(', ')}`).join('; ') }))),
    say('What can be read of them, you can bring into a new project later, in step 6.'),
    check(t('I give up these changes.'), draft.gaps, (isOn) => { draft.gaps = isOn; }, { must: true }),
  ];

  const askDropped = (project, draft) => [
    say('They are kept aside, but are no longer in the project:'),
    ...project.histories.filter(({ current }) => !current).map((history) => changeList(project, history.changes)),
    check(t('I have read the list. These changes no longer count.'), draft.dropped, (isOn) => { draft.dropped = isOn; }, { must: true }),
  ];

  /** Neither proven nor part of the history that goes on. */
  const doubtfulIn = (project) => project.orders.filter(({ hash, certain }) => !certain && !(currentOf(project)?.orders ?? []).includes(hash));
  const askOrders = (project, draft) => [
    say('Nobody can prove these orders. Somebody with a stolen old key could have made them up. Choose only what you remember. Without a choice, nothing is deleted.'),
    ...doubtfulIn(project).map((order) => check([orderText(order), ...workLost(order)], draft.orders.has(order.hash), (isOn) => { if (isOn) draft.orders.add(order.hash); else draft.orders.delete(order.hash); })),
  ];

  /** There is no other history that could go on instead. */
  const askDisputed = (project, draft) => [say(forgedText(disputedIn(project, currentOf(project)))),
    ...disputedIn(project, currentOf(project)).map((order) => check(decisionText(order), draft.confirmed.includes(order.hash),
      (isOn) => { draft.confirmed = [...draft.confirmed.filter((hash) => hash !== order.hash), ...(isOn ? [order.hash] : [])]; }, { must: true })),
    ...(project.back === null ? [say('If you do not remember one of them, do not finish this project. What can be read of it, you can bring into a new project, in step 6.')] : [])];

  const askOwner = (project, draft) => [
    say('This project still belongs to earlier owner keys of yours. When you finish it, it gets the current ones. Agents lose their open assignments in it. Assign the tickets again afterwards.'),
    check(t('This is my project. It gets my current keys.'), draft.owner, (isOn) => { draft.owner = isOn; }, { must: true }),
  ];

  const askComputers = (project, draft) => [
    say('Compare the fingerprint on each computer, under "Owner keys and computers". Choose only computers that are yours. The others lose access.'),
    ...project.computers.filter(({ own }) => !own).map(({ key, name, fingerprint }) => check([make('strong', { text: name }), make('small', { text: fingerprint })], draft.computers.has(key), (isOn) => { if (isOn) draft.computers.add(key); else draft.computers.delete(key); })),
  ];

  const silentIn = (project) => (project.open ? project.agents.filter(({ id }) => { const agent = view.agents.find((each) => each.id === id); return agent === undefined || needsSetup(agent) || !hasReported(agent); }) : []);
  const namesOf = (agents) => agents.map(({ name }) => name).join(', ');
  const askSilent = (project, draft) => [
    say('Not heard from yet: {names}. If they have newer changes, those will not be in the project. They are kept aside when the agent comes back.', { names: namesOf(silentIn(project)) }),
    check(t('Go on without them'), draft.alone, (isOn) => { draft.alone = isOn; }, { must: true }),
  ];

  const HELD = 'The server has lost a project key, but this computer still has it. Once you finish the project, the server gets it back. Nothing is lost by that.';

  /** The last one: everything that was answered, before it is signed. */
  function askFinish(project, draft) {
    const ready = readyAgents(project);
    const away = project.agents.filter(({ id, ready: isReady }) => !isReady && view.agents.some((agent) => agent.id === id));
    const certain = project.orders.filter((order) => order.certain);
    const closings = disputedIn(project, currentOf(project)).filter(({ closing, hash }) => closing && draft.confirmed.includes(hash));
    const chosen = project.orders.filter(({ hash }) => draft.orders.has(hash) || draft.confirmed.includes(hash));
    const dropped = project.histories.filter(({ current }) => !current).reduce((sum, { changes }) => sum + changes.length, 0);
    const isWhole = lostCount(project) + project.gaps.length + project.orders.length + closings.length + dropped === 0;
    const computers = project.computers.filter(({ key }) => draft.computers.has(key));
    return [
      say('What is there now reaches until {time}. If something was changed later, nobody has handed it over yet.', { time: time(project.until) }, 'restore-text'),
      ...(isWhole ? [make('p', { className: 'restore-state good', text: `✓ ${t('Nothing is known to be missing.')}` })] : [list([
        ...(dropped === 0 ? [] : [t('Changes that no longer count: {count}', { count: dropped })]),
        ...(project.gaps.length === 0 ? [] : [t('You give up changes that nobody can put together.')]),
        ...(lostCount(project) === 0 ? [] : [t('Lost content you give up: {count}', { count: lostCount(project) })]),
        ...certain.map((order) => [t('Stays deleted, you had deleted it for good: {what}', { what: orderText(order) }), ...workLost(order)]),
        ...closings.map((order) => t('Restore finished on {time}, as you have confirmed', { time: time(order.time) })),
        ...chosen.map((order) => [t('Deleted for good, as you have confirmed: {what}', { what: orderText(order) }), ...workLost(order)]),
      ])]),
      ...(project.heldEpochs.length === 0 ? [] : [say(HELD)]),
      ...(project.takeover === null || [...certain, ...chosen].every((order) => order.project || order.tickets.length === 0) ? [] : [say('This project was taken over from a readable one. The original tickets there are not deleted by this.')]),
      ...(project.purged ? [] : [make('details', { open: silentIn(project).length === 0 }, make('summary', { text: t('Who can use the project afterwards') }),
        list([t('You, on this computer'), ...computers.map(({ name }) => t('You, on {name}', { name })), ...ready.map(({ name }) => t('{name}, set up again', { name }))]),
        ...(away.length === 0 ? [] : [say(project.formerOwner ? 'Not yet, but as soon as you set them up again: {names}.' : 'Not yet, but as soon as you set them up again: {names}. Their tickets stay assigned to them.', { names: namesOf(away) })]))]),
      ...(project.takeover === 'running' ? [say('This project was just being taken over from a readable one. That cannot be continued. Reject it afterwards under Settings and start again.')] : []),
      say('Tickets that were deleted after {time} can be visible again if nobody has handed over that deletion. Delete them again then.', { time: time(project.until) }),
      say('With "Finish this project" you sign that this state counts from now on. That cannot be undone, but whatever turns up later is kept.'),
    ];
  }

  /** One after the other. Only what this project really needs is asked. */
  function questionsOf(project, draft) {
    // Without a head, none of them counts yet
    const isSplit = project.histories.length > 1 || project.head === null;
    const disputed = disputedIn(project, currentOf(project));
    return [
      ...(isSplit ? [{ title: 'There are different histories', ask: askHistory, isChoice: true }, { title: 'These changes will no longer count', ask: askDropped }] : []),
      ...(project.onlyHere === null ? [] : [{ title: 'This would be hidden', ask: askOnlyHere }]),
      ...(!isSplit && disputed.length > 0 ? [{ title: disputedTitle(disputed), ask: askDisputed, canSearch: true }] : []),
      ...(project.formerOwner ? [{ title: 'Is this your project?', ask: askOwner }] : []),
      ...(project.gaps.length > 0 ? [{ title: 'Changes that nobody can put together', ask: askGaps, canSearch: true }] : []),
      ...(lostCount(project) > 0 ? [{ title: 'Content that nobody has any more', ask: askMissing, canSearch: true }] : []),
      ...(doubtfulIn(project).length > 0 ? [{ title: 'Was this deleted for good by you?', ask: askOrders }] : []),
      ...(!project.purged && project.computers.some(({ own }) => !own) ? [{ title: 'Which computers are yours?', ask: askComputers }] : []),
      ...(silentIn(project).length > 0 ? [{ title: 'Some agents have not reported yet', ask: askSilent, canSearch: true }] : []),
      { title: 'Finish this project', ask: askFinish, isLast: true },
    ];
  }

  /** Without its beginning nobody can check a project. All that is left is to stop waiting for it. */
  function showStuck({ id, stuck }) {
    const confirmation = make('input', { type: 'checkbox', required: true });
    const form = make('form', { className: 'restore-danger' }, make('h3', { text: t('Give up this project') }),
      say('Do this only if no computer and no agent is left that could still have a copy. The project then stays locked for good, and nothing in it can be read or changed any more.'),
      ...(stuck.source === null ? [] : [say(stuck.sourceExists
        ? 'It was made from an older, readable project that still exists on the server. That one is locked now. If you give up this project, the older one can be changed again:'
        : 'It was made from an older, readable project, but the server does not have that one any more either. So nothing of both is left on the server:'), make('small', { text: `ID: ${stuck.source}` })]),
      make('label', { className: 'check must' }, confirmation, make('span', { text: t('I give up this project. I know that this cannot be undone.') })),
      make('button', { type: 'submit', className: 'plain', text: t('Give up for good') }));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void run(event.submitter, async () => {
        requireCompared();
        await send('POST', `/projects/${encodeURIComponent(id)}/give-up`, { source: stuck.source });
        hasClosed = true;
        await load();
      });
    });
    return form;
  }

  /** An old project that was released to several new ones. */
  function showTarget({ source, name, candidates }) {
    const form = make('form', { className: 'restore-card' }, make('h3', { text: t('Which project follows "{name}"?', { name }) }), make('small', { text: `ID: ${source}` }),
      say('This older, readable project was taken over more than once. Choose the encrypted project that takes its place. The others are not deleted: each stays a project of its own.'),
      ...candidates.map((id) => make('label', { className: 'check' }, make('input', { type: 'radio', name: `target-${source}`, value: id, required: true }), make('span', {}, make('strong', { text: nameOf(id) }), make('small', { text: `ID: ${id}` })))),
      make('button', { type: 'submit', text: t('Choose this project') }));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void run(event.submitter, async () => {
        requireCompared();
        await send('POST', `/sources/${encodeURIComponent(source)}/target`, { project_id: form.querySelector('input:checked').value });
        hasClosed = true;
        await load();
      });
    });
    return form;
  }

  function requireCompared() {
    if (notes.fingerprint !== view.fingerprint) throw new Failure('Compare the fingerprint of your owner keys first, in step 2.');
  }

  const headingOf = (project) => [make('strong', { text: [project.name, project.deleted && t('deleted')].filter(Boolean).join(' · ') }), make('small', { text: `ID: ${project.id}` })];

  /** Nothing is locked yet: whoever confirms the decisions changes the project as usual, and all members can stay. */
  function showDeletions(project) {
    const orders = disputedIn(project, currentOf(project));
    return make('div', { className: 'restore-card' }, ...headingOf(project), make('h3', { id: 'question', tabIndex: -1, text: t(disputedTitle(orders)) }),
      submits(make('form', {}, say(forgedText(orders)), list(orders.map(decisionText)),
        say('On the page of the owner keys you confirm each of them, and choose who keeps access to the project.'),
        make('button', { type: 'submit', text: t('Continue to the owner keys') })), () => { requireCompared(); location.href = '/owner-keys.html'; }),
      ...askBack(project));
  }

  /** Whatever is answered now, something of this computer would be lost without a word. */
  function showWithheld(project) {
    const others = project.histories.filter(({ current }) => !current);
    return make('div', { className: 'restore-card' }, ...headingOf(project), make('p', { className: 'restore-state open', text: t(project.problem) }),
      ...(others.length === 0 ? [] : [say('These changes are not in the history the server goes on with:'), ...others.map((history) => changeList(project, history.changes))]),
      make('div', { className: 'door-row' }, button('Look again', load)));
  }

  function showProject(project) {
    if (project.withheld) return showWithheld(project);
    // Without a project key, the keys of the owner cannot be changed there. Then it is finished here
    if (project.disputed && !project.open && project.histories.length === 1 && project.missingEpochs.length + project.heldEpochs.length === 0) return showDeletions(project);
    const isNewer = currentOf(project)?.newer === true;
    if (project.problem !== null && (!project.formerOwner || isNewer)) {
      // Another history can still be one this version understands
      const others = project.histories.some(({ newer }) => !newer) && project.histories.length > 1 ? [make('h3', { text: t('There are different histories') }), ...askHistory(project, draftOf(project))] : [];
      return make('div', { className: 'restore-card' }, ...headingOf(project), make('p', { className: 'restore-state open', text: t(project.problem) }), ...others, make('div', { className: 'door-row' }, button('Go on searching', () => { go(2); })),
        ...(project.stuck === null ? [] : [showRescue(project), make('details', {}, make('summary', { text: t('Nobody is left who could have a copy') }), showStuck(project))]));
    }
    const draft = draftOf(project);
    const questions = questionsOf(project, draft);
    // A choice only counts for the history the server goes on with
    if (questions[0].isChoice && draft.choice !== currentOf(project)?.hash) draft.at = 0;
    draft.at = Math.min(draft.at, questions.length - 1);
    const { title, ask, isChoice, isLast, canSearch } = questions[draft.at];
    const move = (step) => { draft.at += step; show(); $('question').focus(); };
    const heading = [...headingOf(project), ...(questions.length === 1 ? [] : [make('p', { className: 'restore-count', text: t('Question {number} of {count}', { number: draft.at + 1, count: questions.length }) })]),
      make('h3', { id: 'question', tabIndex: -1, text: t(title) })];
    if (isChoice) return make('div', { className: 'restore-card' }, ...heading, ...ask(project, draft));
    const form = submits(make('form', { className: 'restore-card' }, ...heading, ...ask(project, draft), make('div', { className: 'door-row' },
      ...(draft.at === 0 ? [] : [button('Previous question', () => { move(-1); })]), ...(canSearch ? [button('Go on searching', () => { go(2); })] : []),
      make('button', { type: 'submit', text: t(isLast ? 'Finish this project' : 'Next question') }))), async () => {
      if (!isLast) { move(1); return; }
      requireCompared();
      const orders = [...new Set([...project.orders.filter(({ certain, hash }) => certain || draft.orders.has(hash)).map(({ hash }) => hash), ...draft.confirmed])];
      await send('POST', `/projects/${encodeURIComponent(project.id)}/close`, {
        head: project.head, computers: [...draft.computers], orders, accept_lost: draft.lost, accept_gaps: draft.gaps, ...(project.onlyHere === null ? {} : { accept_only_here: project.onlyHere.digest }), ...(project.formerOwner ? { confirm_owner: draft.owner } : {}),
      });
      hasClosed = true;
      drafts.delete(project.id);
      await load();
      $('content').querySelector('h2').focus();
    });
    // A form of its own
    if (ask === askOnlyHere) return make('div', {}, form, showRescue(project));
    return ask === askDisputed ? make('div', {}, form, ...askBack(project)) : form;
  }

  /** Everything that still can be read, into a new project. */
  function showRescue(project) {
    const place = make('div', {});
    return make('div', {}, make('div', { className: 'door-row' }, button('See what can still be read of it', async () => {
      const found = await send('GET', `/projects/${encodeURIComponent(project.id)}/unchecked`);
      place.replaceChildren(found.tickets.length === 0 ? say('Nothing of it can be read.') : askRescue(project, found, place));
      place.firstElementChild.focus();
    })), place);
  }

  function askRescue(project, found, place) {
    const chosen = new Set();
    // Only asked if something of the chosen ones is missing
    const lost = make('div', {});
    const missing = make('div', { hidden: true }, say('This will be missing in the new project:'), lost, check(t('What is missing in these tickets stays behind.'), false, () => undefined));
    const showGiven = () => {
      const without = found.tickets.filter((ticket) => chosen.has(ticket.id) && ticket.missing.length > 0);
      const box = missing.querySelector('input');
      lost.replaceChildren(list(without.map((ticket) => [make('strong', { text: ticket.title }), ...ticket.missing.map((text) => make('small', { text }))])));
      missing.hidden = without.length === 0;
      // Another choice is another loss
      Object.assign(box, { required: !missing.hidden, checked: false });
    };
    const name = make('input', { value: t('{name}, brought back', { name: found.name }), required: true, autocomplete: 'off' });
    const boxes = found.tickets.map((ticket) => check([make('strong', { text: ticket.title || ticket.id }), ...(ticket.deleted ? [` · ${t('deleted')}`] : []), make('small', { text: `${ticket.author}, ${time(ticket.time)}` })],
      false, (isOn) => { if (isOn) chosen.add(ticket.id); else chosen.delete(ticket.id); showGiven(); }));
    const more = (ticket) => {
      const lines = [ticket.description, ...ticket.comments.map(({ author, body }) => `${author}: ${body}`)].filter(Boolean);
      const attached = [...ticket.drafts.map(({ title, screenshots }) => t('HTML draft "{title}", screenshots: {count}', { title, count: screenshots })), ...ticket.diagrams.map(({ title }) => t('Process diagram "{title}"', { title }))];
      return [
        ...(lines.length + attached.length === 0 ? [] : [make('details', {}, make('summary', { text: t('Show the content') }), ...lines.map((text) => make('p', { className: 'restore-quote', text })), ...(attached.length === 0 ? [] : [list(attached)]))]),
        ...(ticket.missing.length === 0 ? [] : [make('details', {}, make('summary', { className: 'restore-state open', text: t('Missing in this ticket: {count}', { count: ticket.missing.length }) }), list(ticket.missing))]),
      ];
    };
    return submits(make('form', { className: 'restore-danger', tabIndex: -1 }, make('h3', { text: t('Bring it into a new project') }),
      say('Nobody can check who wrote this. Somebody could have made it up. Look at each ticket and choose only what you recognize. Only you have access to the new project. Invite agents afterwards.'),
      make('div', { className: 'restore-rescue' }, ...found.tickets.map((ticket, index) => make('div', {}, boxes[index], ...more(ticket)))),
      make('label', {}, t('Name of the new project'), name), missing, make('button', { type: 'submit', text: t('Create the new project') })), async () => {
      if (chosen.size === 0) throw new Failure('Choose at least one ticket.');
      const { id } = await send('POST', `/projects/${encodeURIComponent(project.id)}/rescue`, { digest: found.digest, name: name.value, tickets: [...chosen], accept_missing: !missing.hidden })
        .catch((error) => { throw new Failure(error.message, error.hint ?? 'If it was interrupted, start it again with the same choice. It continues where it stopped.'); });
      // The board only knows the new project after it has read everything again
      await send('POST', '/finish');
      place.replaceChildren(make('div', { tabIndex: -1 }, make('p', { className: 'restore-state good', text: `✓ ${t('The new project is there.')}` }), make('small', { text: `ID: ${id}` }),
        make('p', {}, make('a', { href: `/projects/${encodeURIComponent(id)}`, text: t('Open the new project') }))));
      place.firstElementChild.focus();
    });
  }

  /** Whoever was only told about an entry has to compare it, see `confirm-restore`. */
  function showAccepted() {
    if (view.accepted.length === 0) return [];
    return [make('details', { id: 'accepted' }, make('summary', { text: t('An agent asks for the accepted entry') }),
      say('If an agent names the command confirm-restore, a person runs it on the computer of that agent and types these values:'),
      list(view.accepted.map(({ id, head: { seq, hash } }) => [make('strong', { text: nameOf(id) }), make('small', { text: `agentboard-client confirm-restore ${id}` }), make('small', { text: t('Number: {seq}', { seq }) }), make('code', { text: hash })])))];
  }

  /** One project at a time. Those that cannot be finished yet come last. */
  function showDecisions() {
    const open = view.projects.filter(isWaiting);
    const isBlocked = ({ problem, formerOwner, withheld }) => withheld || (problem !== null && !formerOwner);
    const all = [
      ...[...open].sort((a, b) => Number(isBlocked(a)) - Number(isBlocked(b))).map((project) => ({ id: project.id, name: project.name, show: () => showProject(project) })),
      ...view.targets.map((target) => ({ id: target.source, name: target.name, show: () => showTarget(target) })),
    ];
    if (all.length === 0) return [...(view.refused.length > 0 ? [say('This computer has projects that the server does not take yet. See step 3.', {}, 'restore-text')] : [make('p', { className: 'restore-state good', text: `✓ ${t('Every project is finished and can be used again.')}` })]), ...showAccepted()];
    const now = all.find(({ id }) => id === chosenProject) ?? all[0];
    const others = all.filter((each) => each !== now);
    return [
      ...(isWithoutRestore() ? [] : [say('Finish each project once nothing more is to be expected. From then on it can be changed again.', {}, 'restore-text')]), ...askOther(), now.show(),
      ...(others.length === 0 ? [] : [make('h3', { text: t('Also waiting for you') }), make('ul', { className: 'restore-waiting' }, others.map(({ id, name }) => {
        const element = make('button', { type: 'button', className: 'plain', text: name });
        element.addEventListener('click', () => { chosenProject = id; show(); });
        return make('li', {}, element);
      }))]), ...showAccepted(),
    ];
  }

  // ---- 5 and 6 ----

  function showAgents() {
    const left = view.agents.filter(needsSetup);
    const done = view.agents.filter((agent) => !left.includes(agent));
    return [
      ...(isOpen() ? [say('Some projects are not finished yet. Agents get access to those when you finish them.', {}, 'restore-text')] : []),
      ...(left.length === 0 ? [make('p', { className: 'restore-state good', text: `✓ ${t('All agents are set up again.')}` })]
        : [say('These agents have no access yet. Whoever is no longer needed simply stays signed out.', {}, 'restore-text'), ...left.map(showAgent),
          say('Agents that work without agentboard-client get a new API key on the board of the server.')]),
      ...(done.length === 0 ? [] : [make('h3', { text: t('Already set up') }), list(done.map(({ name, id }) => [make('strong', { text: name }), make('small', { text: `ID: ${id}` })]))]),
    ];
  }

  function showAside() {
    const kept = view.projects.filter((project) => !project.open && !isWaiting(project) && (project.histories.length > 1 || project.gaps.length > 0 || project.orders.length > 0));
    const givenUp = view.projects.filter(isWaste);
    return [
      ...(givenUp.length === 0 ? [] : [make('h3', { text: t('Given up') }), ...givenUp.map((project) => make('div', { className: 'restore-card' }, ...headingOf(project), showRescue(project)))]),
      ...(kept.length === 0 ? [say('Nothing was put aside. No change is known that does not count any more.', {}, 'restore-text')]
        : [say('These changes do not count any more, but they are kept. If you still need one, enter it again in the board.', {}, 'restore-text'), ...kept.map((project) => make('div', { className: 'restore-card' },
          make('h3', { text: project.name }), make('small', { text: `ID: ${project.id}` }),
          ...project.histories.filter(({ current }) => !current).map((history) => changeList(project, history.changes)),
          showRescue(project), make('details', { open: project.orders.length > 0 }, make('summary', { text: t('Decide again about this project') }), button('Decide again', () => { again = project.id; show(); }), ...(again === project.id ? [showProject(project)] : []))))]),
      say('Agents show what they had put aside with: agentboard-client lost-changes'),
      ...showAccepted(),
      make('p', {}, make('a', { className: 'door-button', href: '/', text: t('Open the board') })),
    ];
  }

  // ---- Steps ----

  const STEPS = [
    { name: 'What happened', show: showStart, isDone: () => notes.start === true },
    { name: 'Owner keys', show: showKeys, isDone: () => notes.fingerprint === view.fingerprint && !hasTwoOwners },
    { name: 'Bring back', show: showCopies, isDone: () => view.refused.length === 0 && (notes.copies === true || !isOpen()) },
    { name: 'Decide', show: showDecisions, isDone: () => !isOpen() && view.targets.length === 0 && view.refused.length === 0 },
    { name: 'Set up agents', show: showAgents, isDone: () => !view.agents.some(({ suspended }) => suspended) && !(isWithoutRestore() && view.agents.some(needsSetup)) },
    { name: 'Put aside', show: showAside, isDone: () => false },
  ];

  function showSteps() {
    $('steps').firstElementChild.replaceChildren(...STEPS.map(({ name, isDone }, index) => {
      const element = make('button', { type: 'button', text: `${isDone() ? '✓' : String(index + 1)} ${t(name)}` });
      if (index === step) element.setAttribute('aria-current', 'step');
      element.addEventListener('click', () => { go(index); });
      return make('li', {}, element);
    }));
  }

  function show() {
    // Whatever had the focus is replaced
    const hadFocus = $('content').contains(document.activeElement);
    $('loading').hidden = true;
    // From the trash, also without any restore
    const rescued = new URLSearchParams(location.search).get('rescue');
    if (rescued !== null) {
      for (const id of ['steps', 'moves']) $(id).hidden = true;
      $('content').hidden = false;
      $('content').replaceChildren(make('h2', { tabIndex: -1, text: t('Bring back content of {id}', { id: rescued }) }), showRescue({ id: rescued }));
      return;
    }
    const isNothing = !isOpen() && view.agents.every(({ suspended, blocked }) => !suspended && blocked === null) && view.projects.every(isWaste) && view.targets.length === 0 && view.refused.length === 0 && !hasTwoOwners && !hasClosed;
    for (const id of ['steps', 'moves']) $(id).hidden = isNothing;
    $('content').hidden = false;
    if (isNothing) {
      $('content').replaceChildren(make('h2', { tabIndex: -1, text: t('There is nothing to do') }), say('No restore of the server is waiting for you. Everything can be used.'), ...showAccepted());
      return;
    }
    showSteps();
    $('content').replaceChildren(make('h2', { tabIndex: -1, text: t(STEPS[step].name) }), ...STEPS[step].show().flat());
    if (hadFocus) $('content').querySelector('h2').focus({ preventScroll: true });
    $('back').hidden = step === 0;
    // The fingerprint and the questions about a project have answers of their own
    $('next').hidden = step === STEPS.length - 1 || (step === 3 && (isOpen() || view.targets.length > 0)) || (step === 1 && notes.fingerprint !== view.fingerprint);
  }

  function go(next) {
    if (invitation) { showError(new Failure('Another agent is being set up. Finish or cancel that first.')); return; }
    $('error').replaceChildren();
    step = next;
    history.replaceState(null, '', `#${String(step + 1)}`);
    show();
    window.scrollTo(0, 0);
    $('content').querySelector('h2').focus();
  }

  async function load() {
    $('error').replaceChildren();
    if (view === null) $('loading').hidden = false;
    try {
      view = await send('GET');
      // The alarm of the board ends with the last decision, also if the page was left right after it
      if (!view.projects.some(({ open, stuck }) => open && !stuck?.givenUp) && (await fetch('/api/local/status').then((answer) => answer.json())).problem) await send('POST', '/finish');
      seen = (await send('GET', '/status')).state;
      hasTwoOwners = (await fetch('/api/local/door').then((answer) => answer.json())).warning?.startsWith('After the same backup, new owner keys') === true;
    } catch (error) {
      $('loading').hidden = true;
      showError(error, true);
      return;
    }
    $('news').hidden = true;
    if (notes.set !== view.set) { notes = {}; note({ set: view.set }); }
    if (looksWithoutRestore()) note({ withoutRestore: true });
    $('title').dataset.i18n = !isWithoutRestore() ? 'After a restore' : hasDecisions() ? 'Check earlier decisions' : isOpen() && view.projects.filter(isWaiting).every(isKeyless) ? 'Missing project key' : 'Check deletions';
    window.i18n.apply();
    show();
  }

  async function look() {
    if (view === null || isWorking || document.hidden) return;
    const { state } = await send('GET', '/status');
    if (state === seen || isWorking) return;
    // While somebody reads or decides, nothing may change under their hands
    if ((step === 2 || step === 4) && invitation === null && !$('content').querySelector('form')) await load();
    else if (invitation === null) $('news').hidden = false;
  }

  $('show-news').addEventListener('click', (event) => { void run(event.currentTarget, load); });
  $('back').addEventListener('click', () => { go(step - 1); });
  $('next').addEventListener('click', () => {
    if (step === 0) note({ start: true });
    if (step === 2) note({ copies: true });
    go(step + 1);
  });
  window.addEventListener('app-languagechange', () => { if (view !== null && invitation === null) show(); });
  setInterval(() => { look().catch(() => undefined); }, 5000);
  window.i18n.apply();
  void load().then(() => {
    if (view === null) return;
    const wanted = Number(location.hash.slice(1)) - 1;
    const first = STEPS.findIndex(({ isDone }) => !isDone());
    step = STEPS[wanted] === undefined ? Math.max(first, 0) : wanted;
    show();
  });
})();
