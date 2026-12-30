// ---------------------------------------------------------------------------
// Agentboard – Frontend Application (realtime via GraphQL subscriptions)
// ---------------------------------------------------------------------------

const API_BASE = '';
const t = (key, values) => i18n.t(key, values);
let currentProjectId = null;
let ws = null;
let reconnectTimer = null;
let boardLoadVersion = 0;
let modalLoadVersion = 0;
let modalTarget = null;
let agents = {};
let activities = [];
let runtimePollTimer = null;
let runtimeDurationTimer = null;
let runtimeStatusSnapshot = null;

// ---------------------------------------------------------------------------
// URL routing: /  |  /projects/:projectId  |  /projects/:projectId/tickets/:ticketId
// ---------------------------------------------------------------------------

function parseRoute(pathname = window.location.pathname) {
  const m = pathname.match(/^\/projects\/([^/]+)(?:\/tickets\/([^/]+))?\/?$/);
  if (!m) return { projectId: null, ticketId: null };
  return { projectId: decodeURIComponent(m[1]), ticketId: m[2] ? decodeURIComponent(m[2]) : null };
}

function projectPath(projectId) {
  return `/projects/${encodeURIComponent(projectId)}`;
}

function ticketPath(projectId, ticketId) {
  return `${projectPath(projectId)}/tickets/${encodeURIComponent(ticketId)}`;
}

// Pushes (or replaces) a history entry unless the URL is already current.
function navigate(path, { replace = false, state = {} } = {}) {
  if (window.location.pathname === path) return;
  if (replace) history.replaceState(state, '', path);
  else history.pushState(state, '', path);
}

function updateDocumentTitle() {
  const parts = [];
  if (currentModalTicket) parts.push(currentModalTicket.title);
  if (currentProjectId && currentProjectName) parts.push(currentProjectName);
  parts.push('AI Agentboard');
  document.title = parts.join(' · ');
}

// Brings the UI in line with the current URL (initial load + back/forward).
async function applyRoute() {
  const { projectId, ticketId } = parseRoute();
  if (!projectId) {
    hideModal();
    if (currentProjectId) await showOverview({ fromRoute: true });
    return;
  }
  if (projectId !== currentProjectId) {
    hideModal();
    const ok = await selectProject(projectId, null, { fromRoute: true });
    if (!ok) return;
  }
  if (ticketId) {
    if (!currentModalTicket || currentModalTicket.id !== ticketId) {
      await openModal(projectId, ticketId, { fromRoute: true });
    }
  } else {
    hideModal();
  }
}

window.addEventListener('popstate', () => {
  modalHistoryEntry = false;
  applyRoute().catch(e => console.error('[agentboard] Routing failed:', e));
});

// Column config of the currently opened project: [{id, title, instruction?}, ...]
// First column = inbox for new tickets, last column = finished/done.
const FALLBACK_COLUMNS = [
  { id: 'backlog', title: 'Backlog' },
  { id: 'blocked', title: 'Blocked' },
  { id: 'in_progress', title: 'In Progress' },
  { id: 'rework', title: 'Rework' },
  { id: 'in_review', title: 'In Review' },
  { id: 'done', title: 'Done' },
];
let currentProjectColumns = FALLBACK_COLUMNS;
let boardTickets = []; // last rendered ticket list (for dependency lookups)

// The finished column can grow indefinitely. Keep its DOM small and reveal
// another batch when the user reaches the end; every other column renders all
// of its tickets immediately.
const DONE_TICKET_BATCH_SIZE = 20;
let doneTicketRenderLimit = DONE_TICKET_BATCH_SIZE;
let doneLazyLoadObserver = null;

function doneColumnId() {
  return currentProjectColumns[currentProjectColumns.length - 1].id;
}

function columnTitle(colId, columns) {
  const cols = columns || currentProjectColumns;
  const col = cols.find(c => c.id === colId);
  return col ? localizedColumnTitle(col) : colId.replace(/_/g, ' ');
}

// Translate built-in labels only; custom names are user content.
const BUILT_IN_COLUMNS = {
  'Concept Backlog': 'concept_backlog', 'Concept Review': 'concept_review', 'Concept Rework': 'concept_rework',
  'Technical Backlog': 'backlog', Backlog: 'backlog', Ready: 'ready', Blocked: 'blocked', 'In Progress': 'in_progress',
  Rework: 'rework', 'In Review': 'in_review', Done: 'done',
};

function localizedColumnTitle(col) {
  return Object.hasOwn(BUILT_IN_COLUMNS, col.title) ? t(col.title) : col.title;
}

// Same rule for instructions: an unchanged default is translated, own text is not.
function localizedInstruction(col) {
  const key = `instruction.${col.id}`;
  return col.instruction && col.instruction === i18n.english(key) ? t(key) : (col.instruction || '');
}

// GraphQL sends null and REST omits an unset instruction; compare them alike.
function columnsSignature(columns) {
  return JSON.stringify(columns.map(c => [c.id, c.title, c.instruction || '']));
}

// Well-known column ids keep their theme color; custom ones get a stable hue.
const KNOWN_COLUMN_COLORS = {
  // One color for the whole concept phase, apart from the build columns
  concept_backlog: 'var(--column-concept)',
  concept_review: 'var(--column-concept)',
  concept_rework: 'var(--column-concept)',
  backlog: 'var(--column-backlog)',
  ready: 'var(--column-ready)',
  in_progress: 'var(--column-in-progress)',
  in_review: 'var(--column-in-review)',
  done: 'var(--column-done)',
  blocked: 'var(--column-blocked)',
  rework: 'var(--column-rework)',
};

// A project that was taken over has new ids, so the title counts as well.
function columnColor({ id, title }) {
  const builtIn = Object.hasOwn(BUILT_IN_COLUMNS, title) ? BUILT_IN_COLUMNS[title] : undefined;
  return KNOWN_COLUMN_COLORS[id] || KNOWN_COLUMN_COLORS[builtIn] || `hsl(${groupHue(id)}, 70%, var(--custom-column-lightness))`;
}

// Ticket priorities: weight for sorting (higher = more urgent, shown on top)
const PRIORITY_META = {
  critical: { weight: 4, label: 'Critical', icon: '\u{1F525}' },
  high: { weight: 3, label: 'High', icon: '\u{2B06}\u{FE0F}' },
  medium: { weight: 2, label: 'Medium', icon: '\u{25CF}' },
  low: { weight: 1, label: 'Low', icon: '\u{2B07}\u{FE0F}' },
};

function priorityMeta(priority) {
  const meta = PRIORITY_META[priority] || PRIORITY_META.medium;
  return { ...meta, label: t(meta.label) };
}

function priorityBadge(ticket, cssClass) {
  const p = ticket.priority || 'medium';
  const meta = priorityMeta(p);
  return `<span class="${cssClass} prio-${p}" title="${t('Priority')}: ${meta.label}">${meta.icon} ${t(meta.label)}</span>`;
}

// Work type: what KIND of work a ticket is – decides who can take it.
// Unclassified tickets carry no work type and get no badge.
const WORK_TYPE_META = {
  mechanical: {
    label: 'Mechanical',
    icon: '\u{1F529}',
    hint: 'Solution shape is known, diff is checkable against a hard done-criterion',
  },
  judgment: {
    label: 'Judgment',
    icon: '\u{1F9E0}',
    hint: 'Design, root-cause analysis, weighing trade-offs',
  },
};

function workTypeBadge(ticket, cssClass) {
  const meta = WORK_TYPE_META[ticket.workType];
  if (!meta) return '';
  return `<span class="${cssClass} work-${ticket.workType}" title="${t(meta.label)}: ${t(meta.hint)}">${meta.icon} ${t(meta.label)}</span>`;
}

// ---------------------------------------------------------------------------
// Recent agent access tracker – ticketId -> Map<agentId, {name, action, timer}>
// ---------------------------------------------------------------------------
const ticketAccesses = new Map();
const ACCESS_EFFECT_DURATION = 3200;

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

