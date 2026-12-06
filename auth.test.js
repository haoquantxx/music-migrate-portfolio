/*
 * Authentication, Security & Multi-User Isolation Test Suite (Node.js Test Runner)
 *
 * Responsibility: Verifies Row-Level Security (RLS) SQL policies, signup/signin/logout/password-reset endpoints,
 * CSRF double-submit enforcement, HttpOnly/Secure/SameSite cookie flags, rate limiting, and per-user data scoping.
 *
 * Role in app: Runs offline using Node's built-in `node:test` runner (`node --test auth.test.js`) with mocked HTTP/fetch
 * boundaries so CI/students can test auth security without real Supabase credentials.
 *
 * Main flow:
 *   1. Inspect `supabase/schema.sql` and migration SQL to assert every user table enforces `auth.uid() = user_id` and never stores tokens.
 *   2. Bind the real `server` to an ephemeral loopback port (`:0`), intercept Supabase GoTrue `fetch()` calls, and exercise the full auth lifecycle.
 *   3. Stand up a mock PostgREST `http.Server` to verify `createSupabaseStore` filters transfers/preferences by `user_id` and selects user vs service keys properly.
 *
 * Prerequisite concepts: Mock HTTP servers (`port 0` ephemeral binding), cookie jar simulation, CSRF double-submit validation,
 * Supabase RLS (Row-Level Security) policies, and GoTrue (`/auth/v1/*`) mock responses.
 */

// ─────────────────────────────────────────────
// Imports & cookie jar helpers
// ─────────────────────────────────────────────

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { setFetchForTests, GENERIC_SIGNIN, GENERIC_SIGNUP, GENERIC_FORGOT } = require('./auth');
const { server, createSupabaseStore } = require('./server');

// Deterministic test UUIDs (Universally Unique Identifiers) representing two isolated users.
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

/**
 * Parses HTTP `Set-Cookie` headers from a `fetch()` response into a plain key-value cookie jar object.
 *
 * @param {Record<string, string>} jar - Mutable map of cookie names to cookie values.
 * @param {Response} response - Fetch API response object.
 * @returns {Array<string>} Raw `Set-Cookie` header strings for attribute assertions (`HttpOnly`, `Secure`, `SameSite`).
 * Gotchas: Deletes keys whose incoming value is empty (matching browser cookie eviction).
 */
function storeCookies(jar, response) {
  const rows = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  for (const row of rows) {
    const pair = row.split(';')[0];
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (!value) delete jar[name];
    else jar[name] = value;
  }
  return rows;
}

/**
 * Serializes `jar` into an HTTP `Cookie` request header string.
 *
 * @param {Record<string, string>} jar - Cookie name -> value map.
 * @returns {string} Header string formatted as `"name1=val1; name2=val2"`.
 */
function cookieHeader(jar) {
  return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ');
}

// ─────────────────────────────────────────────
// SQL RLS schema & end-to-end auth route tests
// ─────────────────────────────────────────────

test('schema scopes user data with auth.uid() and leaves the match cache global', () => {
  const schema = fs.readFileSync(`${__dirname}/supabase/schema.sql`, 'utf8');
  const migration = fs.readFileSync(`${__dirname}/supabase/migrations/20261130120000_user_accounts.sql`, 'utf8');
  for (const table of ['transfer_history', 'migration_checkpoints', 'user_playlists', 'sort_results', 'user_preferences', 'user_service_links']) {
    assert.match(schema, new RegExp(`create policy ${table}_select_own`));
    assert.match(schema, new RegExp(`${table}[\\s\\S]*auth\\.uid\\(\\)\\) = user_id`));
  }
  assert.match(schema, /revoke all on table public\.track_match_cache from anon, authenticated/);
  assert.doesNotMatch(schema, /track_match_cache_select/);
  assert.doesNotMatch(schema, /access_token|refresh_token/);
  assert.match(migration, /add column if not exists user_id/);
  assert.match(migration, /user_playlists/);
});

