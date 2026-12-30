// Loaded before everything else. The token comes in the address after "#", which
// browsers never send. The browser keeps it for this address, so that new tabs and
// bookmarks work without it. No cookie: those are shared with every other program
// that listens on 127.0.0.1.
(() => {
  const takeToken = () => {
    const given = /^#token=([\w-]+)$/.exec(location.hash)?.[1];
    if (!given) return false;
    localStorage.setItem('agentboard.token', given);
    history.replaceState(null, '', location.pathname);
    return true;
  };
  takeToken();
  // The address was opened in a tab that shows the board already
  window.addEventListener('hashchange', () => { if (takeToken()) location.reload(); });
  const token = localStorage.getItem('agentboard.token') ?? '';

  const send = window.fetch.bind(window);
  window.fetch = async (address, options = {}) => {
    const { origin, pathname } = new URL(address, location.href);
    if (origin !== location.origin) return send(address, options);
    const headers = new Headers(options.headers);
    headers.set('X-Agentboard-Token', token);
    const answer = await send(address, { ...options, headers });
    // Locked in the meantime, here or in another tab. Whoever asked gets no answer any more: the page is on its way out
    if (answer.status === 423 && !pathname.startsWith('/api/local/door')) {
      location.href = '/';
      return new Promise(() => undefined);
    }
    return answer;
  };

  // Browsers cannot add headers to a WebSocket, only names of protocols
  window.WebSocket = class extends WebSocket {
    constructor(address, protocols = []) {
      const isOwn = new URL(address, location.href).host === location.host;
      super(address, isOwn ? [protocols, `token.${token}`].flat() : protocols);
    }
  };
})();
