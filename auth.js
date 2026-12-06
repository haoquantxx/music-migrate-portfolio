/*
 * Email Account Authentication & Security Gatekeeper (Node.js)
 *
 * Responsibility: Powers Supabase Auth email sign-up, sign-in, sign-out, confirmation links,
 * password resets, HttpOnly cookie sessions (`mm_at`, `mm_rt`), CSRF protection (`mm_csrf`),
 * IP rate limiting, and per-user data isolation hooks.
 *
 * Role in app: Runs in Node.js and acts as pre-route middleware (`beforeRoute()`) invoked at the
 * top of every HTTP request in `server.js`, binding a verified user onto the request session.
 *
 * Main flow:
 *   1. Read HttpOnly access/refresh cookies and resolve or renew Supabase Auth sessions (`resolveUser()`).
 *   2. Bind per-user preferences, playlists, and saved service links (`bindUser()`) and wipe stale
 *      OAuth/RAM state cleanly whenever switching between signed-in users (`clearUserState()`).
 *   3. Handle `/auth/confirm` and `/api/auth/*` endpoints (`handleSignup`, `handleSignin`, etc.).
 *   4. Enforce CSRF verification on POST/PUT/DELETE and block unauthenticated callers on `PROTECTED` routes.
 *
 * Prerequisite concepts: HttpOnly / Secure / SameSite cookies, CSRF tokens, rate limiting (HTTP 429),
 * constant-time string comparison (timing attacks), Open Redirects, UUIDs, and Supabase Auth REST APIs.
 */

// ─────────────────────────────────────────────
// Imports, security constants & test hooks
// ─────────────────────────────────────────────

const crypto = require('node:crypto');
const { currentSession } = require('./request-context');

const MIN_PASSWORD_LENGTH = 8;
// 72-byte ceiling matches bcrypt's maximum significant password length in Supabase Auth.
const MAX_PASSWORD_LENGTH = 72;
const ACCESS_COOKIE = 'mm_at';
const REFRESH_COOKIE = 'mm_rt';
const CSRF_COOKIE = 'mm_csrf';
// Identical generic responses prevent email enumeration (stop attackers probing which emails have accounts).
const GENERIC_SIGNIN = 'Email or password is incorrect.';
const GENERIC_SIGNUP = 'Check your email for a confirmation link. If you already have an account, sign in.';
const GENERIC_FORGOT = 'If an account exists for that email, we sent password reset instructions.';
const AUTH_REQUIRED_MESSAGE = 'Sign up or sign in to save playlists and migrate them.';

const VERIFY_TYPES = new Set(['signup', 'email', 'recovery', 'invite', 'magiclink', 'email_change']);

const DEFAULT_LIMITS = {
  signup: { limit: 5, windowMs: 15 * 60 * 1000 },
  signin: { limit: 10, windowMs: 15 * 60 * 1000 },
  forgot: { limit: 5, windowMs: 15 * 60 * 1000 },
  verify: { limit: 10, windowMs: 15 * 60 * 1000 },
  reset: { limit: 10, windowMs: 15 * 60 * 1000 },
  refresh: { limit: 30, windowMs: 15 * 60 * 1000 },
  exchange: { limit: 10, windowMs: 15 * 60 * 1000 },
};

// Routes that require an authenticated `migrate` email account (guests still keep local CSV import & sort).
// FIXME: `'GET /api/apple/developer-token'` is listed here, though `server.js` now rejects GET with 405 before serving a token.
const PROTECTED = new Set([
  'GET /api/history',
  'POST /api/transfer',
  'POST /api/transfer/rollback',
  'GET /api/checkpoints',
  'POST /api/checkpoints/delete',
  'GET /api/youtube/playlists',
  'GET /api/spotify/playlists',
  'GET /auth/spotify/start',
  'GET /auth/google/start',
  'POST /auth/apple/connect',
  'POST /auth/logout',
  'GET /api/apple/developer-token',
  'POST /api/apple/developer-token',
]);

let fetchOverride = null;

/**
 * Dependency-injection hook allowing tests to stub Supabase Auth network requests without hitting real servers.
 *
 * @param {Function|null} fn - Mock `fetch` implementation, or null to restore `global.fetch`.
 * @returns {void}
 */
function setFetchForTests(fn) {
  fetchOverride = typeof fn === 'function' ? fn : null;
}

/**
 * Returns either the active test `fetch` mock or Node's built-in `global.fetch`.
 *
 * @returns {Function} Fetch function to call Supabase Auth endpoints.
 */
function getFetch() {
  return fetchOverride || global.fetch;
}

// ─────────────────────────────────────────────
// Crypto, cookie, IP & validation utilities
// ─────────────────────────────────────────────

/**
 * Generates a cryptographically strong random base64url string for CSRF tokens.
 *
 * @param {number} [size=32] - Number of random bytes to draw before encoding.
 * @returns {string} URL-safe random token (`base64url` — base64 without `+`, `/`, or `=`).
 */
function randomToken(size = 32) {
  return crypto.randomBytes(size).toString('base64url');
}

/**
 * Parses a raw HTTP `Cookie` request header into a key-value map.
 *
 * @param {string} [header=''] - Raw `req.headers.cookie` string.
 * @returns {object} Map of cookie names to raw cookie values.
 */
function parseCookies(header = '') {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const trimmed = part.trim();
    if (!trimmed) return;
    const eq = trimmed.indexOf('=');
    const name = eq === -1 ? trimmed : trimmed.slice(0, eq);
    const value = eq === -1 ? '' : trimmed.slice(eq + 1);
    if (name) out[name] = value;
  });
  return out;
}