test('signup, signin, anonymous rejection, and cookie session', async () => {
  const previous = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  };
  // Point SUPABASE_URL at closed discard port `9` and stub `fetch` so zero real network traffic leaves localhost.
  process.env.SUPABASE_URL = 'http://127.0.0.1:9';
  process.env.SUPABASE_ANON_KEY = 'sb_publishable_test';
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  const calls = [];
  // Pattern: Dependency injection stub (`setFetchForTests`) emulating Supabase GoTrue HTTP responses in memory.
  setFetchForTests(async (url, options = {}) => {
    const href = String(url);
    const body = options.body ? JSON.parse(options.body) : {};
    calls.push({ href, method: options.method || 'GET', body, authorization: options.headers?.Authorization || '' });
    /**
     * Builds a minimal mock `Response` object shaped like `fetch()`.
     *
     * @param {number} status - HTTP status code.
     * @param {object} data - JSON body to serialize.
     * @returns {{ok: boolean, status: number, text: () => Promise<string>}} Mock fetch response.
     */
    const json = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });
    if (href.includes('/auth/v1/signup')) {
      if (body.email === 'exists@example.com') return json(422, { error_code: 'user_already_exists', msg: 'User already registered' });
      return json(200, { id: USER_A, email: body.email, confirmation_sent_at: '2026-11-30T00:00:00Z' });
    }
    if (href.includes('grant_type=password')) {
      if (body.password === 'correct-password') {
        return json(200, {
          access_token: 'aaa.bbb.ccc',
          refresh_token: 'refresh-1',
          expires_in: 3600,
          token_type: 'bearer',
          user: { id: USER_B, email: body.email },
        });
      }
      if (body.email === 'unconfirmed@example.com') return json(400, { error: 'email_not_confirmed', error_description: 'Email not confirmed' });
      return json(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
    }
    if (href.endsWith('/auth/v1/user') && (options.method || 'GET') === 'GET') {
      if (options.headers?.Authorization === 'Bearer aaa.bbb.ccc') return json(200, { id: USER_B, email: 'listener@example.com' });
      return json(401, { message: 'invalid' });
    }
    if (href.includes('/auth/v1/logout')) return json(204, {});
    if (href.includes('/auth/v1/recover')) return json(200, {});
    return json(500, { message: 'unexpected' });
  });

  // Ephemeral port (`0` asks the OS for any free loopback port so parallel test runs do not collide on `:8787`).
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = {};
  try {
    const anonymousHistory = await fetch(`${base}/api/history`);
    assert.equal(anonymousHistory.status, 401);
    assert.equal((await anonymousHistory.json()).code, 'AUTH_REQUIRED');

    const session = await fetch(`${base}/api/auth/session`);
    assert.equal(session.status, 200);
    storeCookies(jar, session);
    const sessionJson = await session.json();
    assert.equal(sessionJson.user, null);
    assert.equal(sessionJson.csrfToken, jar.mm_csrf);
    const csrfHeaders = { 'Content-Type': 'application/json', 'X-CSRF-Token': jar.mm_csrf, Cookie: cookieHeader(jar) };

    const short = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ email: 'listener@example.com', password: 'short' }),
    });
    assert.equal(short.status, 400);
    assert.match((await short.json()).error, /8 characters/);
    assert.equal(calls.filter((call) => call.href.includes('/signup')).length, 0);

    const noCsrf = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar) },
      body: JSON.stringify({ email: 'listener@example.com', password: 'correct-password' }),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal((await noCsrf.json()).code, 'CSRF');

    const created = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ email: 'listener@example.com', password: 'correct-password' }),
    });
    assert.equal(created.status, 200);
    const createdJson = await created.json();
    assert.equal(createdJson.confirmationRequired, true);
    assert.equal(createdJson.message, GENERIC_SIGNUP);
    assert.equal(createdJson.access_token, undefined);

    // Anti-enumeration check: existing email signup must return the exact same message as new signup.
    const exists = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ email: 'exists@example.com', password: 'correct-password' }),
    });
    assert.equal(exists.status, 200);
    assert.equal((await exists.json()).message, createdJson.message);

    // Wrong password vs unconfirmed email must share one generic 401 message so attackers cannot probe account states.
    const wrong = await fetch(`${base}/api/auth/signin`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ email: 'missing@example.com', password: 'wrong-password' }),
    });
    const unconfirmed = await fetch(`${base}/api/auth/signin`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ email: 'unconfirmed@example.com', password: 'wrong-password' }),
    });
    assert.equal(wrong.status, 401);
    assert.equal(unconfirmed.status, 401);
    assert.equal((await wrong.json()).error, GENERIC_SIGNIN);
    assert.equal((await unconfirmed.json()).error, GENERIC_SIGNIN);

    const signedIn = await fetch(`${base}/api/auth/signin`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ email: 'listener@example.com', password: 'correct-password' }),
    });
    assert.equal(signedIn.status, 200);
    const signedJson = await signedIn.json();
    const rows = storeCookies(jar, signedIn);
    assert.equal(signedJson.user.email, 'listener@example.com');
    // Tokens must NEVER leak in the JSON body; `mm_at`/`mm_rt` live only in `HttpOnly` cookies while `mm_csrf` stays JS-readable for double-submit headers.
    assert.equal(JSON.stringify(signedJson).includes('aaa.bbb.ccc'), false);
    assert.equal(JSON.stringify(signedJson).includes('refresh-1'), false);
    const access = rows.find((row) => row.startsWith('mm_at='));
    const refresh = rows.find((row) => row.startsWith('mm_rt='));
    const csrf = rows.find((row) => row.startsWith('mm_csrf='));
    assert.match(access, /HttpOnly/);
    assert.match(access, /Secure/);
    assert.match(access, /SameSite=Lax/);
    assert.match(refresh, /HttpOnly/);
    assert.match(refresh, /Secure/);
    assert.match(csrf, /Secure/);
    assert.doesNotMatch(csrf, /HttpOnly/);

    const authed = { Cookie: cookieHeader(jar) };
    const history = await fetch(`${base}/api/history`, { headers: authed });
    assert.equal(history.status, 200);
    assert.deepEqual(await history.json(), { history: [] });

    const transfer = await fetch(`${base}/api/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar) },
      body: JSON.stringify({ name: 'Mine', uris: ['spotify:track:4uLU6hMCjMI75M1A2tKUQC'], destination: 'spotify' }),
    });
    assert.equal(transfer.status, 403);
    assert.equal((await transfer.json()).code, 'CSRF');

    const forgot = await fetch(`${base}/api/auth/forgot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': jar.mm_csrf, Cookie: cookieHeader(jar) },
      body: JSON.stringify({ email: 'listener@example.com' }),
    });
    assert.equal(forgot.status, 200);
    assert.equal((await forgot.json()).message, GENERIC_FORGOT);

    const page = await fetch(`${base}/auth.html`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /mm-auth-root/);
    assert.match(html, /id="mm-account-menu"/);
    assert.match(html, /href="\/signin"/);
    assert.match(html, /href="\/signup"/);
    assert.match(html, /auth-ui\.js/);
    assert.match(html, /Accounts aren't set up on this server yet/);
    const ui = await fetch(`${base}/auth-ui.js`);
    assert.equal(ui.status, 200);
    const uiText = await ui.text();
    assert.match(uiText, /\/api\/auth\/signin/);
    assert.match(uiText, /Accounts aren't set up on this server yet/);
    const signinPage = await fetch(`${base}/signin`, { redirect: 'manual' });
    assert.equal(signinPage.status, 302);
    assert.equal(signinPage.headers.get('location'), '/auth.html?mode=signin');
    const signupPage = await fetch(`${base}/signup`, { redirect: 'manual' });
    assert.equal(signupPage.status, 302);
    assert.equal(signupPage.headers.get('location'), '/auth.html?mode=signup');
    const landing = await fetch(`${base}/`);
    assert.equal(landing.status, 200);
    const landingHtml = await landing.text();
    assert.match(landingHtml, /href="\/signin"/);
    assert.match(landingHtml, /href="\/signup"/);
    assert.match(landingHtml, /id="mm-account-menu"/);
    assert.match(landingHtml, /auth-ui\.js/);
    const appPage = await fetch(`${base}/app`);
    assert.equal(appPage.status, 200);
    const appHtml = await appPage.text();
    assert.match(appHtml, /id="mm-account-menu"/);
    assert.match(appHtml, /auth-ui\.js/);
    const authCssRes = await fetch(`${base}/auth.css`);
    assert.equal(authCssRes.status, 200);
    const authCss = await authCssRes.text();
    assert.doesNotMatch(authCss, /(?:^|\n)\s*:root\b/);
    assert.doesNotMatch(authCss, /(?:^|\n)\s*main\s*\{/);
    assert.doesNotMatch(authCss, /(?:^|\n)\s*\.(?:site-header|brand|brand-mark|text-link|btn(?:-primary)?)\b/);
    assert.match(authCss, /body\.mm-auth-page\s+main\s*\{/);
    assert.equal((await fetch(`${base}/auth.js`)).status, 404);

    let blocked = null;
    for (let i = 0; i < 12; i += 1) {
      blocked = await fetch(`${base}/api/auth/signin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': jar.mm_csrf, Cookie: cookieHeader(jar) },
        body: JSON.stringify({ email: 'listener@example.com', password: 'wrong-password' }),
      });
      if (blocked.status === 429) break;
    }
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).code, 'RATE_LIMIT');
  } finally {
    setFetchForTests(null);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
  }
});

// ─────────────────────────────────────────────
// Per-user data isolation & mock PostgREST tests
// ─────────────────────────────────────────────

test('user isolation filters transfer history and preferences by user_id', async () => {
  const tables = { transfer_history: [], preferences: new Map() };
  const seenAuth = [];
  // Lightweight in-memory PostgREST (REST wrapper over Postgres tables) fake capturing auth headers and filtering by `user_id=eq.<id>`.
  const mockDb = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const raw = await new Promise((resolve) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => resolve(body));
    });
    const body = raw ? JSON.parse(raw) : null;
    seenAuth.push({ apikey: req.headers.apikey, authorization: req.headers.authorization || '' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/rest/v1/transfer_history') {
      if (req.method === 'POST') {
        tables.transfer_history.push(body);
        return res.end('[]');
      }
      // `.slice(3)` strips PostgREST's `"eq."` filter prefix (`"eq.<uuid>"` -> `"<uuid>"`).
      const userFilter = url.searchParams.get('user_id')?.slice(3);
      const rows = tables.transfer_history.filter((row) => !userFilter || row.user_id === userFilter);
      return res.end(JSON.stringify(rows));
    }
    if (url.pathname === '/rest/v1/user_preferences') {
      if (req.method === 'POST') {
        tables.preferences.set(body.user_id, body.preferences);
        return res.end('[]');
      }
      const userFilter = url.searchParams.get('user_id')?.slice(3);
      const text = tables.preferences.get(userFilter);
      return res.end(JSON.stringify(text === undefined ? [] : [{ preferences: text }]));
    }
    return res.end('[]');
  });
  await new Promise((resolve) => mockDb.listen(0, '127.0.0.1', resolve));
  try {
    const store = createSupabaseStore({
      url: `http://127.0.0.1:${mockDb.address().port}`,
      serviceRoleKey: 'sb_secret_test',
      anonKey: 'sb_publishable_test',
    });
    /**
     * Builds a synthetic transfer transaction fixture for testing per-user storage isolation.
     *
     * @param {string} name - Playlist title suffix distinguishing Ada vs Bea rows.
     * @returns {object} Minimal valid transfer record.
     */
    const tx = (name) => ({
      txId: `tx_${name}`,
      destination: 'spotify',
      action: 'created',
      playlistId: `pl_${name}`,
      playlistName: name,
      addedUris: [],
      addedCount: 1,
      skippedExisting: 0,
    });
    // Row with user `accessToken` must use publishable `anonKey` + user JWT (`Bearer token-a`) so Postgres RLS runs as that user.
    assert.equal(await store.recordTransfer('shared-session', tx('Ada'), { id: USER_A, accessToken: 'token-a' }), true);
    // Background server write without user JWT falls back to the privileged service-role key (`sb_secret_test`).
    assert.equal(await store.recordTransfer('shared-session', tx('Bea'), { id: USER_B }), true);
    const ada = await store.listTransfers('shared-session', 20, { id: USER_A });
    const bea = await store.listTransfers('shared-session', 20, { id: USER_B });
    assert.deepEqual(ada.map((row) => row.playlistName), ['Ada']);
    assert.deepEqual(bea.map((row) => row.playlistName), ['Bea']);
    assert.equal(seenAuth[0].apikey, 'sb_publishable_test');
    assert.equal(seenAuth[0].authorization, 'Bearer token-a');
    assert.equal(seenAuth[1].apikey, 'sb_secret_test');
    assert.equal(await store.savePreferences({ id: USER_A }, 'Keep bossa nova separate.'), true);
    assert.equal(await store.getPreferences({ id: USER_A }), 'Keep bossa nova separate.');
    assert.equal(await store.getPreferences({ id: USER_B }), '');
  } finally {
    await new Promise((resolve) => mockDb.close(resolve));
  }
});

test('per-user DB preferences persist via /api/preferences and tailor /api/ai/suggest + /api/sort/audit per signed-in user', async () => {
  const prevEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  };
  const prefTable = new Map();
  let dbDown = false;
  const mockSupabase = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const raw = await new Promise((resolve) => {
      let s = '';
      req.on('data', (c) => { s += c; });
      req.on('end', () => resolve(s));
    });
    const body = raw ? JSON.parse(raw) : null;
    if (url.pathname.startsWith('/rest/v1/user_preferences')) {
      if (dbDown) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'DB failure' }));
      }
      if (req.method === 'POST') {
        prefTable.set(body.user_id, body.preferences);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('[]');
      }
      const uid = url.searchParams.get('user_id')?.slice(3);
      const val = prefTable.get(uid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(val === undefined ? [] : [{ preferences: val }]));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end('[]');
  });

  setFetchForTests(async (url, options = {}) => {
    const href = String(url);
    const body = options.body ? JSON.parse(options.body) : {};
    /**
     * Builds a mock GoTrue auth HTTP response for User A vs User B sign-ins.
     *
     * @param {number} status - HTTP status code.
     * @param {object} data - Response payload.
     * @returns {{ok: boolean, status: number, text: () => Promise<string>}} Fetch stub.
     */
    const json = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });
    if (href.includes('grant_type=password')) {
      const uid = body.email === 'userb@example.com' ? USER_B : USER_A;
      const tok = body.email === 'userb@example.com' ? 'tok-user-b' : 'tok-user-a';
      return json(200, { access_token: tok, refresh_token: `rf-${uid}`, expires_in: 3600, token_type: 'bearer', user: { id: uid, email: body.email } });
    }
    if (href.endsWith('/auth/v1/user')) {
      if (options.headers?.Authorization === 'Bearer tok.user.b') return json(200, { id: USER_B, email: 'userb@example.com' });
      return json(200, { id: USER_A, email: 'usera@example.com' });
    }
    return json(404, {});
  });

  await new Promise((resolve) => mockSupabase.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${mockSupabase.address().port}`;
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.SUPABASE_URL = mockUrl;
  process.env.SUPABASE_ANON_KEY = 'sb_publishable_test';
  process.env.SUPABASE_SECRET_KEY = 'sb_secret_test';
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    /**
     * Authenticates a test user via `/api/auth/exchange` (keeping `signin` rate limit independent), imports the shared sample European track list, saves DB preferences, and runs smart sort + audit.
     *
     * @param {string} jwtToken - 3-segment mock JWT identifying User A vs User B.
     * @param {string} prefText - Sorting preferences to store in Postgres via `PUT /api/preferences`.
     * @returns {Promise<{saved: string, plan: object, audit: object, jar: object}>} Session preferences, smart plan, and audit result.
     */
    const runUserFlow = async (jwtToken, prefText) => {
      const jar = {};
      const sResp = await fetch(`${base}/api/auth/session`);
      storeCookies(jar, sResp);
      const { csrfToken } = await sResp.json();
      const loginResp = await fetch(`${base}/api/auth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar), 'X-CSRF-Token': jar.mm_csrf || csrfToken },
        body: JSON.stringify({ accessToken: jwtToken, refreshToken: 'rf-test' }),
      });
      assert.equal(loginResp.status, 200);
      storeCookies(jar, loginResp);

      const csrfHdr = { 'Content-Type': 'application/json', Cookie: cookieHeader(jar), 'X-CSRF-Token': jar.mm_csrf };
      const putResp = await fetch(`${base}/api/preferences`, {
        method: 'PUT',
        headers: csrfHdr,
        body: JSON.stringify({ preferences: prefText }),
      });
      assert.equal(putResp.status, 200);

      const getResp = await fetch(`${base}/api/preferences`, { headers: { Cookie: cookieHeader(jar) } });
      assert.equal(getResp.status, 200);
      const saved = (await getResp.json()).preferences;

      const csv = [
        'Title,Artist,Country,Genre,Language',
        'La Vie En Rose,Edith Piaf,France,Chanson,French',
        "Le temps de l'amour,Francoise Hardy,France,Chanson,French",
        'Cheri Cheri Lady,Modern Talking,Germany,Eurodisco,English',
        'Cause You Are Young,C.C. Catch,Germany,Eurodisco,English',
      ].join('\n');
      const impResp = await fetch(`${base}/api/import/files`, {
        method: 'POST',
        headers: csrfHdr,
        body: JSON.stringify({ files: [{ name: 'euro.csv', content: csv }] }),
      });
      const pl = (await impResp.json()).playlists[0];

      const sugResp = await fetch(`${base}/api/ai/suggest`, {
        method: 'POST',
        headers: csrfHdr,
        body: JSON.stringify({ source: 'file', playlistId: pl.id, title: pl.title, mode: 'smart' }),
      });
      const plan = await sugResp.json();

      const audResp = await fetch(`${base}/api/sort/audit`, {
        method: 'POST',
        headers: csrfHdr,
        body: JSON.stringify({ source: 'file', playlistId: pl.id, title: pl.title }),
      });
      const audit = await audResp.json();
      return { saved, plan, audit, jar };
    };

    const userA = await runUserFlow('tok.user.a', 'Do not group old European songs together; keep genres distinct.');
    const userB = await runUserFlow('tok.user.b', 'Group all old European songs together into their own playlist.');

    assert.equal(prefTable.get(USER_A), userA.saved);
    assert.equal(prefTable.get(USER_B), userB.saved);
    assert.equal(userA.plan.playlists.some((p) => p.name === 'Old European Classics'), false);
    assert.ok(userB.plan.playlists.some((p) => p.name === 'Old European Classics'));
    assert.equal(userB.audit.summary.vibeClashesCount, 0);

    // Verify failing Postgres write returns HTTP 502 instead of silently reporting `{ ok: true }`.
    dbDown = true;
    const failPut = await fetch(`${base}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(userA.jar), 'X-CSRF-Token': userA.jar.mm_csrf },
      body: JSON.stringify({ preferences: 'Will fail DB' }),
    });
    assert.equal(failPut.status, 502);
  } finally {
    setFetchForTests(null);
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockSupabase.close(resolve));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
