/*
 * Request Context Store (Node.js)
 *
 * Responsibility: Stores the active per-request session object so deep helper modules
 * (like auth.js and supabase-store.js) can read the current listener's user state
 * without threading `session` through every single function parameter.
 *
 * Role in app: Runs in Node.js and wraps each HTTP request from server.js inside an
 * AsyncLocalStorage context (Node's async-safe equivalent of thread-local storage).
 *
 * Main flow:
 *   1. Create one shared AsyncLocalStorage instance.
 *   2. `run(session, fn)` binds a request's session object for the lifetime of its async call tree.
 *   3. `currentSession()` lets deeper modules read that bound session anywhere inside `fn`.
 *
 * Prerequisite concepts: Node's `node:async_hooks` module and asynchronous callbacks/Promises.
 */

// ─────────────────────────────────────────────
// Async-local storage setup
// ─────────────────────────────────────────────

// AsyncLocalStorage (a built-in Node utility that carries request data safely across `await` boundaries)
const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

// ─────────────────────────────────────────────
// Context bind & lookup helpers
// ─────────────────────────────────────────────

/**
 * Runs a request handler function with `session` bound as the active async context.
 *
 * @param {object} session - In-memory session object created or resumed in server.js.
 * @param {Function} fn - Callback (usually `handleRequest`) executed inside this request scope.
 * @returns {*} Whatever `fn` returns (typically a Promise that resolves when the HTTP response finishes).
 * Gotchas: Reads outside `fn` (or timers detached before entering `run`) see `null` from `currentSession()`.
 */
function run(session, fn) {
  return storage.run(session, fn);
}

/**
 * Returns the session bound to the currently executing async HTTP request, or null if called outside one.
 *
 * @returns {object|null} Active session object, or null when called at startup or from background timers.
 */
function currentSession() {
  return storage.getStore() || null;
}

module.exports = { run, currentSession };