/**
 * Constant-time string equality check (`timingSafeEqual`) preventing timing side-channel leaks on CSRF tokens.
 *
 * @param {string} left - Presented token from request header.
 * @param {string} right - Expected token from cookie.
 * @returns {boolean} True only if both strings match byte-for-byte.
 */
function timingSafeEqualString(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  if (a.length !== b.length) {
    // Still run timingSafeEqual against itself on length mismatch so branch duration stays uniform.
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Extracts caller IP address for rate-limiting, trusting `X-Forwarded-For` only when `TRUST_PROXY=1`.
 *
 * @param {import('node:http').IncomingMessage} req - Incoming HTTP request.
 * @returns {string} IPv4/IPv6 client address string or `'unknown'`.
 */
function clientIp(req) {
  const remote = req.socket?.remoteAddress || 'unknown';
  const trust = process.env.TRUST_PROXY === '1';
  // Ignore spoofable X-Forwarded-For headers when no reverse proxy is explicitly trusted.
  if (!trust) return remote;
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (forwarded && /^[0-9a-fA-F:.]+$/.test(forwarded)) return forwarded;
  return remote;
}

/**
 * Returns the configured canonical site origin without any trailing slash.
 *
 * @returns {string} Base application URL (defaults to `'http://127.0.0.1:8787'`).
 */
function appBase() {
  return String(process.env.APP_BASE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
}

/**
 * Formats a `Set-Cookie` header value with security flags (`HttpOnly`, `SameSite=Lax`, `Secure`, `Max-Age`).
 *
 * @param {string} name - Cookie name.
 * @param {string} value - Cookie value.
 * @param {{maxAge?: number, httpOnly?: boolean}} opts - Expiration seconds and `HttpOnly` (hides cookie from `document.cookie` to protect against XSS).
 * @returns {string} Formatted `Set-Cookie` header string.
 * Gotchas: FIXME: Hardcodes `Secure`, which works on `https://` and `http://127.0.0.1`, but browsers reject `Secure` cookies over plain HTTP on remote/LAN hostnames.
 */
function serializeCookie(name, value, { maxAge, httpOnly }) {
  const parts = [`${name}=${value}`, 'Path=/', 'SameSite=Lax', 'Secure'];
  if (httpOnly) parts.push('HttpOnly');
  if (typeof maxAge === 'number') parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

/**
 * Appends one or more `Set-Cookie` values onto `res` without overwriting cookies set earlier in the request (`migrate_sid`).
 *
 * @param {import('node:http').ServerResponse} res - Outgoing HTTP response.
 * @param {Array<string>} cookies - Serialized cookie header strings.
 * @returns {void}
 */
function appendCookies(res, cookies) {
  const prev = res.getHeader('Set-Cookie');
  const list = prev ? (Array.isArray(prev) ? prev.slice() : [String(prev)]) : [];
  list.push(...cookies.filter(Boolean));
  if (list.length) res.setHeader('Set-Cookie', list);
}

/**
 * Expires both `mm_at` and `mm_rt` HttpOnly auth cookies immediately (`Max-Age=0`).
 *
 * @param {import('node:http').ServerResponse} res - Outgoing HTTP response.
 * @returns {void}
 */
function clearAuthCookies(res) {
  appendCookies(res, [
    serializeCookie(ACCESS_COOKIE, '', { maxAge: 0, httpOnly: true }),
    serializeCookie(REFRESH_COOKIE, '', { maxAge: 0, httpOnly: true }),
  ]);
}

/**
 * Reads Supabase project URL and publishable anon key needed for browser-account auth calls.
 *
 * @returns {{url: string, anonKey: string, configured: boolean}} Auth configuration flags.
 */
function authConfig() {
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
  return { url, anonKey, configured: Boolean(url && anonKey) };
}

/**
 * Convenience helper reporting whether Supabase email auth is configured on this server.
 *
 * @returns {boolean} True when both `SUPABASE_URL` and `SUPABASE_ANON_KEY` are present.
 */
function accountsConfigured() {
  return authConfig().configured;
}

/**
 * Computes effective auth rate-limit buckets, allowing tests/ops overrides via env (`MIGRATE_AUTH_SIGNIN_LIMIT`).
 *
 * @param {object} [overrides={}] - Per-endpoint rate limit overrides.
 * @returns {object} Effective `{ signup, signin, forgot, verify, reset, refresh, exchange }` limits.
 */
function limitsFromEnv(overrides = {}) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const signinLimit = Number(process.env.MIGRATE_AUTH_SIGNIN_LIMIT);
  if (Number.isFinite(signinLimit) && signinLimit > 0) limits.signin = { ...limits.signin, limit: signinLimit };
  return limits;
}

/**
 * Pattern: In-memory fixed-window rate limiter factory keyed by `<action>:<clientIp>`.
 *
 * @returns {{consume: Function, buckets: Map}} Rate limiter instance.
 * Gotchas: FIXME: Limits live in process memory, so counters reset on server restarts and aren't shared across multiple server processes.
 */
function createRateLimiter() {
  const buckets = new Map();
  /**
   * Increments the request counter for `key` and reports whether `rule.limit` was exceeded.
   *
   * @param {string} key - Bucket identifier (`"signin:127.0.0.1"`).
   * @param {{limit: number, windowMs: number}} rule - Allowed hits and window duration.
   * @returns {{ok: boolean, retryAfter: number}} Decision and retry delay in whole seconds.
   */
  function consume(key, rule) {
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= rule.windowMs) {
      bucket = { start: now, count: 0, windowMs: rule.windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    // Prune expired buckets once map size crosses 5,000 keys to prevent unbounded RAM growth under abuse.
    if (buckets.size > 5000) {
      for (const [name, value] of buckets) {
        if (now - value.start >= value.windowMs) buckets.delete(name);
      }
    }
    if (bucket.count > rule.limit) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((bucket.start + rule.windowMs - now) / 1000)) };
    }
    return { ok: true, retryAfter: 0 };
  }
  return { consume, buckets };
}

/**
 * Checks whether a value matches RFC UUID hex formatting.
 *
 * @param {*} value - Candidate user ID string.
 * @returns {boolean} True when valid UUID.
 */
function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

/**
 * Strips sensitive IDs/tokens before returning user info to the browser.
 *
 * @param {object|null} user - Internal user session record.
 * @returns {{email: string}|null} Minimal public user descriptor.
 */
function publicUser(user) {
  if (!user?.email) return null;
  return { email: String(user.email) };
}

/**
 * Selects which AI preference rules apply: user DB preferences for signed-in users, empty string when auth is enabled for guests (never the owner's local file), or local fallback otherwise.
 *
 * @param {object|null} session - Active session object.
 * @returns {{preferences?: string}} Options object passed into `ai-provider.js`.
 */
function aiPreferenceOptions(session) {
  if (session?.user) return { preferences: session.user.preferences || '' };
  if (accountsConfigured()) return { preferences: '' };
  return {};
}

/**
 * Guards `?next=` post-login redirect URLs against Open Redirect phishing attacks (allows only local `/path` routes).
 *
 * @param {*} value - Raw `next` query value.
 * @returns {string} Safe local redirect path (`'/'` fallback if unsafe).
 */
function safeNext(value) {
  const raw = String(value || '');
  // Reject protocol-relative `//evil.com`, backslashes `/\evil.com`, or full `https://` URLs.
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || raw.includes('://')) return '/';
  return raw;
}