async function fetchJSON(url) {
  const res = await fetch(`${API_BASE}${url}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function postJSON(url, body) {
  const res = await fetch(`${API_BASE}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function logout() {
  await fetch('/api/auth/logout', { method: 'POST' });
  window.location.href = '/login.html';
}

// ---------------------------------------------------------------------------
// Load data
// ---------------------------------------------------------------------------

async function graphqlQuery(query) {
  const res = await fetch('/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const json = await res.json();
  return json.data;
}

let overviewPollTimer = null;
let isOverviewWanted = false;
let prevOverviewStats = {}; // projectId -> JSON string of per-column counts

async function loadProjectOverview() {
  const [data, states] = await Promise.all([graphqlQuery(`{
    projects {
      id name description
      columns { id title }
      tickets { column }
    }
  }`), fetchJSON('/api/projects').catch(() => [])]);

  const projects = (data?.projects || []).map(p => ({ ...states.find?.(({ id }) => id === p.id), ...p }));
  const tbody = document.getElementById('overview-tbody');
  const empty = document.getElementById('overview-empty');
  const table = document.querySelector('.overview-table');

  if (projects.length === 0) {
    table.style.display = 'none';
    empty.style.display = 'block';
    return projects;
  }

  table.style.display = '';
  empty.style.display = 'none';

  const newStats = {};

  projects.forEach(p => {
    const cols = (p.columns && p.columns.length) ? p.columns : FALLBACK_COLUMNS;
    const counts = {};
    cols.forEach(c => { counts[c.id] = 0; });
    p.tickets.forEach(t => { if (counts[t.column] !== undefined) counts[t.column]++; });
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    newStats[p.id] = JSON.stringify({ counts, total, name: p.name, description: p.description, badge: takeoverBadge(p), tag: encryptionTag(p), cols: cols.map(c => c.id) });
  });

  function buildRowHtml(p) {
    const cols = (p.columns && p.columns.length) ? p.columns : FALLBACK_COLUMNS;
    const { counts, total, badge, tag } = JSON.parse(newStats[p.id]);
    const chips = cols.map(c => `
      <span class="stat-chip${counts[c.id] === 0 ? ' zero' : ''}" style="--chip-color:${columnColor(c)}">
        <span class="stat-chip-label">${escapeHtml(localizedColumnTitle(c))}</span>
        <span class="overview-count">${counts[c.id]}</span>
      </span>`).join('');

    return `
      <td>
        <div class="overview-project-name"><span>${escapeHtml(p.name)}</span> ${tag}</div>
        <div class="overview-project-id" title="${t('Click to copy full ID')}" data-action="copy-id">${p.id}</div>
        ${p.description ? `<div class="overview-project-desc">${escapeHtml(p.description)}</div>` : ''}
        ${badge}
      </td>
      <td class="overview-cols">${chips}</td>
      <td class="overview-count col-total" data-unit="${t(total === 1 ? 'ticket' : 'tickets')}">${total}</td>
    `;
  }

  function bindOverviewRow(row, p) {
    bindActions(row, { 'copy-id': (el) => copyId(p.id, el) });
  }

  // Check if we can do an in-place update (same projects, same order)
  const existingRows = tbody.querySelectorAll('tr');
  const canPatch = existingRows.length === projects.length &&
    projects.every((p, i) => existingRows[i]?.dataset.projectId === p.id);

  if (canPatch) {
    // In-place update: rebuild only rows whose stats changed, with a flash
    projects.forEach((p, i) => {
      if (prevOverviewStats[p.id] === newStats[p.id]) return;
      const row = existingRows[i];
      row.innerHTML = buildRowHtml(p);
      bindOverviewRow(row, p);
      row.classList.add('overview-flash');
      row.addEventListener('animationend', () => row.classList.remove('overview-flash'), { once: true });
    });
  } else {
    // Full rebuild (project list changed)
    tbody.innerHTML = '';
    projects.forEach(p => {
      const tr = document.createElement('tr');
      tr.dataset.projectId = p.id;
      tr.onclick = (e) => {
        if (e.metaKey || e.ctrlKey) { window.open(projectPath(p.id), '_blank'); return; }
        selectProject(p.id, p.name);
      };
      tr.innerHTML = buildRowHtml(p);
      bindOverviewRow(tr, p);

      const isNew = !!prevOverviewStats[p.id] === false && Object.keys(prevOverviewStats).length > 0;
      if (isNew) {
        tr.classList.add('overview-row-new');
        tr.addEventListener('animationend', () => tr.classList.remove('overview-row-new'), { once: true });
      }

      tbody.appendChild(tr);
    });
  }

  prevOverviewStats = newStats;

  // Open the only project, unless the person wants to see the overview
  if (projects.length === 1 && !isOverviewWanted && !currentProjectId) {
    await selectProject(projects[0].id, projects[0].name, { replace: true });
  }

  return projects;
}

async function loadAgents() {
  const agentList = await fetchJSON('/api/agents');
  agents = {};
  agentList.forEach(a => { agents[a.id] = a; });
  const active = agentList.filter(a => !a.deactivatedAt).length;
  document.getElementById('agent-count').textContent = t(active === 1 ? '{count} agent' : '{count} agents', { count: active });
}

function formatWorkingDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const [value, unit] = seconds < 60 ? [seconds, 'second'] : seconds < 3600 ? [Math.floor(seconds / 60), 'minute'] : seconds < 86400 ? [Math.floor(seconds / 3600), 'hour'] : [Math.floor(seconds / 86400), 'day'];
  return new Intl.NumberFormat(i18n.language, { style: 'unit', unit, unitDisplay: 'long' }).format(value);
}

function renderRuntimeStatus(status) {
  const el = document.getElementById('runtime-status');
  const text = document.getElementById('runtime-status-text');
  el.classList.remove('runtime-working', 'runtime-idle', 'runtime-offline');
  const hostDetails = status.hosts.map(host =>
    `${host.host}: ${host.workingCodex} Codex + ${host.workingClaude} Claude + ${host.workingOpenCode} OpenCode + ${host.workingCursor} Cursor ${t('working')}, ${t('{count} idle', { count: host.idleCodex + host.idleClaude + host.idleOpenCode + host.idleCursor })}`
  ).join('\n');
  if (status.working > 0) {
    el.classList.add('runtime-working');
    const elapsed = status.workingSince
      ? Math.max(0, Math.floor((Date.now() - Date.parse(status.workingSince)) / 1000))
      : status.workingForSeconds;
    text.textContent = t(status.working === 1 ? '{count} AI working since {duration}' : '{count} AIs working since {duration}', { count: status.working, duration: formatWorkingDuration(elapsed) });
  } else {
    el.classList.add(status.hosts.length ? 'runtime-idle' : 'runtime-offline');
    text.textContent = t('0 AIs working');
  }
  el.title = status.hosts.length
    ? `${status.codexWorking} Codex, ${status.claudeWorking} Claude, ${status.openCodeWorking} OpenCode, ${status.cursorWorking} Cursor ${t('working')}; ${t('{count} idle', { count: status.idle })}${status.workingSince ? `\n${t('Working non-stop since {date}', { date: new Date(status.workingSince).toLocaleString(i18n.language) })}` : ''}\n${hostDetails}`
    : t('No current runtime heartbeat from cortex');
}

async function loadRuntimeStatus() {
  const el = document.getElementById('runtime-status');
  const text = document.getElementById('runtime-status-text');
  try {
    runtimeStatusSnapshot = await fetchJSON('/api/runtime');
    renderRuntimeStatus(runtimeStatusSnapshot);
  } catch {
    runtimeStatusSnapshot = null;
    el.classList.remove('runtime-working', 'runtime-idle');
    el.classList.add('runtime-offline');
    text.textContent = t('AI status offline');
    el.title = t('Runtime status API is unavailable');
  }
}

async function loadBoard(projectId) {
  const version = ++boardLoadVersion;
  // Fetch all pages to ensure every column is populated
  let allTickets = [];
  let page = 1;
  while (true) {
    const result = await fetchJSON(`/api/projects/${projectId}/tickets?per_page=100&page=${page}`);
    allTickets = allTickets.concat(result.data);
    if (page >= result.total_pages) break;
    page++;
  }
  if (version !== boardLoadVersion || projectId !== currentProjectId) return;
  renderBoard(allTickets, { preserveScroll: true });
  // Update snapshot after render so next diff works
  prevTicketState = snapshotTicketPositions();
  prevGroupState = snapshotGroupPositions();
}

async function loadActivity(projectId) {
  const acts = await fetchJSON(`/api/projects/${projectId}/activity`);
  activities = acts;
  renderActivity();
}

async function loadAudit() {
  const entries = await fetchJSON('/api/audit?limit=50');
  renderAudit(entries);
}

// ---------------------------------------------------------------------------
// Ticket state tracking (for move animations)
// ---------------------------------------------------------------------------

// Map ticketId -> { column, rect } from last render
let prevTicketState = new Map();

function snapshotTicketPositions() {
  const snap = new Map();
  const ticketsById = new Map(boardTickets.map(ticket => [ticket.id, ticket]));
  document.querySelectorAll('.ticket-card[data-ticket-id]').forEach(card => {
    const id = card.dataset.ticketId;
    const col = card.closest('.column')?.dataset.column;
    if (id && col) {
      snap.set(id, {
        signature: JSON.stringify(ticketsById.get(id)),
        column: col,
        rect: card.getBoundingClientRect(),
        title: card.querySelector('.ticket-title')?.textContent || '',
        group: card.dataset.group || '',
        assignee: card.dataset.assignee || '',
      });
    }
  });
  return snap;
}

// ---------------------------------------------------------------------------
// Ticket groups (related tickets claimed by a single agent)
// ---------------------------------------------------------------------------

// Map "column::group" -> { rect, hue } from last render (for appear/dissolve animations)
let prevGroupState = new Map();

function snapshotGroupPositions() {
  const snap = new Map();
  document.querySelectorAll('.ticket-group').forEach(w => {
    const col = w.closest('.column')?.dataset.column;
    const group = w.dataset.group;
    if (col && group) {
      snap.set(`${col}::${group}`, {
        rect: w.getBoundingClientRect(),
        hue: w.style.getPropertyValue('--group-hue'),
      });
    }
  });
  return snap;
}

// Deterministic hue per group name (for consistent coloring)
function groupHue(name) {
  let h = 0;
  for (const c of name) h = ((h * 31) + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

// group -> claiming agent ({id, name}) or null while the group is free.
// A group is claimed while any of its tickets outside the last (finished)
// column has an assignee.
function computeGroupClaims(tickets) {
  const doneId = doneColumnId();
  const claims = {};
  tickets.forEach(t => {
    if (!t.group) return;
    if (!(t.group in claims)) claims[t.group] = null;
    if (t.column !== doneId && t.assigneeId && !claims[t.group]) {
      claims[t.group] = agents[t.assigneeId] || { id: t.assigneeId, name: '???' };
    }
  });
  return claims;
}

function createGroupWrapper(group, claimer) {
  const wrap = document.createElement('div');
  wrap.className = 'ticket-group' + (claimer ? ' claimed' : '');
  wrap.dataset.group = group;
  wrap.style.setProperty('--group-hue', groupHue(group));
  wrap.innerHTML = `
    <div class="group-header">
      <span class="group-name" title="${t('Ticket group – one agent works on all of these')}">&#x26D3;&#xFE0F; ${escapeHtml(group)}</span>
      <span class="group-claim ${claimer ? 'claimed' : t('free')}">${claimer ? `&#x1f512; ${escapeHtml(claimer.name)}` : t('free')}</span>
    </div>
    <div class="group-tickets"></div>
  `;
  return wrap;
}

// ---------------------------------------------------------------------------
// Rendering (with FLIP move animation)
// ---------------------------------------------------------------------------

// Build the column skeleton from the project's column config.
function renderBoardColumns() {
  const board = document.getElementById('board');
  board.innerHTML = '';
  board.style.setProperty('--column-count', currentProjectColumns.length);
  const heading = document.createElement('div');
  heading.className = 'board-project-heading';
  heading.innerHTML = `<h1 class="board-project-title">${escapeHtml(currentProjectName || '')}</h1>${currentProject ? encryptionTag(currentProject) : ''}`;
  if (currentProject && !takeoverText(currentProject)) {
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'btn-small board-project-rename';
    rename.textContent = t('Rename');
    rename.addEventListener('click', () => openRenameDialog());
    heading.append(rename);
  }
  board.appendChild(heading);
  currentProjectColumns.forEach(col => {
    const div = document.createElement('div');
    div.className = 'column';
    div.dataset.column = col.id;
    div.style.setProperty('--col-color', columnColor(col));
    div.innerHTML = `
      <div class="column-header">
        <span class="column-title">${escapeHtml(localizedColumnTitle(col).toUpperCase())}</span>
        ${col.instruction ? `<button type="button" class="column-info" aria-haspopup="dialog" data-action="show-instruction"
          title="${t('Instruction for AI agents')}" aria-label="${escapeHtml(t('Instruction for AI agents: {column}', { column: localizedColumnTitle(col) }))}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.01"/></svg></button>` : ''}
        <span class="column-count">0</span>
      </div>
      <div class="ticket-list"></div>
    `;
    bindActions(div, { 'show-instruction': () => showColumnInstruction(col) });
    board.appendChild(div);
  });
}

function showColumnInstruction(col) {
  document.getElementById('instruction-column').textContent = localizedColumnTitle(col);
  document.getElementById('instruction-text').textContent = localizedInstruction(col);
  document.getElementById('instruction-dialog').showModal();
}

function renderBoard(tickets, { preserveScroll = false } = {}) {
  boardTickets = tickets;
  clearDependencyArrows();
  const columns = currentProjectColumns.map(c => c.id);
  const scrollPositions = preserveScroll
    ? new Map([...document.querySelectorAll('.column')].map(column => [
      column.dataset.column,
      column.querySelector('.ticket-list')?.scrollTop || 0,
    ]))
    : null;

  if (doneLazyLoadObserver) {
    doneLazyLoadObserver.disconnect();
    doneLazyLoadObserver = null;
  }

  // 1. Snapshot old positions
  const oldState = prevTicketState;
  const oldIds = new Set(oldState.keys());

  // Detect moves, new tickets, and changes to any ticket field or comment count
  const moved = [];   // { id, fromCol, toCol, oldRect, title }
  const created = [];  // ticket ids
  const changed = [];  // ticket ids changed in place

  tickets.forEach(t => {
    const old = oldState.get(t.id);
    if (old && old.column !== t.column) {
      moved.push({ id: t.id, fromCol: old.column, toCol: t.column, oldRect: old.rect, title: old.title });
    } else if (!oldIds.has(t.id)) {
      created.push(t.id);
    } else if (old && (old.signature !== JSON.stringify(t))) {
      changed.push(t.id);
    }
  });

  // Claim state per group (shown in group headers, updates in realtime)
  const groupClaims = computeGroupClaims(tickets);
  const oldGroupState = prevGroupState;
  const newGroupKeys = new Set();

  // Keep a fading copy of removed cards while the board updates immediately.
  const remainingIds = new Set(tickets.map(ticket => ticket.id));
  oldState.forEach((old, id) => {
    if (remainingIds.has(id)) return;
    const card = document.querySelector(`[data-ticket-id="${id}"]`);
    if (!card) return;
    const ghost = card.cloneNode(true);
    ghost.removeAttribute('data-ticket-id');
    ghost.className = 'ticket-card ticket-removal animate-depart';
    Object.assign(ghost.style, {
      position: 'fixed', left: `${old.rect.left}px`, top: `${old.rect.top}px`,
      width: `${old.rect.width}px`, pointerEvents: 'none', zIndex: '100',
    });
    document.body.appendChild(ghost);
    ghost.addEventListener('animationend', () => ghost.remove(), { once: true });
    setTimeout(() => ghost.remove(), 500);
  });

  // 2. Render the new board (tickets of the same group cluster together)
  columns.forEach(col => {
    const colEl = document.querySelector(`[data-column="${col}"] .ticket-list`);
    const countEl = document.querySelector(`[data-column="${col}"] .column-count`);
    const colTickets = tickets.filter(t => t.column === col).sort((a, b) =>
      (priorityMeta(b.priority).weight - priorityMeta(a.priority).weight) || (b.position - a.position));
    countEl.textContent = colTickets.length;
    colEl.innerHTML = '';
    const groupWrappers = new Map();
    const visibleTickets = col === doneColumnId()
      ? colTickets.slice(0, doneTicketRenderLimit)
      : colTickets;
    visibleTickets.forEach(t => {
      const card = createTicketCard(t);

      // Hide moved tickets initially (will reveal after fly animation)
      if (moved.find(m => m.id === t.id)) {
        card.style.opacity = '0';
        card.style.transform = 'scale(0.95)';
      }

      // Animate new tickets
      if (created.includes(t.id)) {
        card.classList.add('animate-new');
        card.addEventListener('animationend', () => card.classList.remove('animate-new'), { once: true });
      }

      // Flash every changed ticket, including new comments
      if (changed.includes(t.id)) {
        card.classList.add('animate-update');
        card.addEventListener('animationend', () => card.classList.remove('animate-update'), { once: true });
      }

      if (t.group) {
        let wrapper = groupWrappers.get(t.group);
        if (!wrapper) {
          wrapper = createGroupWrapper(t.group, groupClaims[t.group]);
          groupWrappers.set(t.group, wrapper);
          colEl.appendChild(wrapper);
          const key = `${col}::${t.group}`;
          newGroupKeys.add(key);
          // Animate group clusters that newly appeared in this column
          if (!oldGroupState.has(key)) {
            wrapper.classList.add('group-appear');
            wrapper.addEventListener('animationend', () => wrapper.classList.remove('group-appear'), { once: true });
          }
        }
        wrapper.querySelector('.group-tickets').appendChild(card);
      } else {
        colEl.appendChild(card);
      }
    });

    if (col === doneColumnId() && visibleTickets.length < colTickets.length) {
      const sentinel = document.createElement('div');
      sentinel.className = 'done-lazy-sentinel';
      sentinel.setAttribute('aria-label', 'More finished tickets load while scrolling');
      sentinel.innerHTML = `<span class="done-lazy-spinner"></span>${t('Loading more…')}`;
      colEl.appendChild(sentinel);

      doneLazyLoadObserver = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        doneLazyLoadObserver.disconnect();
        doneLazyLoadObserver = null;
        doneTicketRenderLimit = Math.min(
          doneTicketRenderLimit + DONE_TICKET_BATCH_SIZE,
          colTickets.length,
        );
        renderBoard(boardTickets, { preserveScroll: true });
      }, { rootMargin: '200px 0px' });
      doneLazyLoadObserver.observe(sentinel);
    }
  });

  if (scrollPositions) {
    scrollPositions.forEach((scrollTop, col) => {
      const list = document.querySelector(`[data-column="${col}"] .ticket-list`);
      if (list) list.scrollTop = scrollTop;
    });
  }

  // Dissolve ghosts for group clusters that disappeared from a column
  oldGroupState.forEach((info, key) => {
    if (newGroupKeys.has(key)) return;
    const ghost = document.createElement('div');
    ghost.className = 'group-ghost';
    ghost.style.left = info.rect.left + 'px';
    ghost.style.top = info.rect.top + 'px';
    ghost.style.width = info.rect.width + 'px';
    ghost.style.height = info.rect.height + 'px';
    if (info.hue) ghost.style.setProperty('--group-hue', info.hue);
    document.body.appendChild(ghost);
    ghost.addEventListener('animationend', () => ghost.remove(), { once: true });
    setTimeout(() => { if (ghost.parentNode) ghost.remove(); }, 700);
  });

  // 3. Fly animation for moved tickets
  moved.forEach(m => {
    const newCard = document.querySelector(`.ticket-card[data-ticket-id="${m.id}"]`);
    if (!newCard) return;

    const newRect = newCard.getBoundingClientRect();

    // Create ghost element at old position
    const ghost = document.createElement('div');
    ghost.className = 'ticket-ghost';
    ghost.innerHTML = `<div class="ticket-title">${escapeHtml(m.title)}</div>`;
    ghost.style.left = m.oldRect.left + 'px';
    ghost.style.top = m.oldRect.top + 'px';
    ghost.style.width = m.oldRect.width + 'px';
    document.body.appendChild(ghost);

    // Force layout, then fly to new position
    ghost.offsetHeight;
    ghost.style.left = newRect.left + 'px';
    ghost.style.top = newRect.top + 'px';
    ghost.style.width = newRect.width + 'px';

    // After fly, reveal real card and remove ghost
    ghost.addEventListener('transitionend', () => {
      ghost.remove();
      newCard.style.opacity = '';
      newCard.style.transform = '';
      newCard.classList.add('animate-land');
      newCard.addEventListener('animationend', () => newCard.classList.remove('animate-land'), { once: true });
    }, { once: true });

    // Fallback if transitionend doesn't fire
    setTimeout(() => {
      if (ghost.parentNode) {
        ghost.remove();
        newCard.style.opacity = '';
        newCard.style.transform = '';
      }
    }, 700);
  });

  // 4. Save state for next render
  prevTicketState = snapshotTicketPositions();
  prevGroupState = snapshotGroupPositions();

  // 5. Reapply access pulses (board re-render replaces all card DOM)
  reapplyAllAccessEffects();
}

// Card preview: Markdown markers are noise when skimming the board
function plainPreview(markdown) {
  return markdown
    .split('\n')
    .filter(line => !/^\s*#{1,6}\s/.test(line))
    .join(' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`>]+/g, '')
    .replace(/^\s*[-+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function createTicketCard(ticket) {
  const card = document.createElement('div');
  card.className = 'ticket-card';
  card.dataset.ticketId = ticket.id;
  card.dataset.group = ticket.group || '';
  card.dataset.assignee = ticket.assigneeId || '';
  if (ticket.group) card.style.setProperty('--group-hue', groupHue(ticket.group));

  const author = ticket.agentId ? (agents[ticket.agentId] || { name: '???' }) : null;
  const assignee = ticket.assigneeId ? (agents[ticket.assigneeId] || { name: '???' }) : null;
  const doneId = doneColumnId();
  const isDone = ticket.column === doneId;

  // Dependency badge: red while any dependency is unfinished, green when all done
  const deps = ticket.dependsOn || [];
  const openDeps = deps.filter(id => {
    const dep = boardTickets.find(t => t.id === id);
    return dep && dep.column !== doneId;
  });
  const depBadge = deps.length > 0
    ? `<span class="ticket-deps ${openDeps.length > 0 ? 'deps-open' : 'deps-done'}"
         title="${t('Depends on {count} tickets ({open} unfinished) – click to show arrows', { count: deps.length, open: openDeps.length })}"
         data-action="toggle-dependencies">&#x2B07;&#xFE0F; ${openDeps.length > 0 ? `${openDeps.length}/${deps.length}` : deps.length}</span>`
    : '';

  card.innerHTML = `
    <div class="ticket-id" title="${t('Click to copy full ID')}" data-action="copy-id">${ticket.id}</div>
    <div class="ticket-title"><button type="button" class="ticket-open" title="${t('Open ticket')}">${escapeHtml(ticket.title)}</button></div>
    ${ticket.blockedReason ? `<div class="ticket-blocked" title="${t('Blocked reason')}">&#x26d4; ${escapeHtml(ticket.blockedReason)}</div>` : ''}
    ${ticket.description ? `<div class="ticket-desc">${escapeHtml(plainPreview(ticket.description))}</div>` : ''}
    <div class="ticket-meta">
      ${priorityBadge(ticket, 'ticket-priority')}
      ${workTypeBadge(ticket, 'ticket-work-type')}
      ${author ? `<span class="ticket-agent" title="${t('Author')}">&#x270d;&#xfe0f; ${escapeHtml(author.name)}</span>` : '<span></span>'}
      ${assignee ? `<span class="ticket-assignee" title="${t('Assigned to')}">&#x1f527; ${escapeHtml(assignee.name)}</span>` : ''}
      ${depBadge}
      ${ticket.commentCount > 0 ? `<span class="ticket-comment-count" title="${t(ticket.commentCount === 1 ? '{count} comment' : '{count} comments', { count: ticket.commentCount })}">&#x1f4ac; ${ticket.commentCount}</span>` : ''}
      <span class="ticket-updated" title="${t('Last touched')}">&#x1f552; ${formatTime(ticket.updatedAt)}</span>
    </div>
    <div class="ticket-actions">
      ${isDone
        ? `<button class="btn-small btn-open" data-action="reopen">${t('Reopen')}</button>`
        : `<button class="btn-small btn-close" data-action="close">${t('Close')}</button>`
      }
    </div>
  `;

  bindActions(card, {
    'copy-id': (el) => copyId(ticket.id, el),
    'toggle-dependencies': () => toggleDependencyArrows(ticket.id),
    'reopen': () => openTicket(ticket.projectId, ticket.id),
    'close': () => closeTicket(ticket.projectId, ticket.id),
  });

  card.style.cursor = 'pointer';
  card.addEventListener('click', () => openModal(ticket.projectId, ticket.id));

  return card;
}

// ---------------------------------------------------------------------------
// Dependency arrows (click a card's dependency badge to visualize them)
// ---------------------------------------------------------------------------

let depArrowsTicketId = null;

function clearDependencyArrows() {
  depArrowsTicketId = null;
  const svg = document.getElementById('dep-arrows');
  if (svg) {
    svg.classList.add('hidden');
    svg.querySelectorAll('path.dep-line').forEach(p => p.remove());
  }
  document.querySelectorAll('.dep-source, .dep-target').forEach(el => {
    el.classList.remove('dep-source', 'dep-target', 'dep-target-done');
  });
}

function toggleDependencyArrows(ticketId) {
  if (depArrowsTicketId === ticketId) {
    clearDependencyArrows();
    return;
  }
  clearDependencyArrows();

  const ticket = boardTickets.find(t => t.id === ticketId);
  const sourceCard = document.querySelector(`.ticket-card[data-ticket-id="${ticketId}"]`);
  if (!ticket || !sourceCard || !(ticket.dependsOn || []).length) return;

  const svg = document.getElementById('dep-arrows');
  const doneId = doneColumnId();
  depArrowsTicketId = ticketId;
  sourceCard.classList.add('dep-source');

  const srcRect = sourceCard.getBoundingClientRect();

  ticket.dependsOn.forEach(depId => {
    const targetCard = document.querySelector(`.ticket-card[data-ticket-id="${depId}"]`);
    if (!targetCard) return;
    const dep = boardTickets.find(t => t.id === depId);
    const isDepDone = dep && dep.column === doneId;

    targetCard.classList.add('dep-target');
    if (isDepDone) targetCard.classList.add('dep-target-done');

    const tgtRect = targetCard.getBoundingClientRect();

    // Start at the source edge facing the target, end at the target's near edge
    const goingRight = tgtRect.left > srcRect.right;
    const x1 = goingRight ? srcRect.right : (tgtRect.right < srcRect.left ? srcRect.left : srcRect.left + srcRect.width / 2);
    const y1 = srcRect.top + srcRect.height / 2;
    const x2 = goingRight ? tgtRect.left : (tgtRect.right < srcRect.left ? tgtRect.right : tgtRect.left + tgtRect.width / 2);
    const y2 = tgtRect.top + tgtRect.height / 2;

    const dx = Math.max(60, Math.abs(x2 - x1) / 2);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', `dep-line ${isDepDone ? 'dep-line-done' : 'dep-line-open'}`);
    path.setAttribute('d', `M ${x1} ${y1} C ${x1 + (goingRight ? dx : -dx)} ${y1}, ${x2 + (goingRight ? -dx : dx)} ${y2}, ${x2} ${y2}`);
    path.setAttribute('marker-end', `url(#dep-arrowhead-${isDepDone ? 'done' : 'open'})`);
    svg.appendChild(path);
  });

  svg.classList.remove('hidden');
}

// Any click outside a dependency badge dismisses the arrows
document.addEventListener('click', (e) => {
  if (depArrowsTicketId && !e.target.closest('.ticket-deps')) {
    clearDependencyArrows();
  }
});
window.addEventListener('resize', clearDependencyArrows);
window.addEventListener('scroll', clearDependencyArrows, true);


function activityText(activity) {
  if (i18n.language === 'en') return activity.details;
  const text = activity.details || '';
  if (activity.action === 'comment_added') return t('Comment: {body}', { body: text.replace(/^Comment: /, '') });
  if (activity.action === 'ticket_created' || activity.action === 'ticket_read') {
    return t(activity.action === 'ticket_created' ? 'Created ticket “{title}”' : 'Read ticket “{title}”', { title: text.replace(/^(?:Created|Read) ticket "/, '').replace(/"$/, '') });
  }
  if (activity.action === 'ticket_moved') {
    const match = text.match(/^(?:Moved to |Human (?:closed|reopened) → )(.+)$/);
    return match ? t('Moved to {column}', { column: columnTitle(match[1]) }) : t('Ticket moved');
  }
  if (activity.action === 'ticket_assigned') return t('Assigned to {name}', { name: text.replace(/^Assigned to /, '') });
  if (activity.action === 'tickets_listed') return t('{count} tickets listed', { count: text.match(/Listed (\d+)/)?.[1] || '' });
  if (activity.action === 'project_read') return t('Project read');
  return t(text);
}

function createActivityItem(a) {
  const agent = a.agentId
    ? (a.agent ? a.agent : (agents[a.agentId] || { name: t('unknown') }))
    : { name: t('Human') };
  const item = document.createElement('div');
  item.className = 'activity-item';
  item.innerHTML = `
    <span class="activity-text">
      <span class="agent-name">${escapeHtml(agent.name)}</span>
      ${escapeHtml(activityText(a))}
    </span>
    <span class="activity-time">${formatTime(a.timestamp)}</span>
  `;
  return item;
}

function renderActivity() {
  const list = document.getElementById('activity-list');
  const count = document.getElementById('activity-count');
  count.textContent = t('{count} events', { count: activities.length });
  list.innerHTML = '';

  activities.slice(0, 50).forEach(a => {
    list.appendChild(createActivityItem(a));
  });
}

function prependActivityEntry(a) {
  const list = document.getElementById('activity-list');
  if (!list) return;
  const item = createActivityItem(a);
  item.classList.add('activity-item-new');
  item.addEventListener('animationend', () => item.classList.remove('activity-item-new'), { once: true });
  list.insertBefore(item, list.firstChild);
  // Update count
  const count = document.getElementById('activity-count');
  const n = list.children.length;
  count.textContent = t('{count} events', { count: n });
  // Keep max 50 entries
  while (list.children.length > 50) list.removeChild(list.lastChild);
}

function createAuditItem(e) {
  const agent = e.agentId ? (agents[e.agentId] || { name: '???' }) : null;
  const item = document.createElement('div');
  item.className = 'audit-item';
  // Business-level actions (from service layer) vs HTTP-level (from middleware)
  const businessActions = ['LIST', 'READ', 'CREATE', 'UPDATE', 'DELETE', 'MOVE', 'COMMENT'];
  const isBusiness = businessActions.includes(e.method);
  if (isBusiness) {
    const details = e.requestBody ? ` (${escapeHtml(e.requestBody)})` : '';
    item.innerHTML = `
      <span class="audit-method ${e.method}">${e.method}</span>
      <span class="audit-agent">${agent ? escapeHtml(agent.name) : t('system')}</span>
      <span class="audit-path">${escapeHtml(e.path)}${details}</span>
      <span class="audit-time">${formatTime(e.timestamp)}</span>
    `;
    // A long name is cut off with an ellipsis, the tooltip has it in full
    const name = item.querySelector('.audit-agent');
    name.title = name.textContent;
  } else {
    item.innerHTML = `
      <span class="audit-method ${e.method}">${e.method}</span>
      <span class="audit-status">${e.statusCode}</span>
      <span class="audit-path">${escapeHtml(e.path)}${agent ? ` (${escapeHtml(agent.name)})` : ''}</span>
      <span class="audit-time">${formatTime(e.timestamp)}</span>
    `;
  }
  return item;
}

function renderAudit(entries) {
  const list = document.getElementById('audit-list');
  list.innerHTML = '';
  entries.forEach(e => list.appendChild(createAuditItem(e)));
}

function prependAuditEntry(e) {
  const list = document.getElementById('audit-list');
  if (!list || list.classList.contains('hidden')) return;
  const item = createAuditItem(e);
  item.classList.add('audit-item-new');
  item.addEventListener('animationend', () => item.classList.remove('audit-item-new'), { once: true });
  list.insertBefore(item, list.firstChild);
  // Keep max 50 entries
  while (list.children.length > 50) list.removeChild(list.lastChild);
}

// ---------------------------------------------------------------------------
// Human actions
// ---------------------------------------------------------------------------

async function closeTicket(projectId, ticketId) {
  await postJSON(`/api/projects/${projectId}/tickets/${ticketId}/close`, {});
  await loadBoard(projectId);
  await loadActivity(projectId);
}

async function openTicket(projectId, ticketId) {
  await postJSON(`/api/projects/${projectId}/tickets/${ticketId}/open`, {});
  await loadBoard(projectId);
  await loadActivity(projectId);
}

// Moving a ticket to another board: the ticket keeps its id, comments and
// history, but loses its dependencies (they never cross projects).
async function moveTicketToProject(projectId, ticketId, targetProjectId) {
  const res = await fetch(`/api/projects/${projectId}/tickets/${ticketId}/project`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target_project_id: targetProjectId }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}


// ---------------------------------------------------------------------------
// Ticket Detail Modal
// ---------------------------------------------------------------------------

let currentModalTicket = null;
// True while the open modal owns its own history entry (so closing = back).
let modalHistoryEntry = false;

// Details sidebar helpers: a row without a value is hidden entirely (Jira-style),
// unless a placeholder like "Unassigned" is given.
function toggleSideRow(el, visible) {
  const row = el && el.closest ? el.closest('.modal-side-row') : null;
  if (row) row.classList.toggle('hidden', !visible);
}

function setSideValue(id, value, placeholder) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = value || placeholder || '';
  toggleSideRow(el, !!(value || placeholder));
}

// Fills the "Project" row of the details sidebar. Picking a different project
// moves the ticket there (after confirming, since dependencies are dropped).
async function renderProjectPicker(ticket) {
  const select = document.getElementById('modal-project-select');
  if (!select) return;

  let projects = [];
  try {
    projects = await fetchJSON('/api/projects');
  } catch {
    projects = [];
  }

  select.innerHTML = '';
  projects.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    if (p.id === ticket.projectId) opt.selected = true;
    select.appendChild(opt);
  });
  select.disabled = projects.length < 2;

  select.onchange = async () => {
    const targetId = select.value;
    if (targetId === ticket.projectId) return;
    const targetName = projects.find(p => p.id === targetId)?.name || 'that project';
    const depNote = (ticket.dependsOn || []).length > 0
      ? t(' Its dependencies will be removed.')
      : '';
    if (!confirm(t('Move ticket “{ticket}” to project “{project}”?', { ticket: ticket.title, project: targetName }) + depNote)) {
      select.value = ticket.projectId;
      return;
    }
    try {
      await moveTicketToProject(ticket.projectId, ticket.id, targetId);
      closeModal();
      await loadBoard(currentProjectId);
      await loadActivity(currentProjectId);
    } catch (e) {
      alert(String(e.message || e));
      select.value = ticket.projectId;
    }
  };
}

async function openModal(projectId, ticketId, { fromRoute = false, refresh = false } = {}) {
  const version = ++modalLoadVersion;
  modalTarget = { projectId, id: ticketId, fromRoute };
  const previousComments = new Set([...document.querySelectorAll('.modal-comment')].map(el => el.dataset.commentId));
  const modal = document.getElementById('ticket-modal');
  let ticket, comments, revisions;
  try {
    [ticket, comments, revisions] = await Promise.all([
      fetchJSON(`/api/projects/${projectId}/tickets/${ticketId}`),
      fetchJSON(`/api/projects/${projectId}/tickets/${ticketId}/comments`),
      fetchJSON(`/api/projects/${projectId}/tickets/${ticketId}/revisions`),
    ]);
  } catch (e) {
    if (version !== modalLoadVersion) return;
    if (refresh && e.message !== 'HTTP 404') return;
    hideModal();
    // Unknown ticket in the URL: fall back to the board
    if (!fromRoute && !refresh) throw e;
    navigate(projectPath(projectId), { replace: true });
    return;
  }
  if (version !== modalLoadVersion || projectId !== currentProjectId) return;
  if (!ticket || !ticket.id) {
    if (fromRoute) navigate(projectPath(projectId), { replace: true });
    return;
  }

  currentModalTicket = ticket;
  if (!fromRoute && !refresh) {
    const replacingTicket = Boolean(parseRoute().ticketId);
    navigate(ticketPath(projectId, ticket.id), { replace: replacingTicket });
    if (!replacingTicket) modalHistoryEntry = true;
  }
  updateDocumentTitle();

  // Header
  const modalIdEl = document.getElementById('modal-ticket-id');
  modalIdEl.textContent = ticket.id;
  modalIdEl.title = t('Click to copy full ID');
  modalIdEl.onclick = () => copyId(ticket.id, modalIdEl);
  const badge = document.getElementById('modal-column-badge');
  badge.textContent = columnTitle(ticket.column);
  badge.className = 'modal-column-badge ' + ticket.column;
  badge.style.setProperty('--col-color', columnColor(currentProjectColumns.find(({ id }) => id === ticket.column) ?? { id: ticket.column }));

  // Priority badge next to the column badge
  const prioEl = document.getElementById('modal-priority');
  if (prioEl) {
    const meta = priorityMeta(ticket.priority);
    prioEl.textContent = `${meta.icon} ${meta.label}`;
    prioEl.className = `modal-priority prio-${ticket.priority || 'medium'}`;
    prioEl.title = `${t('Priority')}: ${meta.label}`;
  }

  // Work type badge (hidden entirely while the ticket is unclassified)
  const workEl = document.getElementById('modal-work-type');
  if (workEl) {
    const wtMeta = WORK_TYPE_META[ticket.workType];
    if (wtMeta) {
      workEl.textContent = `${wtMeta.icon} ${t(wtMeta.label)}`;
      workEl.className = `modal-work-type work-${ticket.workType}`;
      workEl.title = `${t(wtMeta.label)}: ${t(wtMeta.hint)}`;
    } else {
      workEl.textContent = '';
      workEl.className = 'modal-work-type hidden';
      workEl.title = '';
    }
    toggleSideRow(workEl, !!wtMeta);
  }

  // Title
  document.getElementById('modal-title').textContent = ticket.title;
  document.getElementById('modal-header-title').textContent = ticket.title;

  // Details sidebar: author
  const author = ticket.agentId ? (agents[ticket.agentId] || { name: '???' }) : null;
  setSideValue('modal-author', author ? author.name : '');

  // Assignee (read-only, agents assign themselves via API)
  const assignee = ticket.assigneeId ? (agents[ticket.assigneeId] || { name: '???' }) : null;
  setSideValue('modal-assignee-display', assignee ? assignee.name : '', t('Unassigned'));

  // Group
  setSideValue('modal-group-display', ticket.group || '');

  // Project picker – switching it moves the ticket to that board
  await renderProjectPicker(ticket);

  // Last touched
  setSideValue('modal-updated', formatTime(ticket.updatedAt));

  // Blocked reason (prominent when set)
  const blockedEl = document.getElementById('modal-blocked');
  if (blockedEl) {
    if (ticket.blockedReason) {
      blockedEl.innerHTML = `\u{26d4} <strong>${t('Blocked')}:</strong> ${escapeHtml(ticket.blockedReason)}`;
      blockedEl.style.display = '';
    } else {
      blockedEl.style.display = 'none';
    }
  }

  // Dependencies (with live status of each dependency ticket)
  const depsEl = document.getElementById('modal-deps');
  if (depsEl) {
    const deps = ticket.dependsOn || [];
    if (deps.length > 0) {
      const doneId = doneColumnId();
      const items = deps.map(depId => {
        const dep = boardTickets.find(t => t.id === depId);
        if (!dep) return `<div class="modal-dep-item">\u{2753} ${escapeHtml(depId)} (${t('not found')})</div>`;
        const done = dep.column === doneId;
        return `
          <div class="modal-dep-item ${done ? 'dep-done' : 'dep-open'}">
            ${done ? '\u{2705}' : '\u{23f3}'}
            <span class="modal-dep-id">${dep.id}</span>
            <span class="modal-dep-title">${escapeHtml(dep.title)}</span>
            <span class="modal-dep-col">${escapeHtml(columnTitle(dep.column))}</span>
          </div>`;
      }).join('');
      depsEl.innerHTML = `<div class="modal-deps-label">\u{2B07}\u{FE0F} ${t('Depends on:')}</div>${items}`;
      depsEl.style.display = '';
    } else {
      depsEl.style.display = 'none';
    }
  }

  // Description (Markdown rendered, monospace font for ASCII art)
  document.getElementById('modal-desc').innerHTML = renderMarkdown(ticket.description || '');

  // Comments
  const commentsEl = document.getElementById('modal-comments');
  if (comments.length === 0) {
    commentsEl.innerHTML = `<div class="modal-empty">${t('No comments yet.')}</div>`;
  } else {
    commentsEl.innerHTML = '';
    comments.reverse().forEach(c => {
      const a = c.agentId ? (agents[c.agentId] || { name: '???' }) : { name: t('Human') };
      const div = document.createElement('div');
      div.className = 'modal-comment';
      div.dataset.commentId = c.id;
      if (refresh && !previousComments.has(c.id)) {
        div.classList.add('modal-comment-new');
      }
      div.innerHTML = `
        <div class="modal-comment-header">
          <span class="modal-comment-agent">\u{1f916} ${escapeHtml(a.name)}</span>
          <span class="modal-comment-time">${formatTime(c.createdAt)}</span>
        </div>
        ${takenOverNote(c)}<div class="modal-comment-body markdown-body">${renderMarkdown(c.body)}</div>
      `;
      commentsEl.appendChild(div);
    });
  }

  // Revisions
  const revisionsEl = document.getElementById('modal-revisions');
  if (revisions.length === 0) {
    revisionsEl.innerHTML = `<div class="modal-empty">${t('No changes recorded yet.')}</div>`;
  } else {
    revisionsEl.innerHTML = '';
    revisions.forEach(r => {
      const a = r.takenOver?.author ? { name: r.takenOver.author } : r.agentId ? (agents[r.agentId] || { name: '???' }) : { name: t('Human') };
      const div = document.createElement('div');
      div.className = 'modal-revision';

      const fieldLabel = t(r.field);
      const agentField = r.field === 'assigneeId' || r.field === 'agentId';
      const readable = v => {
        if (r.field === 'deleted') return t(v ? 'Yes' : 'No');
        return (agentField && v && agents[v]) ? agents[v].name : v;
      };
      const oldVal = readable(r.oldValue) || t('(empty)');
      const newVal = readable(r.newValue) || t('(empty)');

      div.innerHTML = `
        <div class="modal-revision-header">
          <span class="modal-revision-agent">${escapeHtml(a.name)}</span>
          <span class="modal-revision-time">${formatTime(r.timestamp)}</span>
        </div>
        <div class="modal-revision-change">
          <span class="modal-revision-field">${escapeHtml(fieldLabel)}</span>:
          <span class="modal-revision-old">${escapeHtml(oldVal)}</span>
          &rarr;
          <span class="modal-revision-new">${escapeHtml(newVal)}</span>
        </div>
        ${r.takenOver ? takenOverNote({ takenOver: { ...r.takenOver, author: a.name } }) : ''}
      `;
      revisionsEl.appendChild(div);
    });
  }

  if (!refresh) {
    const draftsSection = document.getElementById('modal-drafts-section');
    draftsSection.hidden = true;
    draftsSection.open = true;
    const processSection = document.getElementById('modal-process-section');
    processSection.hidden = true;
    processSection.open = true;
  }
  void htmlDrafts.render(document.getElementById('ticket-drafts'), { projectId, id: ticketId });
  void processDiagrams.render(document.getElementById('ticket-process'), { projectId, id: ticketId });

  // Reset to comments tab
  if (!refresh) switchTab('comments');

  if (refresh) {
    modal.querySelector('.modal-ticket').animate(
      [{ boxShadow: '0 0 0 2px #35b8c9' }, { boxShadow: '0 0 0 0 transparent' }],
      { duration: 900 },
    );
  }

  // Start at the top only when opening a ticket; preserve the reader’s place on updates
  modal.classList.remove('hidden');
  if (!refresh && matchMedia('(max-width: 760px), (max-width: 1000px) and (pointer: coarse)').matches) {
    modal.scrollIntoView({ block: 'start' });
  }
  const body = modal.querySelector('.modal-body');
  if (body && !refresh) body.scrollTop = 0;
}

// Hides the modal without touching the URL (used by the router).
function hideModal() {
  ++modalLoadVersion;
  modalTarget = null;
  document.getElementById('ticket-modal').classList.add('hidden');
  currentModalTicket = null;
  updateDocumentTitle();
}

function closeModal(event) {
  if (event && event.target !== event.currentTarget) return;
  if (!currentModalTicket) return;
  hideModal();
  if (!currentProjectId) return;
  if (modalHistoryEntry) {
    // Drop the ticket entry so "back" doesn't reopen the modal
    modalHistoryEntry = false;
    history.back();
  } else {
    navigate(projectPath(currentProjectId));
  }
}

// Drafts sit above the description; the section only appears when a ticket has drafts.
document.getElementById('ticket-drafts')?.addEventListener('drafts-count', (event) => {
  const section = document.getElementById('modal-drafts-section');
  if (!section) return;
  section.hidden = event.detail === 0;
  document.getElementById('modal-drafts-count').textContent = event.detail > 0 ? `(${event.detail})` : '';
});

// Process diagrams (simplified BPMN) likewise only appear when the ticket has some.
document.getElementById('ticket-process')?.addEventListener('process-count', (event) => {
  const section = document.getElementById('modal-process-section');
  if (!section) return;
  section.hidden = event.detail === 0;
  document.getElementById('modal-process-count').textContent = event.detail > 0 ? `(${event.detail})` : '';
});

// Ticket as full page (like Jira): the board steps back; the choice survives reloads.
function setTicketFullPage(full) {
  document.body.classList.toggle('ticket-full', full);
  const btn = document.getElementById('ticket-fullpage');
  if (!btn) return;
  const label = i18n.t(full ? 'Show ticket beside the board' : 'Open ticket as full page');
  btn.setAttribute('aria-pressed', String(full));
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.firstElementChild.innerHTML = full ? '&#x2921;' : '&#x2922;';
  // Dependency arrows are drawn over the board; they must not survive its hiding
  window.dispatchEvent(new Event('resize'));
}
setTicketFullPage(localStorage.getItem('agentboard.ticketFull') === '1');
document.getElementById('ticket-fullpage')?.addEventListener('click', () => {
  const full = !document.body.classList.contains('ticket-full');
  localStorage.setItem('agentboard.ticketFull', full ? '1' : '0');
  setTicketFullPage(full);
});

// Activity feed can be folded away; the choice survives reloads.
function setActivityCollapsed(collapsed) {
  const feed = document.getElementById('activity-feed');
  const btn = document.getElementById('activity-toggle');
  if (!feed || !btn) return;
  feed.classList.toggle('collapsed', collapsed);
  btn.setAttribute('aria-expanded', String(!collapsed));
  btn.dataset.i18n = collapsed ? 'Show' : 'Hide';
  btn.textContent = t(btn.dataset.i18n);
  btn.dataset.i18nAriaLabel = collapsed ? 'Show activity feed' : 'Hide activity feed';
  btn.setAttribute('aria-label', t(btn.dataset.i18nAriaLabel));
  try { localStorage.setItem('agentboard.activityCollapsed', collapsed ? '1' : '0'); } catch { /* Private browsing */ }
}
document.getElementById('activity-toggle')?.addEventListener('click', () => {
  setActivityCollapsed(!document.getElementById('activity-feed').classList.contains('collapsed'));
});
// Collapsed unless the user opened it: the ticket and its drafts need the height.
try { setActivityCollapsed(localStorage.getItem('agentboard.activityCollapsed') !== '0'); } catch { setActivityCollapsed(true); }

// 13: appearance System / Light / Dark
function applyTheme(value) {
  if (value === 'light' || value === 'dark') document.documentElement.dataset.theme = value;
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('agentboard.theme', value); } catch { /* Private browsing */ }
}
(() => {
  const select = document.getElementById('ui-theme');
  if (!select) return;
  select.value = document.documentElement.dataset.theme || 'system';
  select.addEventListener('change', () => applyTheme(select.value));
})();

