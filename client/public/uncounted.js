// ---------------------------------------------------------------------------
// Entries that somebody has signed but that change nothing: the server cannot
// check what it cannot read. Shown above the board, with the reason of each one.
// ---------------------------------------------------------------------------
(() => {
  const el = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  /** Reasons with something inserted. */
  const PATTERNS = [
    [/^"(?<field>.+)" is too large$/, '"{field}" is too large'],
    [/^Group "(?<group>[\s\S]*)" already belongs to another agent$/, 'Group "{group}" already belongs to another agent'],
    [/^The ticket depends on unfinished tickets: (?<tickets>[\s\S]*?)\. Finish them first/, 'The ticket depends on unfinished tickets: {tickets}'],
    [/^A board needs 2 to (?<most>\d+) different columns$/, 'A board needs 2 to {most} different columns'],
    [/^At most (?<most>\d+) screenshots per draft version$/, 'At most {most} screenshots per draft version'],
  ];
  function reasonOf(reason) {
    for (const [pattern, text] of PATTERNS) {
      const found = pattern.exec(reason);
      if (found) return t(text, found.groups);
    }
    return t(reason);
  }

  const notice = el('div', undefined, 'uncounted');
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  document.getElementById('takeover-notice').after(notice);
  const text = el('span');
  const show = el('button', undefined, 'btn-small');
  show.type = 'button';
  show.addEventListener('click', openList);
  notice.append(text, show);

  /** The project on the page and its entries that do not count, the newest first. */
  let shown = { id: null, entries: [] };
  // Whoever has looked at them is only reminded quietly, until there is a new one
  const seenName = (id) => `agentboard.uncounted.${id}`;
  const seenUntil = (id) => { try { return Number(localStorage.getItem(seenName(id)) ?? 0); } catch { return 0; } };
  const markSeen = ({ id, entries }) => { try { localStorage.setItem(seenName(id), String(entries[0]?.seq ?? 0)); } catch { /* It stays prominent */ } };

  function write() {
    const { id, entries } = shown;
    notice.hidden = entries.length === 0;
    text.textContent = entries.length === 1 ? t('One entry of this project does not count') : t('{count} entries of this project do not count', { count: entries.length });
    show.textContent = t('Show');
    notice.classList.toggle('is-seen', entries.length > 0 && entries[0].seq <= seenUntil(id));
  }

  function openList() {
    const listed = shown;
    const dialog = el('dialog', undefined, 'language-welcome key-dialog uncounted-dialog');
    const heading = el('div', undefined, 'settings-heading');
    const title = el('h2', t('Entries that do not count'));
    title.id = 'uncounted-title';
    dialog.setAttribute('aria-labelledby', title.id);
    const close = el('button', '×', 'btn-small');
    close.type = 'button';
    close.setAttribute('aria-label', t('Close dialog'));
    close.addEventListener('click', () => { dialog.close(); });
    heading.append(title, close);
    const list = el('ol', undefined, 'uncounted-list');
    for (const { seq, author, agentId, timestamp, reason } of listed.entries) {
      const time = el('time', new Date(timestamp).toLocaleString(i18n.language));
      time.dateTime = timestamp;
      const head = el('div', undefined, 'uncounted-head');
      head.append(el('strong', author || t('Unknown author')), time);
      const item = el('li');
      item.append(head, el('p', reasonOf(reason)), el('p', [t('Entry {seq}', { seq }), agentId].filter(Boolean).join(' · '), 'uncounted-meta'));
      list.append(item);
    }
    dialog.append(heading, el('p', t('A member has signed these entries, but they break a rule of the board or cannot be read. They change nothing for anyone, and the server cannot tell because it does not see the content. Usually two agents changed the same thing at once, or an agent uses an old version. If the same agent keeps appearing, look at what it does or remove it.')), list);
    dialog.addEventListener('close', () => { dialog.remove(); });
    document.body.append(dialog);
    dialog.showModal();
    markSeen(listed);
    write();
  }

  async function load() {
    const { projectId } = parseRoute();
    if (projectId !== shown.id) { shown = { id: projectId, entries: [] }; write(); }
    if (!projectId) return;
    const answer = await fetch(`/api/projects/${encodeURIComponent(projectId)}/uncounted`);
    const entries = answer.ok ? await answer.json() : [];
    // The person may have gone to another project meanwhile
    if (parseRoute().projectId !== projectId) return;
    shown = { id: projectId, entries };
    write();
  }
  const reload = () => { load().catch(() => undefined); };
  let address = location.pathname;
  setInterval(() => { if (address !== location.pathname) { address = location.pathname; reload(); } }, 200);
  setInterval(reload, 5000);
  window.addEventListener('app-languagechange', write);
  reload();
})();