/**
 * Normalizes and validates an email address string.
 *
 * @param {*} value - Raw email input.
 * @returns {string} Lowercase email string, or empty string if invalid/too long (> 254 chars).
 */
function validEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!email || email.length > 254) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return '';
  return email;
}

/**
 * Enforces minimum and maximum password length boundaries.
 *
 * @param {*} password - Raw password input.
 * @returns {string} Error message if invalid, or empty string when acceptable.
 */
function passwordError(password) {
  const value = String(password || '');
  if (value.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (value.length > MAX_PASSWORD_LENGTH) return `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  return '';
}

/**
 * Streams and parses a size-bounded JSON request body (throws HTTP 413 if oversized, 400 if invalid JSON).
 *
 * @param {import('node:http').IncomingMessage} req - Incoming HTTP request.
 * @param {number} [maxBytes=20000] - Payload size ceiling.
 * @returns {Promise<object>} Parsed JSON body or `{}` when empty.
 * Gotchas: FIXME: Compares UTF-16 string `.length` against `maxBytes` instead of `Buffer.byteLength`, so multi-byte UTF-8 payloads can slightly exceed `maxBytes`.
 */
async function readJson(req, maxBytes = 20_000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > maxBytes) {
      const error = new Error('Request too large');
      error.status = 413;
      throw error;
    }
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const error = new Error('Request could not be read.');
    error.status = 400;
    throw error;
  }
}

// ─────────────────────────────────────────────
// Auth middleware factory & Supabase GoTrue helpers
// ─────────────────────────────────────────────

/**
 * Creates the server authentication controller bound to an optional persistence store (`supabase-store.js`).
 *
 * @param {object} [options={}] - `{ store, limits }` configuration.
 * @returns {object} Auth controller exposing `beforeRoute`, helpers, and constants.
 */
function createAuth(options = {}) {
  const store = options.store || null;
  const limiter = createRateLimiter();
  const limits = limitsFromEnv(options.limits || {});

  /**
   * Consumes one rate-limit token for the named auth endpoint keyed by caller IP.
   *
   * @param {import('node:http').IncomingMessage} req - Incoming HTTP request.
   * @param {string} name - Rate-limit bucket name (`'signin'`, `'signup'`, etc.).
   * @returns {{ok: boolean, retryAfter: number}} Rate limit check result.
   */
  function limit(req, name) {
    const rule = limits[name] || DEFAULT_LIMITS.signin;
    return limiter.consume(`${name}:${clientIp(req)}`, rule);
  }

  /**
   * Sends a server-side request to Supabase Auth (`/auth/v1/*`) with the project anon key and optional user access token.
   *
   * @param {string} pathname - GoTrue endpoint path (`'signup'`, `'user'`, `'token?grant_type=password'`, etc.).
   * @param {{method?: string, body?: object, accessToken?: string}} [opts={}] - HTTP options.
   * @returns {Promise<{ok: boolean, status: number, data: object}>} Normalized response wrapper.
   */
  async function authFetch(pathname, { method = 'POST', body, accessToken } = {}) {
    const { url, anonKey, configured } = authConfig();
    if (!configured) {
      const error = new Error('Accounts are not available right now.');
      error.status = 503;
      throw error;
    }
    const headers = { apikey: anonKey, 'Content-Type': 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    // Legacy Supabase JWT anon keys require `Authorization: Bearer`; newer `sb_publishable_...` keys only use `apikey`.
    else if (anonKey.split('.').length === 3) headers.Authorization = `Bearer ${anonKey}`;
    const response = await getFetch()(`${url}/auth/v1/${pathname.replace(/^\/+/, '')}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
    return { ok: response.ok, status: response.status, data };
  }

  /**
   * Extracts `{ id, email, accessToken }` from a Supabase Auth response if `id` is a valid UUID.
   *
   * @param {object} payload - Supabase Auth response JSON.
   * @param {string} accessToken - Active JWT access token.
   * @returns {{id: string, email: string, accessToken: string}|null} Validated user object or null.
   */
  function userFromPayload(payload, accessToken) {
    const user = payload?.user || payload;
    const id = user?.id;
    const email = user?.email || payload?.email || '';
    if (!isUuid(id)) return null;
    return { id, email: String(email || '').toLowerCase(), accessToken: accessToken || '' };
  }

  /**
   * Writes Supabase access (`mm_at`) and 30-day refresh (`mm_rt`) tokens into HttpOnly cookies on `res`.
   *
   * @param {import('node:http').ServerResponse} res - Outgoing HTTP response.
   * @param {object} session - Supabase `{ access_token, refresh_token, expires_in }` payload.
   * @returns {void}
   */
  function sessionCookies(res, session) {
    const access = session?.access_token;
    const refresh = session?.refresh_token;
    const expiresIn = Math.max(60, Math.min(60 * 60 * 24, Number(session?.expires_in) || 3600));
    const cookies = [];
    if (access) cookies.push(serializeCookie(ACCESS_COOKIE, access, { maxAge: expiresIn, httpOnly: true }));
    if (refresh) cookies.push(serializeCookie(REFRESH_COOKIE, refresh, { maxAge: 60 * 60 * 24 * 30, httpOnly: true }));
    appendCookies(res, cookies);
  }

  /**
   * Rotates the double-submit `mm_csrf` cookie (non-HttpOnly so JS can echo it in `X-CSRF-Token` headers).
   *
   * @param {import('node:http').ServerResponse} res - Outgoing HTTP response.
   * @returns {string} Newly issued CSRF token.
   */
  function rotateCsrf(res) {
    const token = randomToken(32);
    appendCookies(res, [serializeCookie(CSRF_COOKIE, token, { maxAge: 60 * 60 * 24 * 30, httpOnly: false })]);
    return token;
  }

  /**
   * Returns the existing valid `mm_csrf` cookie token or issues a fresh one if missing/short.
   *
   * @param {import('node:http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('node:http').ServerResponse} res - Outgoing HTTP response.
   * @returns {string} Active CSRF token.
   */
  function ensureCsrf(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[CSRF_COOKIE] && cookies[CSRF_COOKIE].length >= 20) return cookies[CSRF_COOKIE];
    return rotateCsrf(res);
  }

  /**
   * Pattern: Double-submit cookie CSRF validation — checks `X-CSRF-Token` header equals `mm_csrf` cookie in constant time.
   *
   * @param {import('node:http').IncomingMessage} req - Incoming HTTP request.
   * @returns {boolean} True when cookie and header both exist and match.
   */
  function csrfOk(req) {
    const cookies = parseCookies(req.headers.cookie);
    const header = String(req.headers['x-csrf-token'] || '');
    const cookie = cookies[CSRF_COOKIE] || '';
    return Boolean(cookie) && timingSafeEqualString(header, cookie);
  }

  /**
   * Decides whether a request requires CSRF verification (`POST/PUT/DELETE` on auth endpoints or any authenticated session).
   *
   * @param {import('node:http').IncomingMessage} req - Incoming HTTP request.
   * @param {URL} url - Parsed request URL.
   * @returns {boolean} True when CSRF validation must pass.
   */
  function needsCsrf(req, url) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
    if (url.pathname.startsWith('/api/auth/')) return true;
    const cookies = parseCookies(req.headers.cookie);
    return Boolean(cookies[ACCESS_COOKIE] || cookies[REFRESH_COOKIE]);
  }

  /**
   * Resets all streaming tokens, playlists, history, and cached preferences in `session` when signing out or switching users.
   *
   * @param {object} session - In-memory session object in `server.js`.
   * @returns {void}
   */
  function clearUserState(session) {
    session.oauth = {};
    session.tokens = {};
    session.accounts = {};
    session.importedPlaylists = new Map();
    session.transferHistory = [];
    session.checkpoints = new Map();
    session.spotifyPlaylistsCache = null;
    session.spotifySearchCache = null;
    session.libraryHydrated = false;
    session.preferencesLoaded = false;
    session.linksLoaded = false;
    session.savedLinks = {};
    delete session.user;
  }

  /**
   * Verifies an access token against Supabase Auth `/user` and returns the user profile.
   *
   * @param {string} accessToken - Supabase JWT access token from `mm_at`.
   * @returns {Promise<{id: string, email: string, accessToken: string}|null>} Validated user, or null if expired/revoked.
   */
  async function fetchUser(accessToken) {
    if (!accessToken) return null;
    const result = await authFetch('user', { method: 'GET', accessToken });
    if (!result.ok) return null;
    return userFromPayload(result.data, accessToken);
  }

  /**
   * Trades a long-lived refresh token (`mm_rt`) for a fresh access token + new refresh token when `mm_at` has expired.
   *
   * @param {string} refreshToken - Refresh token from `mm_rt` cookie.
   * @returns {Promise<{user: object, session: object}|null>} Renewed user and session tokens, or null on failure.
   */
  async function refreshSession(refreshToken) {
    if (!refreshToken) return null;
    const result = await authFetch('token?grant_type=refresh_token', { body: { refresh_token: refreshToken } });
    if (!result.ok || !result.data?.access_token) return null;
    const user = userFromPayload(result.data, result.data.access_token);
    if (!user) return null;
    return { user, session: result.data };
  }

  /**
   * Resolves the signed-in user from request cookies, transparently refreshing expired access tokens with `mm_rt`.
   *
   * @param {import('node:http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('node:http').ServerResponse} res - Outgoing HTTP response.
   * @returns {Promise<object|null>} Active user record, or null for guests.
   */
  async function resolveUser(req, res) {
    if (!accountsConfigured()) return null;
    const cookies = parseCookies(req.headers.cookie);
    const access = cookies[ACCESS_COOKIE] || '';
    const refresh = cookies[REFRESH_COOKIE] || '';
    if (!access && !refresh) return null;
    try {
      if (access) {
        const user = await fetchUser(access);
        if (user) return user;
      }
      if (refresh) {
        const renewed = await refreshSession(refresh);
        if (!renewed) {
          clearAuthCookies(res);
          return null;
        }
        sessionCookies(res, renewed.session);
        return renewed.user;
      }
    } catch {
      return null;
    }
    clearAuthCookies(res);
    return null;
  }

  /**
   * Attaches `user` to `session`, wipes prior user state on account switches, and lazily hydrates preferences/playlists/links from Supabase.
   *
   * @param {object} session - In-memory request session.
   * @param {object|null} user - Resolved authenticated user or null.
   * @returns {Promise<void>}
   */
  async function bindUser(session, user) {
    if (!session) return;
    if (!user) {
      if (session.boundUserId) clearUserState(session);
      session.boundUserId = null;
      return;
    }
    if (session.boundUserId && session.boundUserId !== user.id) clearUserState(session);
    const same = session.boundUserId === user.id && session.user;
    session.boundUserId = user.id;
    session.user = {
      id: user.id,
      email: user.email,
      accessToken: user.accessToken || '',
      preferences: same ? (session.user.preferences || '') : '',
    };
    if (!store) return;
    if (!session.preferencesLoaded && typeof store.getPreferences === 'function') {
      await syncUserPreferences(session);
    }
    if (!session.linksLoaded && typeof store.listServiceLinks === 'function') {
      session.linksLoaded = true;
      try {
        session.savedLinks = (await store.listServiceLinks(session.user)) || {};
      } catch {
        session.savedLinks = {};
      }
    }
    if (!session.libraryHydrated && typeof store.listPlaylists === 'function') {
      session.libraryHydrated = true;
      try {
        const rows = await store.listPlaylists(session.user);
        session.importedPlaylists ||= new Map();
        for (const row of rows || []) {
          if (row?.id && !session.importedPlaylists.has(row.id)) {
            session.importedPlaylists.set(row.id, { source: row.source, title: row.title, tracks: row.tracks || [] });
          }
        }
      } catch {
        // Keep hydrated false so transient DB errors can retry cleanly on the next request.
        session.libraryHydrated = false;
      }
    }
  }

  /**
   * Sends JSON auth responses, attaching `Retry-After` header seconds whenever HTTP 429 (rate limit) triggers.
   *
   * @param {import('node:http').ServerResponse} res - Outgoing HTTP response.
   * @param {Function} send - Server JSON response helper.
   * @param {number} status - HTTP status code.
   * @param {object} data - Response body.
   * @param {object} [extraHeaders={}] - Optional response headers (`Retry-After`).
   * @returns {void}
   */
  function sendAuth(res, send, status, data, extraHeaders = {}) {
    if (status === 429 && extraHeaders['Retry-After']) {
      return send(res, status, data, { 'Retry-After': String(extraHeaders['Retry-After']) });
    }
    return send(res, status, data);
  }

  // ─────────────────────────────────────────────
  // Auth route handlers (/api/auth/* & /auth/confirm)
  // ─────────────────────────────────────────────

  /**
   * Handles `POST /api/auth/signup`: validates CSRF/email/password, creates Supabase account, and emits generic response to avoid enumeration.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {Function} send
   * @returns {Promise<void>}
   */
  async function handleSignup(req, res, send) {
    const gate = limit(req, 'signup');
    if (!gate.ok) return sendAuth(res, send, 429, { error: 'Too many attempts. Try again later.', code: 'RATE_LIMIT' }, { 'Retry-After': gate.retryAfter });
    if (!csrfOk(req)) return send(res, 403, { error: 'Refresh the page and try again.', code: 'CSRF' });
    const input = await readJson(req);
    const email = validEmail(input.email);
    if (!email) return send(res, 400, { error: 'Enter a valid email address.' });
    const passwordProblem = passwordError(input.password);
    if (passwordProblem) return send(res, 400, { error: passwordProblem });
    const redirectTo = `${appBase()}/auth.html`;
    const result = await authFetch(`signup?redirect_to=${encodeURIComponent(redirectTo)}`, {
      body: { email, password: String(input.password) },
    });
    const accessToken = result.data?.access_token || result.data?.session?.access_token;
    // If email confirmation is disabled on Supabase, signup returns session tokens immediately.
    if (result.ok && accessToken) {
      const user = userFromPayload(result.data.user ? result.data : { user: result.data.user || result.data, access_token: accessToken }, accessToken);
      const sessionPayload = result.data.access_token ? result.data : result.data.session;
      if (user && sessionPayload?.access_token) {
        sessionCookies(res, sessionPayload);
        const csrfToken = rotateCsrf(res);
        const active = currentSession();
        if (active) await bindUser(active, { ...user, accessToken: sessionPayload.access_token });
        return send(res, 200, { ok: true, confirmationRequired: false, user: publicUser(user), csrfToken });
      }
    }
    if (result.status >= 500) return send(res, 503, { error: 'Accounts are not available right now.' });
    // Even if email is already registered, return the same message as a fresh signup so callers cannot probe existing accounts.
    return send(res, 200, { ok: true, confirmationRequired: true, message: GENERIC_SIGNUP });
  }

  /**
   * Handles `POST /api/auth/signin`: checks credentials via Supabase password grant and sets HttpOnly cookies + fresh CSRF token.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {Function} send
   * @returns {Promise<void>}
   */
  async function handleSignin(req, res, send) {
    const gate = limit(req, 'signin');
    if (!gate.ok) return sendAuth(res, send, 429, { error: 'Too many attempts. Try again later.', code: 'RATE_LIMIT' }, { 'Retry-After': gate.retryAfter });
    if (!csrfOk(req)) return send(res, 403, { error: 'Refresh the page and try again.', code: 'CSRF' });
    const input = await readJson(req);
    const email = validEmail(input.email);
    const passwordProblem = passwordError(input.password);
    if (!email || passwordProblem) return send(res, 400, { error: GENERIC_SIGNIN });
    const result = await authFetch('token?grant_type=password', { body: { email, password: String(input.password) } });
    if (!result.ok || !result.data?.access_token) {
      if (result.status >= 500) return send(res, 503, { error: 'Accounts are not available right now.' });
      if (result.status === 429) return send(res, 429, { error: 'Too many attempts. Try again later.', code: 'RATE_LIMIT' });
      return send(res, 401, { error: GENERIC_SIGNIN });
    }
    const user = userFromPayload(result.data, result.data.access_token);
    if (!user) return send(res, 401, { error: GENERIC_SIGNIN });
    sessionCookies(res, result.data);
    const csrfToken = rotateCsrf(res);
    const active = currentSession();
    if (active) await bindUser(active, user);
    return send(res, 200, { ok: true, user: publicUser(user), csrfToken });
  }

  /**
   * Handles `POST /api/auth/signout`: revokes session on Supabase, clears HttpOnly cookies, rotates CSRF, and wipes RAM session state.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {Function} send
   * @returns {Promise<void>}
   */
  async function handleSignout(req, res, send) {
    if (!csrfOk(req)) return send(res, 403, { error: 'Refresh the page and try again.', code: 'CSRF' });
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[ACCESS_COOKIE] && accountsConfigured()) {
      try {
        await authFetch('logout?scope=local', { accessToken: cookies[ACCESS_COOKIE], body: {} });
      } catch { /* still clear the browser session */ }
    }
    clearAuthCookies(res);
    rotateCsrf(res);
    const active = currentSession();
    if (active) {
      clearUserState(active);
      active.boundUserId = null;
    }
    return send(res, 200, { ok: true, user: null });
  }

  /**
   * Handles `POST /api/auth/forgot`: triggers a Supabase password-recovery email with generic confirmation output.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {Function} send
   * @returns {Promise<void>}
   */
  async function handleForgot(req, res, send) {
    const gate = limit(req, 'forgot');
    if (!gate.ok) return sendAuth(res, send, 429, { error: 'Too many attempts. Try again later.', code: 'RATE_LIMIT' }, { 'Retry-After': gate.retryAfter });
    if (!csrfOk(req)) return send(res, 403, { error: 'Refresh the page and try again.', code: 'CSRF' });
    const input = await readJson(req);
    const email = validEmail(input.email);
    if (!email) return send(res, 400, { error: 'Enter a valid email address.' });
    const redirectTo = `${appBase()}/auth.html`;
    const result = await authFetch(`recover?redirect_to=${encodeURIComponent(redirectTo)}`, { body: { email } });
    if (result.status >= 500) return send(res, 503, { error: 'Accounts are not available right now.' });
    if (result.status === 429) return send(res, 429, { error: 'Too many attempts. Try again later.', code: 'RATE_LIMIT' });
    return send(res, 200, { ok: true, message: GENERIC_FORGOT });
  }

  /**
   * Handles `POST /api/auth/reset`: updates the authenticated user's password after following a recovery email link.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {Function} send
   * @returns {Promise<void>}
   */
  async function handleReset(req, res, send) {
    const gate = limit(req, 'reset');
    if (!gate.ok) return sendAuth(res, send, 429, { error: 'Too many attempts. Try again later.', code: 'RATE_LIMIT' }, { 'Retry-After': gate.retryAfter });
    if (!csrfOk(req)) return send(res, 403, { error: 'Refresh the page and try again.', code: 'CSRF' });
    const active = currentSession();
    const accessToken = active?.user?.accessToken || parseCookies(req.headers.cookie)[ACCESS_COOKIE];
    if (!accessToken) return send(res, 401, { error: 'Open the reset link from your email again.', code: 'AUTH_REQUIRED' });
    const input = await readJson(req);
    const passwordProblem = passwordError(input.password);
    if (passwordProblem) return send(res, 400, { error: passwordProblem });
    const result = await authFetch('user', { method: 'PUT', accessToken, body: { password: String(input.password) } });
    if (!result.ok) {
      if (result.status >= 500) return send(res, 503, { error: 'Accounts are not available right now.' });
      return send(res, 400, { error: 'That reset link is invalid or expired.' });
    }
    return send(res, 200, { ok: true, message: 'Password updated.' });
  }

  /**
   * Handles `POST /api/auth/refresh`: trades `mm_rt` cookie for new access/refresh tokens explicitly.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {Function} send
   * @returns {Promise<void>}
   */
  async function handleRefresh(req, res, send) {
    const gate = limit(req, 'refresh');
    if (!gate.ok) return sendAuth(res, send, 429, { error: 'Too many attempts. Try again later.', code: 'RATE_LIMIT' }, { 'Retry-After': gate.retryAfter });
    if (!csrfOk(req)) return send(res, 403, { error: 'Refresh the page and try again.', code: 'CSRF' });
    const cookies = parseCookies(req.headers.cookie);
    const renewed = await refreshSession(cookies[REFRESH_COOKIE]);
    if (!renewed) {
      clearAuthCookies(res);
      const active = currentSession();
      if (active) {
        clearUserState(active);
        active.boundUserId = null;
      }
      return send(res, 401, { error: 'Sign in again.', code: 'AUTH_REQUIRED' });
    }
    sessionCookies(res, renewed.session);
    const active = currentSession();
    if (active) await bindUser(active, renewed.user);
    return send(res, 200, { ok: true, user: publicUser(renewed.user) });
  }

  /**
   * Handles `POST /api/auth/exchange`: verifies a JWT delivered via email `#access_token` hash and moves it into HttpOnly cookies.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {Function} send
   * @returns {Promise<void>}
   */
  async function handleExchange(req, res, send) {
    const gate = limit(req, 'exchange');
    if (!gate.ok) return sendAuth(res, send, 429, { error: 'Too many attempts. Try again later.', code: 'RATE_LIMIT' }, { 'Retry-After': gate.retryAfter });
    if (!csrfOk(req)) return send(res, 403, { error: 'Refresh the page and try again.', code: 'CSRF' });
    const input = await readJson(req);
    const accessToken = String(input.accessToken || '');
    const refreshToken = String(input.refreshToken || '');
    if (accessToken.split('.').length !== 3) return send(res, 400, { error: 'That link is invalid or expired.' });
    const user = await fetchUser(accessToken);
    if (!user) return send(res, 400, { error: 'That link is invalid or expired.' });
    sessionCookies(res, { access_token: accessToken, refresh_token: refreshToken, expires_in: 3600 });
    const csrfToken = rotateCsrf(res);
    const active = currentSession();
    if (active) await bindUser(active, user);
    const mode = input.type === 'recovery' ? 'reset' : 'done';
    return send(res, 200, { ok: true, user: publicUser(user), csrfToken, mode });
  }

  /**
   * Handles `GET /auth/confirm`: verifies Supabase email `token_hash` links server-side, sets cookies, and 302-redirects cleanly.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url - Request URL containing `token_hash`, `type`, and optional safe `next`.
   * @returns {Promise<void>}
   */
  async function handleConfirm(req, res, url) {
    const gate = limit(req, 'verify');
    if (!gate.ok) {
      res.writeHead(302, { Location: '/auth.html?mode=signin&error=link', 'Cache-Control': 'no-store' });
      return res.end();
    }
    const tokenHash = String(url.searchParams.get('token_hash') || '');
    const type = String(url.searchParams.get('type') || '');
    // Reject unexpected action types or malformed hashes (16..512 base64url chars) before hitting Supabase.
    if (!VERIFY_TYPES.has(type) || !/^[A-Za-z0-9_-]{16,512}$/.test(tokenHash)) {
      res.writeHead(302, { Location: '/auth.html?mode=signin&error=link', 'Cache-Control': 'no-store' });
      return res.end();
    }
    try {
      const result = await authFetch('verify', { body: { type, token_hash: tokenHash } });
      const accessToken = result.data?.access_token;
      const user = accessToken ? userFromPayload(result.data, accessToken) : null;
      if (!result.ok || !user) {
        res.writeHead(302, { Location: '/auth.html?mode=signin&error=link', 'Cache-Control': 'no-store' });
        return res.end();
      }
      sessionCookies(res, result.data);
      rotateCsrf(res);
      const active = currentSession();
      if (active) await bindUser(active, user);
      const dest = type === 'recovery' ? '/auth.html?mode=reset' : safeNext(url.searchParams.get('next'));
      res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
      return res.end();
    } catch {
      res.writeHead(302, { Location: '/auth.html?mode=signin&error=link', 'Cache-Control': 'no-store' });
      return res.end();
    }
  }

  /**
   * Reloads the signed-in user's personal sorting preferences from Supabase, keeping session memory synced across tabs.
   *
   * @param {object|null} session - Active server session.
   * @returns {Promise<string>} Latest preference text from DB, or existing in-memory fallback on transient DB error.
   */
  async function syncUserPreferences(session) {
    if (!session?.user) return '';
    if (!store || typeof store.getPreferences !== 'function') return session.user.preferences || '';
    try {
      const loaded = await store.getPreferences(session.user, { throwOnError: true });
      if (typeof loaded === 'string') session.user.preferences = loaded;
      session.preferencesLoaded = true;
    } catch {
      session.preferencesLoaded = false;
    }
    return session.user.preferences || '';
  }

  /**
   * Handles `GET` / `PUT /api/preferences`: reads or updates a signed-in listener's personal AI sorting profile.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {object} session
   * @param {Function} send
   * @returns {Promise<void>}
   */
  async function handlePreferences(req, res, url, session, send) {
    if (!session?.user) {
      return send(res, 401, { error: AUTH_REQUIRED_MESSAGE, code: 'AUTH_REQUIRED', guest: true });
    }
    if (req.method === 'GET') {
      const preferences = await syncUserPreferences(session);
      return send(res, 200, { preferences });
    }
    if (req.method === 'PUT') {
      if (!csrfOk(req)) return send(res, 403, { error: 'Refresh the page and try again.', code: 'CSRF' });
      const input = await readJson(req, 12_000);
      if (typeof input.preferences !== 'string') return send(res, 400, { error: 'Preferences must be text.' });
      const text = input.preferences.trim().slice(0, 8000);
      if (store?.getStatus?.().configured && typeof store.savePreferences === 'function') {
        const saved = await store.savePreferences(session.user, text);
        if (!saved) {
          return send(res, 502, { error: 'Could not save sorting preferences to the database.' });
        }
      }
      session.user.preferences = text;
      session.preferencesLoaded = true;
      return send(res, 200, { ok: true, preferences: text });
    }
    return send(res, 405, { error: 'Not found' });
  }

  /**
   * Handles `GET /api/library`: lists workspace playlist metadata saved to the signed-in user's account.
   *
   * @param {import('node:http').ServerResponse} res
   * @param {object} session
   * @param {Function} send
   * @returns {void}
   */
  function handleLibrary(res, session, send) {
    if (!session?.user) return send(res, 401, { error: AUTH_REQUIRED_MESSAGE, code: 'AUTH_REQUIRED', guest: true });
    const playlists = [...(session.importedPlaylists?.entries() || [])].map(([id, playlist]) => ({
      id,
      title: playlist.title,
      source: playlist.source,
      count: Array.isArray(playlist.tracks) ? playlist.tracks.length : 0,
    }));
    return send(res, 200, { playlists });
  }

  /**
   * Handles `GET /api/auth/session`: returns public auth status, current user email, and ensures `mm_csrf` cookie is set.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {object} session
   * @param {Function} send
   * @returns {Promise<void>}
   */
  async function handleSession(req, res, session, send) {
    const csrfToken = ensureCsrf(req, res);
    return send(res, 200, {
      configured: accountsConfigured(),
      user: publicUser(session?.user),
      guest: !session?.user,
      csrfToken,
    });
  }

  // ─────────────────────────────────────────────
  // Pre-route security gatekeeper & service links
  // ─────────────────────────────────────────────

  /**
   * Pattern: Middleware / pre-route gatekeeper — resolves user cookies, enforces CSRF, serves `/api/auth/*`, and blocks guests from `PROTECTED` routes.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {object} session
   * @param {{send: Function}} deps - Response helpers injected by `server.js`.
   * @returns {Promise<boolean>} True if the request was already answered; false when `server.js` should handle it next.
   */
  async function beforeRoute(req, res, url, session, deps) {
    const send = deps.send;
    try {
      const user = await resolveUser(req, res);
      await bindUser(session, user);
      ensureCsrf(req, res);

      if (url.pathname === '/auth/confirm' && req.method === 'GET') {
        await handleConfirm(req, res, url);
        return true;
      }

      if (url.pathname === '/api/auth/session' && req.method === 'GET') {
        await handleSession(req, res, session, send);
        return true;
      }

      if (url.pathname === '/api/preferences' && (req.method === 'GET' || req.method === 'PUT')) {
        await handlePreferences(req, res, url, session, send);
        return true;
      }

      if (url.pathname === '/api/library' && req.method === 'GET') {
        handleLibrary(res, session, send);
        return true;
      }

      const authPost = {
        '/api/auth/signup': handleSignup,
        '/api/auth/signin': handleSignin,
        '/api/auth/signout': handleSignout,
        '/api/auth/forgot': handleForgot,
        '/api/auth/reset': handleReset,
        '/api/auth/refresh': handleRefresh,
        '/api/auth/exchange': handleExchange,
      };
      if (authPost[url.pathname]) {
        if (req.method !== 'POST') {
          send(res, 405, { error: 'Not found' });
          return true;
        }
        if (!accountsConfigured()) {
          send(res, 503, { error: 'Accounts are not available right now.' });
          return true;
        }
        await authPost[url.pathname](req, res, send);
        return true;
      }

      if (url.pathname.startsWith('/api/auth/')) {
        send(res, 404, { error: 'Not found' });
        return true;
      }

      // If an OAuth callback returns for a user whose account session expired or is missing, send them to sign in first.
      if (/^\/auth\/(spotify|google)\/callback$/.test(url.pathname) && !session?.user) {
        res.writeHead(302, { Location: '/auth.html?mode=signin&next=/', 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }

      if (needsCsrf(req, url) && !csrfOk(req)) {
        send(res, 403, { error: 'Refresh the page and try again.', code: 'CSRF' });
        return true;
      }

      const key = `${req.method} ${url.pathname}`;
      if (PROTECTED.has(key) && !session?.user) {
        send(res, 401, { error: AUTH_REQUIRED_MESSAGE, code: 'AUTH_REQUIRED', guest: true });
        return true;
      }
      return false;
    } catch (error) {
      const status = error.status || 500;
      send(res, status, { error: status === 400 ? error.message : 'Request could not be completed.' });
      return true;
    }
  }

  /**
   * Saves a display label (never secret tokens) for a newly connected streaming provider onto the signed-in user's DB profile.
   *
   * @param {object} session - Active server session containing `session.user` and `session.accounts`.
   * @param {'spotify'|'google'|'youtube'|'apple'} provider - Provider connected in OAuth/MusicKit.
   * @returns {Promise<boolean>} True if saved to Postgres.
   */
  async function rememberService(session, provider) {
    if (!session?.user || !store || typeof store.saveServiceLink !== 'function') return false;
    const names = {
      spotify: session.accounts?.spotify || '',
      youtube: session.accounts?.youtube || '',
      apple: session.accounts?.apple || '',
    };
    const externalIds = {
      spotify: session.accounts?.spotifyUserId || '',
      youtube: '',
      apple: '',
    };
    const saved = await store.saveServiceLink(session.user, {
      provider: provider === 'google' ? 'youtube' : provider,
      accountLabel: names[provider === 'google' ? 'youtube' : provider] || '',
      externalId: externalIds[provider === 'google' ? 'youtube' : provider] || '',
    });
    if (saved) {
      session.savedLinks = session.savedLinks || {};
      const key = provider === 'google' ? 'youtube' : provider;
      session.savedLinks[key] = names[key] || key;
    }
    return saved;
  }

  return {
    beforeRoute,
    accountsConfigured,
    aiPreferenceOptions,
    syncUserPreferences,
    publicUser,
    rememberService,
    MIN_PASSWORD_LENGTH,
    ACCESS_COOKIE,
    REFRESH_COOKIE,
    CSRF_COOKIE,
    AUTH_REQUIRED_MESSAGE,
  };
}

module.exports = {
  createAuth,
  setFetchForTests,
  parseCookies,
  MIN_PASSWORD_LENGTH,
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  CSRF_COOKIE,
  AUTH_REQUIRED_MESSAGE,
  GENERIC_SIGNIN,
  GENERIC_SIGNUP,
  GENERIC_FORGOT,
};
