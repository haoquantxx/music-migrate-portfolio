/*
 * Account UI & Email Sign-In Controller (Browser)
 *
 * Responsibility: Powers the header account menu (`Sign in` / `Sign up` / `Sign out`) on `/`
 * and `/app`, and renders the full sign-up, sign-in, password reset, and confirmation flows
 * on `/auth.html`.
 *
 * Role in app: Runs strictly in the browser — it CANNOT read `.env`, open ports, or hold secrets.
 * All password checks and Supabase Auth token exchanges happen on the Node server (`auth.js`).
 *
 * Main flow:
 *   1. Check for `#mm-auth-root` or `#mm-account-menu` and dynamically inject `/auth.css` if needed.
 *   2. Call `boot()` to fetch `/api/auth/session` (receiving the active user and a CSRF token).
 *   3. Check URL hash fragments via `readHashSession()` in case Supabase emailed a magic/recovery link
 *      that landed with tokens after `#`, and trade them for HttpOnly cookies at `/api/auth/exchange`.
 *   4. Render the header account menu (`renderMenu()`) and the auth form (`renderAuth()`).
 *   5. Handle form submission (`onSubmit()`) and sign-out clicks (`signOut()`).
 *
 * Prerequisite concepts: Browser DOM manipulation, Fetch API, CSRF tokens, HttpOnly cookies, URL hash vs search params.
 */

// ─────────────────────────────────────────────
// Bootstrapping & shared state (IIFE pattern)
// ─────────────────────────────────────────────