function switchTab(tabName) {
  document.querySelectorAll('.modal-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.tab === tabName);
  });
  document.querySelectorAll('.modal-tab-content').forEach(el => {
    el.classList.toggle('hidden', el.id !== `tab-${tabName}`);
  });
}

function handleCommentAdded(data) {
  const comment = data.commentAdded;
  if (!comment) return;

  // Reload board to update comment count badges
  if (currentProjectId) loadBoard(currentProjectId);

  if (modalTarget?.id === comment.ticketId) refreshOpenModal();
}

function refreshOpenModal() {
  if (!modalTarget) return;
  return openModal(modalTarget.projectId, modalTarget.id, {
    fromRoute: modalTarget.fromRoute,
    refresh: currentModalTicket?.id === modalTarget.id,
  });
}


// ---------------------------------------------------------------------------
// Columns Editor Modal (per-project board columns)
// ---------------------------------------------------------------------------

function slugifyColumnId(title) {
  return title
    .toLowerCase()
    .replace(/[äöüß]/g, (c) => ({ 'ä': 'ae', 'ö': 'oe', 'ü': 'ue', 'ß': 'ss' }[c]))
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'col';
}

function columnEditorRow(col) {
  const row = document.createElement('div');
  row.className = 'columns-editor-row';
  row.dataset.colId = col.id || '';
  row.dataset.storedTitle = col.title;
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', localizedColumnTitle(col) || t('Column name'));
  row.innerHTML = `
    <span class="columns-editor-drag">&#x2630;</span>
    <input type="text" class="columns-editor-title" aria-label="${t('Column name')}" value="${escapeHtml(localizedColumnTitle(col))}" placeholder="${t('Column name')}" maxlength="50">
    <span class="columns-editor-id">${col.id ? escapeHtml(col.id) : ''}</span>
    <button class="btn-small" title="${t('Move up')}" data-action="move-up">&#x25B2;</button>
    <button class="btn-small" title="${t('Move down')}" data-action="move-down">&#x25BC;</button>
    <button class="btn-small btn-remove-column" title="${t('Remove column')}" data-action="remove">&#x2715;</button>
    <label class="columns-editor-instruction">
      <span>${t('Instruction for AI agents')}</span>
      <textarea rows="3" maxlength="2000" placeholder="${t('What should AI agents do with tickets in this column?')}"></textarea>
    </label>
  `;
  const instruction = row.querySelector('textarea');
  instruction.value = localizedInstruction(col);
  // defaultValue is what was shown on opening; saveColumns() only sends changes.
  instruction.defaultValue = instruction.value;
  bindActions(row, {
    'move-up': () => moveColumnRow(row, -1),
    'move-down': () => moveColumnRow(row, 1),
    'remove': () => row.remove(),
  });
  return row;
}

