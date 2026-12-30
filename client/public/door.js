// Sets up and opens the keys of the owner. The browser only asks for the passkey;
// everything else happens in the local client. Nothing entered here is stored.
(() => {
  const $ = (id) => document.getElementById(id);
  const { t } = window.i18n;
  let state = null;
  let created = [];
  let usedPasskey = null;
  /** Two owner keys that were made after the same backup become one. */
  const isJoin = location.pathname === '/join-keys';
  /** New owner keys instead of new factors for the same ones. */
  const isChange = isJoin || location.pathname === '/new-keys';

  // ---- Texts that are set later ----

  const composed = new Map();
  /** So that it follows the language as well. */
  function write(element, compose) {
    composed.set(element, compose);
    element.textContent = compose();
  }
  window.addEventListener('app-languagechange', () => { for (const [element, compose] of composed) element.textContent = compose(); });

  /** Messages of the local client that contain a value. */
  const WITH_VALUES = [
    'Word {number} of the recovery phrase is misspelled',
    'No encrypted connection to the server (status {status}). Something in between may be blocking it, or the server is busy',
    'no reason, status {status}',
    'The server has forgotten the other owner keys. If the keys of this computer go on now, these projects stay unreadable until both are joined. Confirm that first: {projects}',
  ].map((key) => ({ key, pattern: new RegExp(`^${key.replace(/[.()]/g, '\\$&').replace(/\{(\w+)\}/, '(?<$1>.+)')}$`, 's') }));

  function translate(message) {
    for (const { key, pattern } of WITH_VALUES) {
      const found = pattern.exec(message);
      if (found) return t(key, found.groups);
    }
    return t(message);
  }

  // ---- Helpers ----

  const toBase64 = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));
  const toBytes = (text) => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));
  const random = (length) => crypto.getRandomValues(new Uint8Array(length));

  async function send(method, route, body, base = '/api/local/door') {
    const response = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
      .catch(() => { throw new Error('Agentboard does not answer on this computer. Start "agentboard-client ui" again in the terminal'); });
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error);
    return answer;
  }

  const show = (id) => { for (const section of document.querySelectorAll('section')) section.hidden = section.id !== id; };

  async function run(button, work) {
    write($('error'), () => '');
    if (button) button.disabled = true;
    try {
      await work();
    } catch (error) {
      // The person closed the window of the browser, or it took too long
      write($('error'), () => translate(error.name === 'NotAllowedError' ? 'The passkey was not confirmed' : error.message));
    } finally {
      if (button) button.disabled = false;
    }
  }
  const onClick = (id, work) => $(id).addEventListener('click', (event) => { void run(event.currentTarget, work); });

  // ---- Passkeys ----

  /** The passkey computes a secret value that only it can compute. */
  async function askPasskey(passkeys) {
    const credential = await navigator.credentials.get({ publicKey: {
      challenge: random(32), rpId: location.hostname, userVerification: 'required',
      allowCredentials: passkeys.map(({ credentialId }) => ({ type: 'public-key', id: toBytes(credentialId) })),
      extensions: { prf: { evalByCredential: Object.fromEntries(passkeys.map(({ credentialId, prfInput }) => [
        credentialId.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', ''), { first: toBytes(prfInput) },
      ])) } },
    } });
    const secret = credential.getClientExtensionResults().prf?.results?.first;
    if (!secret) throw new Error('This passkey cannot protect keys. Use another one, or another browser');
    const credentialId = toBase64(credential.rawId);
    return { ...passkeys.find((passkey) => passkey.credentialId === credentialId), prf: toBase64(secret) };
  }

  async function createPasskey() {
    const { prfInput } = state.offer;
    const credential = await navigator.credentials.create({ publicKey: {
      challenge: random(32), rp: { id: location.hostname, name: 'Agentboard' },
      user: { id: random(16), name: `Agentboard ${new URL(state.server).host}`, displayName: 'Agentboard' },
      pubKeyCredParams: [-7, -8, -257].map((alg) => ({ type: 'public-key', alg })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      extensions: { prf: { eval: { first: toBytes(prfInput) } } },
    } });
    const { enabled, results } = credential.getClientExtensionResults().prf ?? {};
    if (!enabled) throw new Error('This passkey cannot protect keys. Use another one, or another browser');
    const passkey = { credentialId: toBase64(credential.rawId), name: `Passkey ${new Date().toISOString().slice(0, 10)}`, prfInput };
    // Many only answer when they are used, not when they are created
    addPasskey(results?.first ? { ...passkey, prf: toBase64(results.first) } : await askPasskey([passkey]));
  }

  function addPasskey(passkey) {
    created = [...created.filter(({ credentialId }) => credentialId !== passkey.credentialId), passkey];
    $('new-passkeys').replaceChildren(...created.map(({ name }) => Object.assign(document.createElement('li'), { textContent: `✓ ${name}` })));
  }

  // ---- Setup, or new factors for the same keys ----

  /** Once, the ticket turns into what the server gets to see. */
  function encryptView() {
    const target = $('view-cipher');
    const cipher = target.textContent;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const readable = t('Fix the login on phones').padEnd(cipher.length);
    const started = performance.now() + 500;
    const step = (now) => {
      const count = Math.max(0, Math.min(cipher.length, Math.floor((now - started) / 45)));
      target.textContent = cipher.slice(0, count) + readable.slice(count);
      if (count < cipher.length) requestAnimationFrame(step);
      else target.textContent = cipher;
    };
    requestAnimationFrame(step);
  }

  function showSetup() {
    const { phrase, sheet } = state.offer;
    $('words').replaceChildren(...phrase.split(' ').map((word) => Object.assign(document.createElement('li'), { textContent: word })));
    $('sheet-server').textContent = sheet.server;
    $('sheet-server-fingerprint').textContent = sheet.serverFingerprint;
    $('sheet-owner-fingerprint').textContent = sheet.ownerFingerprint;
    $('sheet-date').textContent = sheet.date;
    const isFirst = state.mode === 'setup';
    $('intro').hidden = $('connect').hidden = !isFirst;
    document.querySelector('.door').classList.toggle('is-first', isFirst);
    if (isFirst) encryptView();
    if (isFirst) {
      $('connect-claude').textContent = `claude mcp add -s user agentboard-encrypted -- ${state.start} mcp --as claude-code`;
      $('connect-codex').textContent = `codex mcp add agentboard-encrypted -- ${state.start} mcp --as codex`;
      const [command, ...args] = `${state.start} mcp --as claude-code`.split(' ');
      $('connect-json').textContent = JSON.stringify({ mcpServers: { 'agentboard-encrypted': { command, args } } }, null, 2);
    }
    const firstKey = isChange ? undefined : state.firstAdminKey;
    $('first-key-field').hidden = firstKey === undefined;
    $('first-key-saved').required = firstKey !== undefined;
    $('first-key').textContent = firstKey ?? '';
    $('known-passkeys').replaceChildren(...(isChange ? [] : state.passkeys).map((passkey) => {
      const button = Object.assign(document.createElement('button'), { type: 'button', className: 'plain' });
      write(button, () => t('Keep "{name}"', { name: passkey.name }));
      button.addEventListener('click', () => { void run(button, async () => { addPasskey(await askPasskey([passkey])); }); });
      return button;
    }));
    show('setup');
  }

  const showWords = (isShown) => { $('phrase-shown').hidden = !isShown; $('phrase-check').hidden = isShown; };
  onClick('suggest', () => {
    $('suggestion').textContent = state.offer.password;
    $('suggestion').hidden = false;
    $('new-password').value = $('repeat-password').value = state.offer.password;
  });
  onClick('create-passkey', createPasskey);
  for (const [button, source] of [['copy-first-key', 'first-key'], ['copy-claude', 'connect-claude'], ['copy-codex', 'connect-codex'], ['copy-json', 'connect-json']]) {
    onClick(button, async () => {
      await navigator.clipboard.writeText($(source).textContent);
      write($(button), () => `✓ ${t('Copied to the clipboard')}`);
      $(button).classList.add('copied');
      setTimeout(() => { write($(button), () => t('Copy')); $(button).classList.remove('copied'); }, 2000);
    });
  }
  onClick('print', () => { window.print(); });
  onClick('saved', () => { showWords(false); $('new-phrase').focus(); });
  onClick('show-again', () => { showWords(true); });
  $('setup-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void run(event.submitter, async () => {
      if ($('new-password').value !== $('repeat-password').value) throw new Error('The passwords are different');
      if ($('new-phrase').value.trim() === '') throw new Error('Enter the 24 words from your sheet first');
      if (created.length === 0 && !confirm(t('Without a passkey you need password and recovery phrase every time. Continue?'))) return;
      const factors = { password: $('new-password').value, phrase: $('new-phrase').value, passkeys: created };
      if (isChange) await send('POST', isJoin ? '/join' : '/change', { ...factors, admin_key: $('admin-key').value }, '/api/local/owner');
      else await send('POST', '/protect', factors);
      event.target.reset();
      $('words').replaceChildren();
      $('first-key').textContent = '';
      show('done');
      // The button was at the end of a long form
      window.scrollTo(0, 0);
    });
  });
  $('change-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void run(event.submitter, async () => {
      const code = $('code').value;
      if (isJoin) {
        const [password, phrase] = [$('other-password').value, $('other-phrase').value.trim()];
        const keep = event.target.elements.keep.value;
        state.offer = await send('POST', '/join/offer', { code, factors: { password, phrase }, keep }, '/api/local/owner');
        event.target.reset();
        showSetup();
        return;
      }
      state.offer = isChange ? await send('POST', '/offer', { code }, '/api/local/owner') : await send('POST', '/change', { code });
      showSetup();
    });
  });
  onClick('download', async () => {
    const file = new Blob([JSON.stringify(await send('GET', '/file'))], { type: 'application/json' });
    const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: 'agentboard-recovery.json' });
    link.click();
    URL.revokeObjectURL(link.href);
  });
  onClick('continue', () => { location.href = isJoin ? '/restore.html' : isChange ? '/owner-keys.html' : '/'; });

  // ---- Unlock ----

  function showLocked() {
    const isEasy = state.hasShare && state.passkeys.length > 0;
    $('passkey-only').hidden = !isEasy;
    $('other-ways').open = !isEasy;
    write($('needed'), () => t(state.hasShare ? 'Passkey or recovery phrase, or password together with one of them.' : 'Two of these three are needed: password, passkey, recovery phrase.'));
    show('locked');
  }

  async function unlock(factors) {
    const { compare, without } = await send('POST', '/unlock', factors);
    if (!compare) { location.reload(); return; }
    $('without').hidden = without === undefined;
    $('without-projects').replaceChildren(...(without ?? []).map(({ id, name }) => {
      const item = document.createElement('li');
      write(item, () => `${t(name)} · ${id}`);
      return item;
    }));
    $('fingerprint').textContent = compare;
    show('compare');
  }

  async function chosenFile() {
    const [file] = $('file').files;
    if (!file) return undefined;
    try { return JSON.parse(await file.text()); } catch { throw new Error('This is not a recovery file'); }
  }

  const factorOf = ({ credentialId, prf }) => ({ credentialId, prf });
  onClick('passkey-only', async () => { await unlock({ passkey: factorOf(await askPasskey(state.passkeys)) }); });
  onClick('use-passkey', async () => {
    const passkeys = (await chosenFile())?.vault?.passkeys ?? state.passkeys;
    if (passkeys.length === 0) throw new Error('No passkey is set up. If you have a recovery file, choose it first');
    usedPasskey = factorOf(await askPasskey(passkeys));
    $('passkey-ready').hidden = false;
  });
  $('unlock-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void run(event.submitter, async () => {
      const [password, phrase, file] = [$('password').value, $('phrase').value.trim(), await chosenFile()];
      await unlock({ ...(password && { password }), ...(phrase && { phrase }), ...(usedPasskey && { passkey: usedPasskey }), ...(file && { file }) });
    });
  });
  onClick('same', async () => {
    const isAsked = !$('without').hidden;
    if (isAsked && !$('without-other').checked) throw new Error('Confirm first that you go on without these projects');
    await send('POST', '/confirm', isAsked ? { without_other: true } : undefined);
    location.reload();
  });
  onClick('different', async () => { await send('POST', '/lock'); location.reload(); });

  function showWarning() {
    $('warning').hidden = !state.warning;
    write($('warning'), () => (state.warning ? translate(state.warning) : ''));
  }

  // ---- Start ----

  void run(null, async () => {
    state = await send('GET', '');
    showWarning();
    if (state.mode === 'locked') { showLocked(); return; }
    if (state.mode === 'setup') { showSetup(); return; }
    if (isChange) {
      for (const id of ['change-note', 'admin-key-field']) $(id).hidden = false;
      $('admin-key').required = true;
      $('setup-title').dataset.i18n = 'New owner keys';
      $('setup-submit').dataset.i18n = 'Change the owner keys';
      $('continue').dataset.i18n = 'Continue with the projects';
      if (isJoin) {
        for (const id of ['join-fields', 'join-note']) $(id).hidden = false;
        // Not in the page: a hidden field that is required stops the form without a word
        for (const field of document.querySelectorAll('#join-fields input, #join-fields textarea')) field.required = true;
        $('change-title').dataset.i18n = $('setup-title').dataset.i18n = 'Join both owner keys';
        $('setup-submit').dataset.i18n = 'Join both keys';
        $('change-note').dataset.i18n = 'Choose a new password, a new passkey and the new words below. The factors and sheets of both earlier keys no longer work afterwards.';
        $('own-fingerprint').textContent = (await send('GET', '', undefined, '/api/local/owner')).fingerprint;
      }
      window.i18n.apply();
    }
    show('change');
    await send('POST', '/change', isJoin ? { join: true } : { keys: isChange });
  });
  window.i18n.apply();
})();
