// Projects that become encrypted ones, or have become one. The takeover itself
// happens in agentboard-client, which adds `window.openTakeOver`.

/** Text for a project that is involved in a takeover, else null. */
function takeoverText({ takenOver, takenFrom }) {
  if (takenOver?.status === 'running') return t('This project is being moved to an encrypted project. Until that is finished, nothing can be changed here.');
  if (takenOver) return t('This project was moved to an encrypted project. It stays here as a read-only archive.');
  if (takenFrom?.status === 'running') return t('This project is still being taken over. Nobody can work in it before the release.');
  return null;
}

/** Whether the server can read the project. Known from how it is stored, not from its name. */
function encryptionTag({ encrypted }) {
  return encrypted === undefined ? '' : `<span class="encryption-tag${encrypted ? ' is-encrypted' : ''}">${t(encrypted ? 'Encrypted' : 'Not encrypted')}</span>`;
}

/** Short form for the list of projects. */
function takeoverBadge({ takenOver, takenFrom }) {
  const status = takenOver?.status ?? (takenFrom?.status === 'running' ? 'running' : null);
  return status ? `<div class="takeover-badge">${t(status === 'running' ? 'Takeover in progress' : 'Moved, read-only')}</div>` : '';
}

/** Above the board. Without a project, or with an ordinary one, there is no notice. */
function showTakeover(project) {
  const notice = document.getElementById('takeover-notice');
  const text = project && takeoverText(project);
  notice.hidden = !text;
  notice.replaceChildren();
  if (!text) return;
  notice.append(text);
  if (project.takenOver) {
    const id = project.takenOver.projectId;
    // Only the local board can show an encrypted project
    const target = document.createElement(window.openTakeOver ? 'a' : 'code');
    if (window.openTakeOver) target.href = projectPath(id);
    target.textContent = id;
    notice.append(` ${t('New project:')} `, target, '. ');
    if (!window.openTakeOver) notice.append(t('Members open it with agentboard-client on their own computer.'));
  } else if (window.openTakeOver) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn-small';
    button.textContent = t('Continue the takeover');
    button.addEventListener('click', () => window.openTakeOver(project.takenFrom.projectId));
    notice.append(button);
  }
}

/** Who wrote something in the old project. Outside of the text, where nobody can type it. */
const takenOverWords = ({ author, createdAt }) => t('Taken over, not signed by the author: {author}, {time}', { author, time: formatTime(createdAt) });
function takenOverNote({ takenOver }) {
  return takenOver ? `<span class="taken-over-note">${escapeHtml(takenOverWords(takenOver))}</span>` : '';
}

/** The same for a draft, whose review and approval do not count any more. */
function takenOverDraftNote({ author, createdAt, version, review, approvedAt }) {
  return [
    `${takenOverWords({ author, createdAt })}.`,
    t('It was version {version}.', { version }),
    ...(review ? [t(review.status === 'passed' ? 'There was a passed review by {name}, which does not count here: {findings}' : 'There was a review by {name} that asked for changes, which does not count here: {findings}', { name: review.author, findings: review.findings })] : []),
    ...(approvedAt ? [t('It was approved in the old project on {time}. That approval was not signed and does not count here.', { time: formatTime(approvedAt) })] : []),
  ].join(' ');
}

/** After a change of the open project. */
async function refreshTakeover() {
  const id = currentProjectId;
  const project = await fetchJSON(`/api/projects/${id}`);
  if (id === currentProjectId) showTakeover(project);
}

/** What deleting content for good does not reach. */
async function showPurgeLimits(entry) {
  const { projectId } = parseRoute();
  const { takenFrom } = projectId ? await fetchJSON(`/api/projects/${projectId}`) : entry;
  const note = document.getElementById('purge-takeover');
  note.hidden = takenFrom?.status !== 'released' || takenFrom.sourceDeleted;
  if (!note.hidden) {
    note.textContent = t('This project was taken over. The old project {id} may still contain this content in readable form. It stays read-only, and only deleting it removes the content there: in the settings under “Take over projects”, or with “agentboard-client take-over {id} --delete-old”.', { id: takenFrom.projectId });
  }
}