/** What the person has seen before changing it. The local client refuses an outdated one. */
let shownColumns = [];

function openColumnsModal() {
  if (!currentProjectId) return;
  shownColumns = currentProjectColumns;
  const list = document.getElementById('columns-editor-list');
  list.innerHTML = '';
  currentProjectColumns.forEach(col => list.appendChild(columnEditorRow(col)));
  const errEl = document.getElementById('columns-error');
  errEl.style.display = 'none';
  document.getElementById('columns-modal').classList.remove('hidden');
}

function closeColumnsModal(event) {
  if (event && event.target !== event.currentTarget) return;
  document.getElementById('columns-modal').classList.add('hidden');
}

function addColumnRow() {
  document.getElementById('columns-editor-list').appendChild(columnEditorRow({ id: '', title: '' }));
}

function moveColumnRow(row, direction) {
  const sibling = direction < 0 ? row.previousElementSibling : row.nextElementSibling;
  if (!sibling) return;
  if (direction < 0) row.parentNode.insertBefore(row, sibling);
  else row.parentNode.insertBefore(sibling, row);
}

async function saveColumns() {
  const rows = [...document.querySelectorAll('#columns-editor-list .columns-editor-row')];
  const errEl = document.getElementById('columns-error');
  const usedIds = new Set();

  const columns = [];
  for (const row of rows) {
    const titleInput = row.querySelector('.columns-editor-title');
    // A translated default title that was not edited is saved as it was stored.
    const title = titleInput.value === titleInput.defaultValue ? row.dataset.storedTitle : titleInput.value.trim();
    if (!title) continue; // ignore empty rows
    // Existing columns keep their id (tickets reference it); new ones get a slug
    let id = row.dataset.colId || slugifyColumnId(title);
    while (usedIds.has(id)) id = `${id}_2`.slice(0, 32);
    usedIds.add(id);
    const instruction = row.querySelector('textarea');
    // An untouched instruction is left out, so the server keeps the stored one
    // even if an agent changed it meanwhile. New columns always send theirs.
    const unchanged = row.dataset.colId && instruction.value === instruction.defaultValue;
    columns.push(unchanged ? { id, title } : { id, title, instruction: instruction.value });
  }

  try {
    const res = await fetch(`/api/projects/${currentProjectId}/columns`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ columns, shown: shownColumns }),
    });
    const body = await res.json();
    if (!res.ok) {
      errEl.textContent = body.error || `HTTP ${res.status}`;
      if (body.present) {
        shownColumns = body.present.columns;
        errEl.textContent = t('Not saved: someone else has changed the columns. They are now: {columns}. Saving again replaces them with yours.', { columns: shownColumns.map(col => col.title).join(', ') });
      }
      errEl.style.display = 'block';
      return;
    }
    closeColumnsModal();
    // The projectChanged subscription re-renders the board; do it directly
    // too in case the WebSocket is reconnecting.
    currentProjectColumns = body.columns;
    renderBoardColumns();
    prevTicketState = new Map();
    prevGroupState = new Map();
    await loadBoard(currentProjectId);
  } catch (e) {
    errEl.textContent = String(e);
    errEl.style.display = 'block';
  }
}