// IIFE (Immediately Invoked Function Expression — isolates variables so nothing leaks onto global `window`)
(() => {
  const root = document.querySelector('#mm-auth-root');
  const menu = document.querySelector('#mm-account-menu');
  if (!root && !menu) return;

  // Lazy CSS injection: pages like `/` and `/app` do not include auth.css in HTML by default.
  // FIXME: Injecting /auth.css asynchronously at runtime can cause a brief unstyled flash on slower connections.
  if (!document.querySelector('link[data-mm-auth]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/auth.css';
    link.dataset.mmAuth = '1';
    document.head.appendChild(link);
  }

  // CSRF token (Cross-Site Request Forgery token — a secret random value echoed in a request header so forged cross-site POST forms fail)
  let csrfToken = '';
  let account = null;

  // ─────────────────────────────────────────────
  // Utility & HTTP request helpers
  // ─────────────────────────────────────────────

  /**
   * Reads the current auth screen mode (`signin`, `signup`, `forgot`, or `reset`) from the query string.
   *
   * @returns {string} Active view mode; defaults to `'signin'`.
   */
  const mode = () => new URLSearchParams(location.search).get('mode') || 'signin';

  /**
   * Escapes special HTML characters to prevent XSS (Cross-Site Scripting — malicious HTML/JS injected through strings like emails or server errors).
   *
   * @param {string} [value=''] - Untrusted text to display inside an HTML template literal.
   * @returns {string} HTML-safe escaped string.
   */
  function escapeHtml(value = '') {
    // Matches any of `& < > " '` anywhere in the text (e.g., `<a>` -> `&lt;a&gt;`)
    return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  /**
   * Wrapper around `fetch()` that attaches JSON headers and the CSRF header, and surfaces server errors uniformly.
   *
   * @param {string} url - Relative backend auth route (e.g., `'/api/auth/signin'`).
   * @param {object} [options={}] - Optional `fetch` settings (`method`, `body`, `headers`).
   * @returns {Promise<object>} Parsed JSON payload returned by the server.
   * Gotchas: Automatically rotates `csrfToken` whenever the server includes one; throws an Error augmented with `.status` and `.code` on non-2xx responses.
   */
  async function authFetch(url, options = {}) {
    const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) };
    const method = (options.method || 'GET').toUpperCase();
    // Safe read-only methods (GET, HEAD) do not modify state, so the CSRF header is only required on state-changing requests.
    if (csrfToken && method !== 'GET' && method !== 'HEAD') headers['X-CSRF-Token'] = csrfToken;
    const response = await fetch(url, { ...options, headers });
    const data = await response.json().catch(() => ({}));
    if (data.csrfToken) csrfToken = data.csrfToken;
    if (!response.ok) {
      const error = new Error(data.error || 'Request could not be completed.');
      error.status = response.status;
      error.code = data.code || '';
      throw error;
    }
    return data;
  }

  // ─────────────────────────────────────────────
  // UI rendering
  // ─────────────────────────────────────────────

  /**
   * Updates `#mm-account-menu` in the top header based on whether a user is signed in.
   *
   * @returns {void}
   * Gotchas: Inside `.header-nav` (on `/` and `/auth.html`), static Sign in / Sign up links already exist in HTML, so signed-out state hides duplicates instead of rendering a second pair.
   */
  function renderMenu() {
    if (!menu) return;
    const nav = menu.closest('.header-nav');
    const staticLinks = nav ? Array.from(nav.querySelectorAll('a[href="/signin"], a[href="/signup"]')) : [];
    if (account?.email) {
      staticLinks.forEach((link) => { link.hidden = true; });
      menu.innerHTML = `<div class="mm-account"><span class="mm-account-email">${escapeHtml(account.email)}</span><button class="mm-account-button is-quiet" type="button" id="mm-signout">Sign out</button></div>`;
      menu.querySelector('#mm-signout').addEventListener('click', signOut);
      return;
    }
    if (staticLinks.length) {
      staticLinks.forEach((link) => { link.hidden = false; });
      menu.innerHTML = '';
      return;
    }
    menu.innerHTML = `<div class="mm-account"><a class="mm-account-link is-quiet" href="/signin">Sign in</a><a class="mm-account-link" href="/signup">Sign up</a></div>`;
  }

  /**
   * Formats a status banner (`is-error` or `is-good`) for `#mm-auth-root`.
   *
   * @param {string} text - Banner message to show to the user.
   * @param {string} [kind] - Visual tone (`'error'` or `'good'`).
   * @returns {string} HTML string, or empty string if `text` is falsy.
   */
  function message(text, kind) {
    if (!text) return '';
    return `<p class="mm-auth-message${kind ? ` is-${kind}` : ''}" role="status">${escapeHtml(text)}</p>`;
  }

  /**
   * Renders the active auth card (`signin`, `signup`, `forgot`, `reset`, or signed-in profile) inside `#mm-auth-root`.
   *
   * @param {object} [state={}] - Optional status message (`{ text, kind }`) to display above the form.
   * @returns {void}
   */
  function renderAuth(state = {}) {
    if (!root) return;
    const current = mode();
    const errorCode = new URLSearchParams(location.search).get('error');
    const preset = errorCode === 'link' ? 'That link is invalid or expired. Request a new one.' : '';
    if (account?.email && current !== 'reset') {
      root.innerHTML = `${message(state.text, state.kind)}<h1>Your account</h1><p class="mm-auth-note">${escapeHtml(account.email)}</p><button class="mm-auth-submit" type="button" id="mm-signout-page">Sign out</button><div class="mm-auth-links"><a href="/app">Go to the workspace</a></div>`;
      root.querySelector('#mm-signout-page').addEventListener('click', signOut);
      return;
    }
    if (current === 'signup') {
      root.innerHTML = `${message(state.text || preset, state.kind || (preset ? 'error' : ''))}<h1>Create an account</h1><p class="mm-auth-note">You can import and sort without an account. Sign up to save playlists and migrate them.</p><form class="mm-auth-form" id="mm-auth-form"><label>Email<input name="email" type="email" autocomplete="email" required></label><label>Password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label><button class="mm-auth-submit" type="submit">Create account</button></form><div class="mm-auth-links"><a href="/signin">Already have an account? Sign in</a></div>`;
    } else if (current === 'forgot') {
      root.innerHTML = `${message(state.text || preset, state.kind || (preset ? 'error' : ''))}<h1>Reset password</h1><p class="mm-auth-note">We will email a reset link if an account exists for that address.</p><form class="mm-auth-form" id="mm-auth-form"><label>Email<input name="email" type="email" autocomplete="email" required></label><button class="mm-auth-submit" type="submit">Send reset link</button></form><div class="mm-auth-links"><a href="/signin">Back to sign in</a></div>`;
    } else if (current === 'reset') {
      root.innerHTML = `${message(state.text || preset, state.kind || (preset ? 'error' : ''))}<h1>Choose a new password</h1><p class="mm-auth-note">${account?.email ? `Updating the password for ${escapeHtml(account.email)}.` : 'Open the link from your email to continue.'}</p><form class="mm-auth-form" id="mm-auth-form"><label>New password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label><button class="mm-auth-submit" type="submit">Update password</button></form>`;
    } else {
      root.innerHTML = `${message(state.text || preset, state.kind || (preset ? 'error' : ''))}<h1>Sign in</h1><p class="mm-auth-note">Use the email and password for your migrate account. Music-service sign-in stays separate.</p><form class="mm-auth-form" id="mm-auth-form"><label>Email<input name="email" type="email" autocomplete="email" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button class="mm-auth-submit" type="submit">Sign in</button></form><div class="mm-auth-links"><a href="/signup">Create an account</a><a href="/auth.html?mode=forgot">Forgot password</a></div>`;
    }
    root.querySelector('#mm-auth-form')?.addEventListener('submit', onSubmit);
  }

  // ─────────────────────────────────────────────
  // Auth action handlers
  // ─────────────────────────────────────────────

  /**
   * Signs out of the server session, clears HttpOnly cookies on the backend, and reloads/redirects the page.
   *
   * @returns {Promise<void>}
   */
  async function signOut() {
    try {
      await authFetch('/api/auth/signout', { method: 'POST', body: '{}' });
    } catch (error) {
      renderAuth({ text: error.message, kind: 'error' });
      return;
    }
    account = null;
    renderMenu();
    if (root) location.href = '/signin';
    else location.reload();
  }

  /**
   * Submits signup, signin, forgot-password, or password-reset form payloads to the Node auth endpoints.
   *
   * @param {SubmitEvent} event - Browser form submit event.
   * @returns {Promise<void>}
   * Gotchas: Prevents Open Redirect attacks on `?next=` by requiring a leading `/` that is not `//` (which browsers treat as protocol-relative external URLs).
   */
  async function onSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('button');
    const body = Object.fromEntries(new FormData(form).entries());
    const current = mode();
    // Disable button immediately to avoid duplicate double-submit API calls.
    button.disabled = true;
    try {
      if (current === 'signup') {
        const data = await authFetch('/api/auth/signup', { method: 'POST', body: JSON.stringify(body) });
        if (data.user) {
          account = data.user;
          renderMenu();
          location.href = '/';
          return;
        }
        renderAuth({ text: data.message || 'Check your email for a confirmation link.', kind: 'good' });
      } else if (current === 'forgot') {
        const data = await authFetch('/api/auth/forgot', { method: 'POST', body: JSON.stringify(body) });
        renderAuth({ text: data.message, kind: 'good' });
      } else if (current === 'reset') {
        const data = await authFetch('/api/auth/reset', { method: 'POST', body: JSON.stringify(body) });
        renderAuth({ text: data.message || 'Password updated.', kind: 'good' });
      } else {
        const data = await authFetch('/api/auth/signin', { method: 'POST', body: JSON.stringify(body) });
        account = data.user;
        renderMenu();
        const next = new URLSearchParams(location.search).get('next') || '/';
        // Reject `next` values that do not start with a single `/` so attackers cannot bounce users to phishing sites.
        location.href = next.startsWith('/') && !next.startsWith('//') ? next : '/';
      }
    } catch (error) {
      renderAuth({ text: error.message, kind: 'error' });
    }
  }

  // ─────────────────────────────────────────────
  // Token-hash exchange & page initialization
  // ─────────────────────────────────────────────

  /**
   * Extracts temporary access/refresh tokens placed after `#` by Supabase email confirmation or recovery redirects.
   *
   * @returns {{accessToken: string, refreshToken: string, type: string}|null} Parsed tokens, or null if no access token is present in the URL hash.
   */
  function readHashSession() {
    // Strip leading `#` (e.g., `#access_token=abc&type=recovery` -> `access_token=abc&type=recovery`)
    const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
    const accessToken = hash.get('access_token');
    if (!accessToken) return null;
    return {
      accessToken,
      refreshToken: hash.get('refresh_token') || '',
      type: hash.get('type') || '',
    };
  }

  /**
   * Loads initial session state, converts URL hash tokens into HttpOnly cookies if present, and renders UI.
   *
   * @returns {Promise<void>}
   * Gotchas: Immediately scrubs `#access_token=...` from the browser address bar with `history.replaceState` before exchanging tokens so browser history/extensions cannot harvest them.
   */
  async function boot() {
    const session = await authFetch('/api/auth/session');
    account = session.user;
    csrfToken = session.csrfToken || csrfToken;
    const pending = readHashSession();
    if (pending) {
      // Remove sensitive tokens from the URL bar right away without triggering a page reload.
      history.replaceState(null, '', location.pathname + location.search);
      try {
        const exchanged = await authFetch('/api/auth/exchange', { method: 'POST', body: JSON.stringify(pending) });
        account = exchanged.user;
        if (exchanged.mode === 'reset' && !location.search.includes('mode=reset')) {
          location.href = '/auth.html?mode=reset';
          return;
        }
      } catch (error) {
        renderMenu();
        renderAuth({ text: error.message, kind: 'error' });
        return;
      }
    }
    if (session.configured === false && root) {
      renderMenu();
      root.innerHTML = `<h1>Accounts aren't set up on this server yet</h1><p class="mm-auth-note">Add SUPABASE_URL and SUPABASE_ANON_KEY on the server, then reload this page.</p>`;
      return;
    }
    renderMenu();
    renderAuth();
  }

  // FIXME: On pages without `#mm-auth-root` (`/` and `/app`), if `/api/auth/session` fails, the fallback `renderAuth` is a no-op and the user gets no visible error banner explaining why the menu shows signed-out links.
  boot().catch((error) => {
    renderMenu();
    renderAuth({ text: error.message, kind: 'error' });
  });
})();
