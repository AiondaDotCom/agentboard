// ---------------------------------------------------------------------------
// Changing and deleting a ticket. The local client refuses what was decided on
// an outdated state. Then this page shows what is there now, and keeps what was typed.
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
    if (work) element.addEventListener('click', work);
    return element;
  };
  const route = ({ projectId, id }) => `/api/projects/${projectId}/tickets/${id}`;
  const FIELDS = [['title', 'Title'], ['description', 'Description'], ['priority', 'Priority'], ['blockedReason', 'Blocked reason']];
  const LABELS = { ...Object.fromEntries(FIELDS), column: 'Status', workType: 'Work type', group: 'Group', assigneeId: 'Assignee', dependsOn: 'dependsOn', comment: 'New comment', attachment: 'Draft or process diagram', deletion: 'Trash' };
  const DELETIONS = { deleted: 'Moved to the trash', restored: 'Restored' };

  function open(title, className, submitKey, submitClass, submit) {
    const dialog = el('dialog', undefined, `language-welcome key-dialog edit-ticket ${className}`);
    const heading = el('h2', t(title));
    heading.id = 'edit-ticket-heading';
    dialog.setAttribute('aria-labelledby', heading.id);
    const form = el('form', undefined, 'local-form');
    const error = el('p', undefined, 'dialog-error');
    error.id = 'edit-ticket-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const actions = el('div', undefined, 'dialog-actions');
    const save = el('button', t(submitKey), `btn-small ${submitClass}`);
    save.type = 'submit';
    actions.append(button('Cancel', '', () => { dialog.close(); }), save);
    form.append(error, actions);
    dialog.append(heading, form);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void runInDialog(error.id, save, () => submit(dialog));
    });
    dialog.addEventListener('close', () => { dialog.remove(); });
    document.body.append(dialog);
    return { dialog, form, error };
  }

  function inputFor(field, value) {
    const input = el(field === 'description' || field === 'blockedReason' ? 'textarea' : field === 'priority' ? 'select' : 'input', undefined, 'dialog-input');
    input.name = field;
    if (field === 'priority') input.append(...Object.keys(PRIORITY_META).map((id) => new Option(priorityMeta(id).label, id)));
    if (field === 'title') Object.assign(input, { required: true, maxLength: 500, autocomplete: 'off' });
    input.value = value ?? '';
    return input;
  }

  function edit(ticket) {
    // What the form was filled with. After a conflict, what the person has been shown instead
    const base = { ...ticket };
    const inputs = new Map();
    const { dialog, form, error } = open('Edit ticket', '', 'Save', 'btn-primary', async () => {
      const changes = Object.fromEntries([...inputs].filter(([field, input]) => input.value !== (base[field] ?? '')).map(([field, input]) => [field, input.value]));
      if (Object.keys(changes).length > 0) {
        try {
          await sendJSON('PATCH', route(ticket), { changes, expected_version: base.version_id });
        } catch (failure) {
          if (!failure.present) throw failure;
          showConflict(failure.present);
          return;
        }
      }
      dialog.close();
      await refreshOpenModal();
    });

    function showConflict({ fields, ticket: now }) {
      form.querySelectorAll('.edit-ticket-present').forEach((box) => { box.remove(); });
      for (const [field, input] of inputs) {
        // Untouched ones follow, so that saving does not bring back an old text
        if (!fields.includes(field) && input.value === (base[field] ?? '')) input.value = now[field] ?? '';
      }
      for (const field of fields) {
        const input = inputs.get(field);
        const box = el('div', undefined, 'local-warning edit-ticket-present');
        box.id = `edit-ticket-present-${field}`;
        const text = field === 'priority' ? priorityMeta(now[field]).label : now[field];
        box.append(el('strong', t('Changed by someone else. It says now:')), el('div', text || t('(empty)'), 'edit-ticket-text'),
          button('Use this text', '', () => { input.value = now[field] ?? ''; box.remove(); input.focus(); }));
        input.setAttribute('aria-describedby', box.id);
        input.closest('label').after(box);
      }
      Object.assign(base, now);
      error.textContent = t('Not saved: someone else was faster. Your text is still here. Saving again replaces the text shown.');
      error.hidden = false;
      form.querySelector('.edit-ticket-present')?.scrollIntoView({ block: 'center' });
    }

    error.before(...FIELDS.map(([field, name]) => {
      const label = el('label', t(name));
      const input = inputFor(field, ticket[field]);
      inputs.set(field, input);
      label.append(input);
      return label;
    }));
    dialog.showModal();
  }

  function remove(ticket) {
    let version = ticket.version_id;
    const { dialog, error } = open('Delete ticket', '', 'Delete', 'btn-danger', async () => {
      let result;
      try {
        result = await sendJSON('DELETE', route(ticket), { expected_version: version });
      } catch (failure) {
        if (!failure.present) throw failure;
        const { ticket: now, changes } = failure.present;
        dialog.querySelector('.edit-ticket-present')?.remove();
        const box = el('div', undefined, 'local-warning edit-ticket-present');
        const list = el('ul');
        for (const { field, value, agentId } of changes ?? []) {
          const item = el('li');
          const text = field === 'column' ? columnTitle(value) : field === 'priority' ? priorityMeta(value).label : field === 'assigneeId' ? agents[value]?.name ?? value : field === 'deletion' ? t(DELETIONS[value]) : value;
          item.append(el('strong', `${t(LABELS[field] ?? field)}${agentId ? ` (${agents[agentId]?.name ?? agentId})` : ''}: `), el('span', text || t('(empty)'), 'edit-ticket-text'));
          list.append(item);
        }
        // After a restored backup nobody can say what has changed since
        if (changes) box.append(el('strong', t('Changed since you opened the ticket:')), list);
        else box.append(el('strong', t('The state you have opened no longer exists, probably because a backup was restored. Close this and read the ticket again.')));
        error.before(box);
        name.textContent = now.title;
        if (changes) {
          version = now.version_id;
          error.textContent = t('Not deleted. Check what has changed. Deleting again removes the ticket as it is now.');
        } else readFirst('Not deleted.');
        error.hidden = false;
        return;
      }
      if (!result.deleted) {
        readFirst('Not deleted. This deletion had already arrived earlier, and the ticket was restored since. Close this and read the ticket again.');
        error.hidden = false;
        return;
      }
      dialog.close();
      closeModal();
      await loadBoard(ticket.projectId);
    });
    /** Nobody has seen what would be deleted now. The ticket behind this shows it, once it is loaded again. */
    function readFirst(reason) {
      error.textContent = t(reason);
      const submit = dialog.querySelector('[type=submit]');
      submit.hidden = true;
      dialog.querySelector('form').addEventListener('submit', (event) => { event.preventDefault(); event.stopImmediatePropagation(); }, true);
      dialog.addEventListener('close', () => { void refreshOpenModal(); });
    }
    const name = el('p', ticket.title, 'purge-name');
    error.before(name, el('p', t('The ticket moves to the trash with its comments, drafts and process diagrams. You can restore it there.')));
    dialog.showModal();
    // Not the button that deletes
    dialog.querySelector('.dialog-actions button').focus();
  }

  const actions = el('div', undefined, 'edit-ticket-actions');
  const buttons = [['Edit', '', edit], ['Delete', 'btn-danger', remove]].map(([key, className, work]) => {
    const element = button(key, className, () => { if (currentModalTicket) work(currentModalTicket); });
    element.dataset.i18n = key;
    element.id = `local-${key.toLowerCase()}`;
    return element;
  });
  actions.append(...buttons);
  document.querySelector('.modal-side-panel').append(actions);
})();