/** Copies a text and says on the button for a moment whether it worked. */
function copyText(btn, text) {
  const show = (label, isCopied) => {
    btn.textContent = label;
    btn.classList.toggle('copied', isCopied);
  };
  const back = () => { setTimeout(() => { show(t('Copy'), false); }, 2000); };
  navigator.clipboard.writeText(text).then(() => { show(`✓ ${t('Copied!')}`, true); back(); }, () => { show(t('Copy failed'), false); back(); });
}

function copyId(fullId, el) {
  navigator.clipboard.writeText(fullId).then(() => {
    const original = el.textContent;
    el.textContent = t('Copied!');
    el.classList.add('copied');
    setTimeout(() => {
      el.textContent = original;
      el.classList.remove('copied');
    }, 1200);
  });
}


// ---------------------------------------------------------------------------
// Agent access indicator (briefly shows who is reading or changing a ticket)
// ---------------------------------------------------------------------------

const ACCESS_LABELS = {
  list: 'scanning',
  read: 'reading',
  create: 'creating',
  update: 'editing',
  move: 'moving',
  assign: 'assigning',
  unassign: 'unassigning',
  comment: 'commenting',
  delete: 'deleting',
};

function handleTicketAccessed(data) {
  const { ticketId, agentId, agentName, action } = data.ticketAccessed;
  console.log('[agentboard] ticketAccessed event:', { ticketId: ticketId?.slice(0, 8), agentId, agentName, action });

  if (!ticketAccesses.has(ticketId)) {
    ticketAccesses.set(ticketId, new Map());
  }
  const accesses = ticketAccesses.get(ticketId);

  if (accesses.has(agentId)) {
    clearTimeout(accesses.get(agentId).timer);
  }

  const timer = setTimeout(() => {
    accesses.delete(agentId);
    if (accesses.size === 0) ticketAccesses.delete(ticketId);
    renderAccessEffect(ticketId);
  }, ACCESS_EFFECT_DURATION);

  accesses.set(agentId, { name: agentName, action, timer });
  renderAccessEffect(ticketId, true);
}

