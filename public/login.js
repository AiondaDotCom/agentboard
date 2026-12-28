const form = document.getElementById('login-form');
const btn = document.getElementById('btn-login');
const errorEl = document.getElementById('error');
const passwordEl = document.getElementById('password');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorEl.textContent = '';
  btn.disabled = true;
  btn.textContent = i18n.t('Signing in...');

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: passwordEl.value.trim() }),
    });

    if (res.ok) {
      // Only follow same-origin paths (no "//host" open redirects)
      const next = new URLSearchParams(window.location.search).get('next');
      window.location.href = next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
    } else {
      const data = await res.json();
      errorEl.textContent = i18n.t(data.error || 'Invalid key');
    }
  } catch {
    errorEl.textContent = i18n.t('Connection failed');
  } finally {
    btn.disabled = false;
    btn.textContent = i18n.t('Sign in');
  }
});