function renderAccessEffect(ticketId, restartAnimation = false) {
  const card = document.querySelector(`.ticket-card[data-ticket-id="${ticketId}"]`);
  if (!card) return;

  const existing = card.querySelector('.access-badges');
  if (existing) existing.remove();
  card.classList.remove('ticket-accessed', 'ticket-access-write');

  const accesses = ticketAccesses.get(ticketId);
  if (!accesses || accesses.size === 0) return;

  if ([...accesses.values()].some(({ action }) => !['list', 'read'].includes(action))) {
    card.classList.add('ticket-access-write');
  }
  if (restartAnimation) void card.offsetWidth;
  card.classList.add('ticket-accessed');

  const container = document.createElement('div');
  container.className = 'access-badges';

  accesses.forEach(({ name, action }) => {
    const badge = document.createElement('div');
    const isWrite = !['list', 'read'].includes(action);
    badge.className = `access-badge${isWrite ? ' access-badge-write' : ''}`;
    badge.innerHTML = `<span class="access-dot"></span> ${escapeHtml(name)} <span class="access-label">${t(ACCESS_LABELS[action] || 'accessing')}</span>`;
    container.appendChild(badge);
  });

  card.insertBefore(container, card.firstChild);
}

function reapplyAllAccessEffects() {
  ticketAccesses.forEach((_, ticketId) => {
    renderAccessEffect(ticketId);
  });
}

function clearAllAccessTimers() {
  ticketAccesses.forEach(accesses => {
    accesses.forEach(({ timer }) => clearTimeout(timer));
  });
  ticketAccesses.clear();
}

// ---------------------------------------------------------------------------
// GraphQL WebSocket subscriptions (realtime)
// ---------------------------------------------------------------------------

function connectWebSocket(projectId) {
  clearTimeout(reconnectTimer);
  if (ws) {
    ws.onclose = null; // prevent old socket's onclose from interfering
    ws.close();
    ws = null;
  }

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${location.host}/graphql`;

  console.log('[agentboard] Connecting WebSocket to', wsUrl);
  const socket = new WebSocket(wsUrl, 'graphql-transport-ws');
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return; // stale socket
    console.log('[agentboard] WebSocket open, sending connection_init');
    socket.send(JSON.stringify({ type: 'connection_init' }));
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return; // stale socket
    const msg = JSON.parse(event.data);
    console.log('[agentboard] WS message:', msg.type, msg.id || '');

    if (msg.type === 'connection_ack') {
      boardNotifications.setConnected(true);
      console.log('[agentboard] Connected! Subscribing to events', projectId ? `for project ${projectId}` : '(overview)');
      // Always subscribe to global events
      subscribeGlobal(socket, '12', 'boardEventAdded', 'id kind projectId projectName ticketId ticketTitle actorName detail timestamp');
      subscribeGlobal(socket, '6', 'agentChanged', 'id name createdAt');
      subscribeGlobal(socket, '7', 'projectChanged', 'id name description columns { id title instruction } createdAt');
      subscribeGlobal(socket, '9', 'auditAdded', 'id agentId method path statusCode requestBody timestamp');
      subscribeGlobal(socket, '11', 'runtimeStatusChanged', 'working idle codexWorking claudeWorking openCodeWorking cursorWorking workingSince workingForSeconds hosts { host workingCodex workingClaude workingOpenCode workingCursor idleCodex idleClaude idleOpenCode idleCursor reportedAt }');
      // Project-specific subscriptions only when viewing a project
      if (projectId) {
        subscribe(socket, '1', 'ticketCreated', projectId);
        subscribe(socket, '2', 'ticketUpdated', projectId);
        subscribe(socket, '3', 'ticketMoved', projectId);
        subscribe(socket, '4', 'activityAdded', projectId);
        subscribe(socket, '5', 'ticketDeleted', projectId);
        subscribe(socket, '8', 'ticketAccessed', projectId);
        subscribe(socket, '10', 'commentAdded', projectId);
      }
      socket.send(JSON.stringify({ type: 'ping' }));
    }

    if (msg.type === 'ping') {
      socket.send(JSON.stringify({ type: 'pong', payload: msg.payload }));
    }

    // Catch up after subscribing: events missed during disconnects are not replayed.
    if (msg.type === 'pong') {
      boardNotifications.load();
      if (projectId === currentProjectId && projectId) {
        loadBoard(projectId);
        loadActivity(projectId);
        refreshOpenModal();
      } else if (!currentProjectId) {
        loadProjectOverview();
      }
      loadAgents();
    }

    if (msg.type === 'next') {
      console.log('[agentboard] Subscription event:', msg.id, msg.payload);
      handleSubscriptionEvent(msg.id, msg.payload?.data);
    }

    if (msg.type === 'error') {
      console.error('[agentboard] Subscription error:', msg.payload);
    }
  };

  socket.onerror = (err) => {
    console.error('[agentboard] WebSocket error:', err);
  };

  socket.onclose = (event) => {
    console.log('[agentboard] WebSocket closed, code:', event.code, 'reason:', event.reason);
    if (ws !== socket) return; // already replaced by a new connection
    ws = null;
    boardNotifications.setConnected(false);
    // The session ended (signed out elsewhere, admin key replaced)
    if (event.code === 4403) {
      location.href = `/login.html?next=${encodeURIComponent(location.pathname)}`;
      return;
    }
    // Reconnect after 2 seconds
    reconnectTimer = setTimeout(() => {
      connectWebSocket(currentProjectId);
    }, 2000);
  };
}

function subscribe(socket, id, eventName, projectId) {
  let query;
  if (eventName === 'activityAdded') {
    query = `subscription { ${eventName}(projectId: "${projectId}") { id agentId agent { id name } ticketId action details timestamp } }`;
  } else if (eventName === 'ticketAccessed') {
    query = `subscription { ${eventName}(projectId: "${projectId}") { ticketId projectId agentId agentName action } }`;
  } else if (eventName === 'commentAdded') {
    query = `subscription { ${eventName}(projectId: "${projectId}") { id ticketId agent { id name } body createdAt } }`;
  } else {
    query = `subscription { ${eventName}(projectId: "${projectId}") { id projectId title description column position group blockedReason priority workType dependsOn agentId assigneeId agent { id name } assignee { id name } createdAt updatedAt } }`;
  }

  socket.send(JSON.stringify({
    id,
    type: 'subscribe',
    payload: { query },
  }));
}

function subscribeGlobal(socket, id, eventName, fields) {
  socket.send(JSON.stringify({
    id,
    type: 'subscribe',
    payload: { query: `subscription { ${eventName} { ${fields} } }` },
  }));
}

function handleSubscriptionEvent(subId, data) {
  if (!data) return;
  if (subId === '12') {
    if (data.boardEventAdded) {
      boardNotifications.receive(data.boardEventAdded);
      if (data.boardEventAdded.ticketId === modalTarget?.id && data.boardEventAdded.detail?.includes('HTML draft')) {
        void htmlDrafts.render(document.getElementById('ticket-drafts'), modalTarget);
      }
      if (data.boardEventAdded.ticketId === modalTarget?.id && data.boardEventAdded.detail?.includes('Process diagram')) {
        void processDiagrams.render(document.getElementById('ticket-process'), modalTarget);
      }
    }
    return;
  }

  // Agent changed → reload agents (global, no project needed)
  if (subId === '6') {
    loadAgents();
    return;
  }

  // Project changed → reload overview if visible; if the open project's
  // columns changed, re-render the board with the new column set
  if (subId === '7') {
    const changed = data.projectChanged;
    if (!currentProjectId) {
      loadProjectOverview();
    } else if (changed && changed.id === currentProjectId) {
      refreshTakeover().catch(() => undefined);
      const newCols = (changed.columns && changed.columns.length) ? changed.columns : FALLBACK_COLUMNS;
      if (columnsSignature(newCols) !== columnsSignature(currentProjectColumns)) {
        currentProjectColumns = newCols;
        renderBoardColumns();
        prevTicketState = new Map();
        prevGroupState = new Map();
        loadBoard(currentProjectId);
      }
      if (changed.name) {
        currentProjectName = changed.name;
        const heading = document.querySelector('.board-project-title');
        if (heading) heading.textContent = changed.name;
        updateDocumentTitle();
        document.getElementById('current-project-name').textContent = `← ${changed.name}`;
      }
    }
    return;
  }

  // Audit event → prepend to audit log in realtime
  if (subId === '9') {
    if (data.auditAdded) prependAuditEntry(data.auditAdded);
    return;
  }

  if (subId === '11') {
    loadRuntimeStatus();
    return;
  }

  if (!currentProjectId) return;

  // Any ticket event (create, update, move, delete) → reload board, activity, agents
  if (subId === '1' || subId === '2' || subId === '3' || subId === '5') {
    loadBoard(currentProjectId);
    loadActivity(currentProjectId);
    loadAgents();
    const ticket = data.ticketCreated || data.ticketUpdated || data.ticketMoved || data.ticketDeleted;
    if (ticket?.id === modalTarget?.id) {
      if (subId === '5') {
        hideModal();
        navigate(projectPath(currentProjectId), { replace: true });
      } else refreshOpenModal();
    } else if (currentModalTicket?.dependsOn?.includes(ticket?.id)) {
      refreshOpenModal();
    }
  }

  // Activity event → prepend with animation (no full reload)
  if (subId === '4') {
    if (data.activityAdded) prependActivityEntry(data.activityAdded);
  }

  // Ticket accessed → briefly show agent and operation on its card
  if (subId === '8') {
    handleTicketAccessed(data);
  }

  // Comment added → refresh modal if open for that ticket + reload board for comment count
  if (subId === '10') {
    handleCommentAdded(data);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Also escapes quotes: results are used inside attribute values (value="…").
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Tickets and comments are untrusted: agents and API clients write them, the
// admin's browser renders them. Only formatting survives. No class, id, style
// or data-* attributes, so content cannot imitate or restyle parts of the UI.
const MARKDOWN_SANITIZER = {
  ALLOWED_TAGS: [
    'a', 'b', 'blockquote', 'br', 'code', 'del', 'details', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'hr', 'i', 'img', 'input', 'kbd', 'li', 'ol', 'p', 'pre', 's', 'span', 'strong', 'sub', 'summary', 'sup',
    'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul',
  ],
  ALLOWED_ATTR: ['align', 'alt', 'checked', 'colspan', 'disabled', 'height', 'href', 'rowspan', 'src', 'start', 'title', 'type', 'width'],
  ALLOW_ARIA_ATTR: false,
  ALLOW_DATA_ATTR: false,
};

// The only input Markdown produces is the disabled checkbox of a task list.
function dropNonTaskInputs(node) {
  if (node.nodeName === 'INPUT' && !(node.getAttribute('type') === 'checkbox' && node.hasAttribute('disabled'))) {
    node.remove();
  }
}

function renderMarkdown(text) {
  if (!text) return '';
  // Without the sanitizer show plain text, never raw HTML.
  if (typeof marked === 'undefined' || typeof DOMPurify === 'undefined' || !DOMPurify.isSupported) {
    return escapeHtml(text);
  }
  return DOMPurify.sanitize(marked.parse(text, { breaks: true }), MARKDOWN_SANITIZER);
}

if (typeof DOMPurify !== 'undefined' && DOMPurify.isSupported) {
  DOMPurify.addHook('afterSanitizeAttributes', dropNonTaskInputs);
}

// Runs the handler named by data-action when an element inside root is clicked.
// Inline onclick attributes are blocked by the Content-Security-Policy.
function bindActions(root, handlers) {
  root.querySelectorAll('[data-action]').forEach((el) => {
    const handler = handlers[el.dataset.action];
    if (!handler) return;
    el.addEventListener('click', (event) => {
      // Cards and rows are click targets themselves; page buttons are not.
      if (root !== document) event.stopPropagation();
      handler(el);
    });
  });
}

function formatTime(timestamp) {
  const date = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/.test(timestamp) ? timestamp : timestamp + 'Z');
  const seconds = Math.max(0, Math.floor((Date.now() - date) / 1000));
  if (seconds >= 86400) return date.toLocaleDateString(i18n.language);
  const [value, unit] = seconds < 60 ? [seconds, 'second'] : seconds < 3600 ? [Math.floor(seconds / 60), 'minute'] : [Math.floor(seconds / 3600), 'hour'];
  return new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto', style: 'short' }).format(-value, unit);
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

bindActions(document, {
  'show-overview': () => showOverview(),
  'edit-columns': () => openColumnsModal(),
  'logout': () => logout(),
  'close-ticket-modal': () => closeModal(),
  'show-comments': () => switchTab('comments'),
  'show-history': () => switchTab('history'),
  'close-columns': () => closeColumnsModal(),
  'add-column': () => addColumnRow(),
  'save-columns': () => saveColumns(),
  'close-instruction': () => document.getElementById('instruction-dialog').close(),
});
document.querySelector('.logo-link').addEventListener('click', (event) => {
  event.preventDefault();
  showOverview();
});
// Clicking the backdrop (not the dialog itself) closes the dialog
document.getElementById('columns-modal').addEventListener('click', closeColumnsModal);
document.getElementById('instruction-dialog').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) event.currentTarget.close();
});

function hideLoading() {
  const loading = document.getElementById('loading-screen');
  if (loading) {
    loading.classList.add('hidden');
  }
  // Show overview if nothing is selected yet
  if (!currentProjectId) {
    document.getElementById('project-overview').style.display = 'flex';
  }
}

let currentProjectName = null;
let currentProject = null;

// Returns false if the project could not be opened (e.g. unknown id in the URL).
async function selectProject(projectId, projectName, { fromRoute = false, replace = false } = {}) {
  if (!projectId) {
    await showOverview({ fromRoute });
    return false;
  }

  // Load the project first (column config + name for deep links)
  let project;
  try {
    project = await fetchJSON(`/api/projects/${projectId}`);
  } catch {
    project = null;
  }
  if (!project || !project.id) {
    await showOverview({ replace: true });
    return false;
  }

  currentProjectId = project.id;
  currentProject = project;
  showTakeover(project);
  currentProjectName = project.name || projectName || null;
  doneTicketRenderLimit = DONE_TICKET_BATCH_SIZE;
  if (!fromRoute) navigate(projectPath(currentProjectId), { replace });
  updateDocumentTitle();

  const board = document.getElementById('board');
  const overview = document.getElementById('project-overview');
  const activityFeed = document.getElementById('activity-feed');
  const auditPanel = document.getElementById('audit-panel');
  const projectLabel = document.getElementById('current-project-name');

  // Stop overview polling
  if (overviewPollTimer) { clearInterval(overviewPollTimer); overviewPollTimer = null; }

  {
    overview.style.display = 'none';
    board.classList.remove('hidden');
    board.style.display = 'grid';
    activityFeed.classList.remove('hidden');
    activityFeed.style.display = 'flex';
    auditPanel.classList.remove('hidden');
    auditPanel.style.display = 'block';
    projectLabel.textContent = `\u2190 ${currentProjectName || t('Back')}`;
    projectLabel.style.display = '';
    document.getElementById('edit-columns-btn').style.display = '';

    currentProjectColumns = (project.columns && project.columns.length) ? project.columns : FALLBACK_COLUMNS;
    renderBoardColumns();
    prevTicketState = new Map();
    prevGroupState = new Map();

    await loadBoard(currentProjectId);
    await loadActivity(currentProjectId);
    await loadAudit();
    connectWebSocket(currentProjectId);
  }
  return true;
}

async function showOverview({ fromRoute = false, replace = false } = {}) {
  isOverviewWanted = true;
  currentProjectId = null;
  currentProject = null;
  showTakeover(null);
  currentProjectName = null;
  if (currentModalTicket) hideModal();
  if (!fromRoute) navigate('/', { replace });
  updateDocumentTitle();

  const board = document.getElementById('board');
  const overview = document.getElementById('project-overview');
  const activityFeed = document.getElementById('activity-feed');
  const auditPanel = document.getElementById('audit-panel');
  const projectLabel = document.getElementById('current-project-name');

  board.classList.add('hidden');
  overview.style.display = 'flex';
  activityFeed.classList.add('hidden');
  auditPanel.classList.add('hidden');
  projectLabel.style.display = 'none';
  document.getElementById('edit-columns-btn').style.display = 'none';
  clearDependencyArrows();

  if (ws) { ws.close(); ws = null; }
  clearAllAccessTimers();

  await loadProjectOverview();
  connectWebSocket(null);

  // Poll for stat updates while on overview
  if (overviewPollTimer) clearInterval(overviewPollTimer);
  overviewPollTimer = setInterval(() => {
    if (!currentProjectId) loadProjectOverview();
  }, 5000);
}


async function init() {
  try {
    await Promise.all([loadAgents(), loadRuntimeStatus()]);
    if (parseRoute().projectId) {
      await applyRoute(); // deep link to a project / ticket
    } else {
      await loadProjectOverview(); // may auto-select if single project
    }
  } catch (e) {
    console.error('[agentboard] Init failed:', e);
  }
  hideLoading();
  runtimePollTimer = setInterval(loadRuntimeStatus, 15000);
  runtimeDurationTimer = setInterval(() => {
    if (runtimeStatusSnapshot) renderRuntimeStatus(runtimeStatusSnapshot);
  }, 1000);

  // Start overview polling + WS if still on overview (unless showOverview already did)
  if (!currentProjectId && !overviewPollTimer) {
    connectWebSocket(null);
    overviewPollTimer = setInterval(() => {
      if (!currentProjectId) loadProjectOverview();
    }, 5000);
  }

  // Audit toggle
  document.getElementById('audit-toggle').addEventListener('click', () => {
    const list = document.getElementById('audit-list');
    const btn = document.getElementById('audit-toggle');
    if (list.classList.contains('hidden')) {
      list.classList.remove('hidden');
      list.style.display = 'block';
      btn.dataset.i18n = 'Hide';
      btn.textContent = t('Hide');
      btn.dataset.i18nAriaLabel = 'Hide audit log';
      btn.setAttribute('aria-label', t('Hide audit log'));
      btn.setAttribute('aria-expanded', 'true');
      loadAudit();
    } else {
      list.classList.add('hidden');
      btn.dataset.i18n = 'Show';
      btn.textContent = t('Show');
      btn.dataset.i18nAriaLabel = 'Show audit log';
      btn.setAttribute('aria-label', t('Show audit log'));
      btn.setAttribute('aria-expanded', 'false');
    }
  });
}

// ---------------------------------------------------------------------------
// Ticket search (header): full ticket ID, short ID, ID fragment or title,
// across all projects. Enter opens the first hit, "/" focuses the field.
// ---------------------------------------------------------------------------

let ticketSearchTimer = null;
let ticketSearchVersion = 0;
let ticketSearchHits = [];
let ticketSearchActive = -1;

function setTicketSearchOpen(open) {
  const input = document.getElementById('ticket-search-input');
  const list = document.getElementById('ticket-search-results');
  list.hidden = !open;
  input.setAttribute('aria-expanded', String(open));
  if (!open) {
    ticketSearchActive = -1;
    input.removeAttribute('aria-activedescendant');
  }
}

function highlightTicketSearch(index) {
  const items = document.querySelectorAll('#ticket-search-results .ticket-search-hit');
  ticketSearchActive = items.length ? (index + items.length) % items.length : -1;
  items.forEach((el, i) => el.setAttribute('aria-selected', String(i === ticketSearchActive)));
  const input = document.getElementById('ticket-search-input');
  if (ticketSearchActive >= 0) {
    input.setAttribute('aria-activedescendant', items[ticketSearchActive].id);
    items[ticketSearchActive].scrollIntoView({ block: 'nearest' });
  } else {
    input.removeAttribute('aria-activedescendant');
  }
}

function renderTicketSearchResults(hits, message) {
  const list = document.getElementById('ticket-search-results');
  ticketSearchHits = hits;
  if (message) {
    list.innerHTML = `<li class="ticket-search-empty">${escapeHtml(message)}</li>`;
  } else {
    list.innerHTML = hits.map((h, i) => `
      <li id="ticket-search-hit-${i}" class="ticket-search-hit" role="option" aria-selected="false" data-index="${i}">
        <span class="ticket-search-hit-title">${escapeHtml(h.title)}</span>
        <span class="ticket-search-hit-id">${escapeHtml(h.id)}</span>
        <span class="ticket-search-hit-meta">${escapeHtml(h.projectName)} · ${escapeHtml(h.columnTitle)}</span>
      </li>`).join('');
  }
  setTicketSearchOpen(true);
  highlightTicketSearch(message ? -1 : 0);
}

async function runTicketSearch(query) {
  const version = ++ticketSearchVersion;
  if (query.replace(/^\s*#/, '').trim() === '') {
    ticketSearchHits = [];
    setTicketSearchOpen(false);
    return;
  }
  try {
    const hits = await fetchJSON(`/api/search?q=${encodeURIComponent(query)}&limit=20`);
    if (version !== ticketSearchVersion) return;
    renderTicketSearchResults(hits, hits.length ? null : t('No tickets found'));
  } catch (e) {
    if (version !== ticketSearchVersion) return;
    console.error('[agentboard] Search failed:', e);
    renderTicketSearchResults([], t('Search failed'));
  }
}

async function openTicketSearchHit(index) {
  const hit = ticketSearchHits[index];
  if (!hit) return;
  const input = document.getElementById('ticket-search-input');
  setTicketSearchOpen(false);
  input.value = '';
  input.blur();
  navigate(ticketPath(hit.projectId, hit.id));
  await applyRoute();
}

function initTicketSearch() {
  const input = document.getElementById('ticket-search-input');
  const list = document.getElementById('ticket-search-results');
  input.addEventListener('input', () => {
    clearTimeout(ticketSearchTimer);
    ticketSearchTimer = setTimeout(() => runTicketSearch(input.value), 150);
  });
  input.addEventListener('focus', () => {
    if (ticketSearchHits.length && input.value.trim()) setTicketSearchOpen(true);
  });
  input.addEventListener('keydown', async (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (list.hidden) return;
      highlightTicketSearch(ticketSearchActive + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(ticketSearchTimer);
      // Pasted ID + immediate Enter: search first, then open the best hit.
      if (list.hidden || ticketSearchActive < 0) await runTicketSearch(input.value);
      await openTicketSearchHit(Math.max(ticketSearchActive, 0));
    } else if (event.key === 'Escape') {
      setTicketSearchOpen(false);
      input.blur();
    }
  });
  // mousedown (not click) so the input's blur does not close the list first
  list.addEventListener('mousedown', (event) => {
    const hit = event.target.closest('.ticket-search-hit');
    if (!hit) return;
    event.preventDefault();
    openTicketSearchHit(Number(hit.dataset.index));
  });
  input.addEventListener('blur', () => setTimeout(() => setTicketSearchOpen(false), 100));
  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (target.closest && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    event.preventDefault();
    input.focus();
    input.select();
  });
}

initTicketSearch();

// Ensure the loading screen is painted before init runs
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    init();
  });
});

window.addEventListener('app-languagechange', () => {
  loadAgents();
  if (runtimeStatusSnapshot) renderRuntimeStatus(runtimeStatusSnapshot);
  if (currentProjectId) {
    renderBoardColumns();
    prevTicketState = new Map();
    prevGroupState = new Map();
    renderBoard(boardTickets, { preserveScroll: true });
    renderActivity();
    refreshOpenModal();
  } else {
    prevOverviewStats = {};
    loadProjectOverview();
  }
});
