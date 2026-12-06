/*
 * Supabase Postgres Persistence Adapter (Node.js)
 *
 * Responsibility: Persists shared Spotify/Deezer search caches, Spotify quota cooldowns,
 * migration checkpoints, transfer/rollback history, user playlists, sorting logs, preferences,
 * and connected service labels to Supabase Postgres over REST.
 *
 * Role in app: Runs strictly in Node.js (`server.js` and `auth.js`). Keeps server secrets
 * (`SUPABASE_SECRET_KEY`, `SUPABASE_ANON_KEY`) on the server and transparently drops to
 * no-ops returning `null`/`false` when Supabase is not configured so local-only mode keeps working.
 *
 * Main flow:
 *   1. Identify caller via `actingUser()` (`AsyncLocalStorage` session user or explicit argument).
 *   2. Build authenticated PostgREST (HTTP API translating REST calls directly into SQL) requests
 *      inside `rest()` using either the user's JWT (subject to Postgres RLS) or the server secret key.
 *   3. Expose repository methods for caches, transfers, quotas, checkpoints, playlists, preferences, and links.
 *
 * Prerequisite concepts: PostgREST, Postgres Row-Level Security (RLS — per-row access policies enforced
 * using `auth.uid()`), UUIDs, SHA-256 session ID hashing, `on_conflict` upserts, and JWTs.
 */

// ─────────────────────────────────────────────
// Imports & caller identity helpers
// ─────────────────────────────────────────────

const crypto = require('node:crypto');
const { currentSession } = require('./request-context');

/**
 * Hashes the raw browser cookie session ID with SHA-256 before storing or querying in Supabase so cookie secrets never sit in DB columns.
 *
 * @param {string} sessionId - Random session identifier from `migrate_sid` cookie.
 * @returns {string} 32-character hex digest (`hashSessionId`).
 */
function hashSessionId(sessionId) {
  return crypto.createHash('sha256').update(String(sessionId || '')).digest('hex').slice(0, 32);
}

/**
 * Validates and extracts a `{ id, accessToken }` actor only when `id` is a well-formed UUID (128-bit hex user ID).
 *
 * @param {object|null} user - Candidate user object.
 * @returns {{id: string, accessToken: string}|null} Validated actor, or null for guests/malformed IDs.
 */
function normalizeActor(user) {
  if (!user) return null;
  const id = String(user.id || user.userId || '').trim();
  // Match canonical 8-4-4-4-12 UUID format (e.g., "550e8400-e29b-41d4-a716-446655440000")
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return null;
  return {
    id,
    accessToken: typeof user.accessToken === 'string' ? user.accessToken : '',
  };
}

/**
 * Resolves the active signed-in actor either from an explicit parameter or from the current request's AsyncLocalStorage session.
 *
 * @param {object|null} [explicit] - Optional explicit user override (used primarily in unit tests).
 * @returns {{id: string, accessToken: string}|null} Active validated actor, or null when running as a guest.
 */
function actingUser(explicit) {
  return normalizeActor(explicit) || normalizeActor(currentSession()?.user);
}

// ─────────────────────────────────────────────
// Supabase repository factory & PostgREST client
// ─────────────────────────────────────────────

/**
 * Zero-dependency Supabase PostgREST persistence adapter for migrate.
 * Uses Node's built-in fetch against `${SUPABASE_URL}/rest/v1/*` with SUPABASE_SERVICE_ROLE_KEY.
 * OAuth tokens stay strictly in server RAM; Supabase persists shared match caches,
 * transfer/rollback history, quota cooldowns, and partial migration checkpoints.
 *
 * Pattern: Repository factory returning isolated data-access helpers with graceful local fallback.
 *
 * @param {object} [options={}] - Optional overrides (`url`, `serviceRoleKey`, `anonKey`) for testing.
 * @returns {object} Persistence API object containing status and CRUD helpers.
 */
function createSupabaseStore(options = {}) {
  let lastWarnAt = 0;

  /**
   * Reads Supabase URL, secret/service-role key, and publishable anon key dynamically from options or `process.env`.
   *
   * @returns {{baseUrl: string, key: string, anonKey: string, configured: boolean}} Current Supabase config.
   */
  function getConfig() {
    const rawUrl = options.url !== undefined ? options.url : process.env.SUPABASE_URL;
    const rawKey =
      options.serviceRoleKey !== undefined
        ? options.serviceRoleKey
        : process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    const rawAnon = options.anonKey !== undefined ? options.anonKey : process.env.SUPABASE_ANON_KEY;
    const baseUrl = String(rawUrl || '').trim().replace(/\/+$/, '');
    const key = String(rawKey || '').trim();
    const anonKey = String(rawAnon || '').trim();
    return { baseUrl, key, anonKey, configured: Boolean(baseUrl && (key || anonKey)) };
  }

  /**
   * Checks whether `rest()` has credentials for the given `actor` (server secret key, OR publishable key + user JWT).
   *
   * @param {object|null} [actor=null] - Authenticated user `{ id, accessToken }`, or `null` for server-wide tables.
   * @returns {boolean} True when DB requests can be authenticated.
   */
  function canAccess(actor = null) {
    const { baseUrl, key, anonKey } = getConfig();
    return Boolean(baseUrl && (key || (anonKey && actor?.accessToken)));
  }

  /**
   * Throttles warning logs to at most once every 30 seconds so an offline Supabase outage doesn't flood stdout.
   *
   * @param {string} label - Failing repository method name.
   * @param {*} error - Caught Error or reason.
   * @returns {void}
   */
  function warnOnce(label, error) {
    if (Date.now() - lastWarnAt > 30000) {
      lastWarnAt = Date.now();
      console.warn(`[supabase] ${label}:`, error?.message || error);
    }
  }

  /**
   * Executes one PostgREST HTTP call against Supabase using either user JWT (`anonKey + Bearer`) or server secret key.
   *
   * @param {string} pathname - Table + PostgREST query string (e.g. `'user_playlists?user_id=eq....'`).
   * @param {object} [fetchOpts={}] - Fetch method, headers, and body.
   * @param {object|null} [actor=null] - Signed-in user `{ id, accessToken }` when invoking per-user RLS endpoints.
   * @returns {Promise<*>} Decoded JSON response array/object, `null` on empty body (`return=minimal`), or `null` when unconfigured.
   * Gotchas: Modern `sb_secret_...` / `sb_publishable_...` opaque keys are NOT JWTs (JSON Web Tokens — 3 dot-separated segments) and must ONLY go in `apikey`, never `Authorization: Bearer ...`.
   */
  async function rest(pathname, fetchOpts = {}, actor = null) {
    const { baseUrl, key, anonKey } = getConfig();
    const userToken = actor?.accessToken || '';
    const useUser = Boolean(userToken && anonKey);
    const apiKey = useUser ? anonKey : key;
    if (!baseUrl || !apiKey) return null;
    const url = `${baseUrl}/rest/v1/${pathname.replace(/^\/+/, '')}`;
    const isJwtKey = apiKey.split('.').length === 3;
    const headers = {
      apikey: apiKey,
      // When `actor` has a Supabase Auth JWT, send it in Authorization so Postgres RLS enforces `auth.uid() = user_id`.
      ...(useUser ? { Authorization: `Bearer ${userToken}` } : isJwtKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(fetchOpts.body ? { 'Content-Type': 'application/json' } : {}),
      ...fetchOpts.headers,
    };
    let response;
    for (let attempt = 0; attempt < 2; attempt++) {
      response = await fetch(url, { ...fetchOpts, signal: AbortSignal.timeout(6000), headers });
      if (![502, 503, 504].includes(response.status) || attempt === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (!response.ok) {
      const msg = await response.text().catch(() => '');
      throw new Error(`Supabase REST ${response.status}: ${msg.slice(0, 160)}`);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  /**
   * Returns safe database readiness status (`configured`, hostname, backend label) without leaking keys.
   *
   * @returns {{configured: boolean, host: string|null, backend: string}} Database status summary.
   */
  function getStatus() {
    const { baseUrl, key, anonKey } = getConfig();
    const hasService = Boolean(baseUrl && key);
    const hasUserRls = Boolean(baseUrl && anonKey);
    const configured = hasService || hasUserRls;
    let host = null;
    if (configured) {
      try {
        host = new URL(baseUrl).host;
      } catch {
        host = baseUrl;
      }
    }
    return {
      configured,
      host,
      backend: hasService ? 'supabase+local' : hasUserRls ? 'supabase-rls+local' : 'local-file',
    };
  }

  // ─────────────────────────────────────────────
  // Global track match cache operations
  // ─────────────────────────────────────────────

  /**
   * Preloads up to `limit` most recent global track-match cache entries from Postgres into the server's RAM `Map`.
   *
   * @param {Map} targetMap - In-memory `persistentSpotifyCache` map to hydrate.
   * @param {number} [limit=800] - Maximum recent rows to load on startup.
   * @returns {Promise<number>} Count of newly hydrated cache entries.
   */
  async function warmCache(targetMap, limit = 800) {
    if (!canAccess() || !targetMap) return 0;
    try {
      const rows = await rest(
        `track_match_cache?select=cache_key,payload&order=updated_at.desc&limit=${Number(limit) || 800}`
      );
      if (!Array.isArray(rows)) return 0;
      let loaded = 0;
      for (const row of rows) {
        if (row?.cache_key && row.payload && !targetMap.has(row.cache_key)) {
          targetMap.set(row.cache_key, row.payload);
          loaded += 1;
        }
      }
      return loaded;
    } catch (error) {
      warnOnce('warmCache', error);
      return 0;
    }
  }

  /**
   * Fetches one cached track-match payload by `cacheKey` from Postgres when missing from RAM/disk.
   *
   * @param {string} cacheKey - Canonical track lookup key.
   * @returns {Promise<object|null>} Stored search/enrichment payload, or null on cache miss/error.
   */
  async function getCachedEntry(cacheKey) {
    if (!canAccess() || !cacheKey) return null;
    try {
      const rows = await rest(
        `track_match_cache?cache_key=eq.${encodeURIComponent(cacheKey)}&select=payload&limit=1`
      );
      return rows?.[0]?.payload || null;
    } catch (error) {
      warnOnce('getCachedEntry', error);
      return null;
    }
  }

  /**
   * Inserts or updates one entry in the shared global `track_match_cache` table (`on_conflict=cache_key` upsert).
   *
   * @param {string} cacheKey - Unique cache key string.
   * @param {string} [kind='spotify'] - Cache type (`'spotify'` or `'deezer_meta'`).
   * @param {object} payload - Cached search results or ISRC metadata.
   * @param {object} [meta={}] - Indexed columns `{ isrc, titleNorm, artistNorm }` for debugging/queries.
   * @returns {Promise<boolean>} True if saved cleanly, false on unconfigured/failure.
   */
  async function upsertCacheEntry(cacheKey, kind, payload, meta = {}) {
    if (!canAccess() || !cacheKey) return false;
    try {
      await rest('track_match_cache?on_conflict=cache_key', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          cache_key: cacheKey,
          kind: kind || 'spotify',
          isrc: meta.isrc || '',
          title_norm: meta.titleNorm || '',
          artist_norm: meta.artistNorm || '',
          payload,
          updated_at: new Date().toISOString(),
        }),
      });
      return true;
    } catch (error) {
      warnOnce('upsertCacheEntry', error);
      return false;
    }
  }

  // ─────────────────────────────────────────────
  // Transfer history & rollback records
  // ─────────────────────────────────────────────

  /**
   * Persists a completed playlist transfer transaction so Undo rollback and History survive restarts.
   *
   * @param {string} sessionId - Active browser session ID (hashed before storing).
   * @param {object} tx - Transaction record `{ txId, destination, action, playlistId, playlistName, url, addedUris, addedCount, skippedExisting }`.
   * @param {object|null} [user] - Optional explicit user override; otherwise inferred via `actingUser()`.
   * @returns {Promise<boolean>} True when persisted cleanly.
   */
  async function recordTransfer(sessionId, tx, user) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !sessionId || !tx?.txId) return false;
    try {
      await rest('transfer_history?on_conflict=tx_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          tx_id: tx.txId,
          session_id: hashSessionId(sessionId),
          ...(actor ? { user_id: actor.id } : {}),
          destination: tx.destination,
          action: tx.action,
          playlist_id: tx.playlistId || null,
          playlist_name: tx.playlistName,
          playlist_url: tx.url || null,
          added_uris: tx.addedUris || [],
          added_count: tx.addedCount || 0,
          skipped_existing: tx.skippedExisting || 0,
          rolled_back: Boolean(tx.rolledBack),
          created_at: tx.timestamp || new Date().toISOString(),
        }),
      }, actor);
      return true;
    } catch (error) {
      warnOnce('recordTransfer', error);
      return false;
    }
  }

  /**
   * Lists transfer transactions scoped strictly to `user_id` (signed-in) or hashed `session_id` (guest).
   *
   * @param {string} sessionId - Browser session ID.
   * @param {number} [limit=100] - Max rows to fetch newest-first.
   * @param {object|null} [user] - Optional explicit user override.
   * @returns {Promise<Array<object>|null>} List of transfer records, or null when unconfigured/failed.
   */
  async function listTransfers(sessionId, limit = 100, user) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !sessionId) return null;
    try {
      const sid = hashSessionId(sessionId);
      const scope = actor
        ? `user_id=eq.${encodeURIComponent(actor.id)}`
        : `session_id=eq.${encodeURIComponent(sid)}`;
      const rows = await rest(
        `transfer_history?${scope}&order=created_at.desc&limit=${Number(limit) || 100}`,
        {},
        actor
      );
      if (!Array.isArray(rows)) return null;
      return rows.map((r) => ({
        txId: r.tx_id,
        timestamp: r.created_at,
        rolledBack: Boolean(r.rolled_back),
        destination: r.destination,
        action: r.action,
        playlistId: r.playlist_id,
        playlistName: r.playlist_name,
        url: r.playlist_url,
        addedUris: Array.isArray(r.added_uris) ? r.added_uris : [],
        addedCount: r.added_count || 0,
        skippedExisting: r.skipped_existing || 0,
      }));
    } catch (error) {
      warnOnce('listTransfers', error);
      return null;
    }
  }

  /**
   * Finds one transfer transaction by `txId` scoped to the active user/session so another user cannot roll it back.
   *
   * @param {string} txId - Transfer ID.
   * @param {string} sessionId - Active browser session ID.
   * @param {object|null} [user] - Optional explicit user override.
   * @returns {Promise<object|null>} Matching transfer transaction, or null if absent.
   */
  async function findTransfer(txId, sessionId, user) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !txId || !sessionId) return null;
    try {
      const sid = hashSessionId(sessionId);
      const scope = actor
        ? `user_id=eq.${encodeURIComponent(actor.id)}`
        : `session_id=eq.${encodeURIComponent(sid)}`;
      const rows = await rest(
        `transfer_history?tx_id=eq.${encodeURIComponent(txId)}&${scope}&limit=1`,
        {},
        actor
      );
      const r = rows?.[0];
      if (!r) return null;
      return {
        txId: r.tx_id,
        timestamp: r.created_at,
        rolledBack: Boolean(r.rolled_back),
        destination: r.destination,
        action: r.action,
        playlistId: r.playlist_id,
        playlistName: r.playlist_name,
        url: r.playlist_url,
        addedUris: Array.isArray(r.added_uris) ? r.added_uris : [],
        addedCount: r.added_count || 0,
        skippedExisting: r.skipped_existing || 0,
      };
    } catch (error) {
      warnOnce('findTransfer', error);
      return null;
    }
  }

  /**
   * Marks an existing transfer transaction row as `rolled_back: true` using HTTP PATCH.
   *
   * @param {string} txId - Transfer transaction ID.
   * @param {string} sessionId - Active browser session ID.
   * @param {object|null} [user] - Optional explicit user override.
   * @returns {Promise<boolean>} True if updated cleanly.
   */
  async function markRolledBack(txId, sessionId, user) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !txId || !sessionId) return false;
    try {
      const sid = hashSessionId(sessionId);
      const scope = actor
        ? `user_id=eq.${encodeURIComponent(actor.id)}`
        : `session_id=eq.${encodeURIComponent(sid)}`;
      await rest(
        `transfer_history?tx_id=eq.${encodeURIComponent(txId)}&${scope}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ rolled_back: true }),
        },
        actor
      );
      return true;
    } catch (error) {
      warnOnce('markRolledBack', error);
      return false;
    }
  }

  // ─────────────────────────────────────────────
  // Spotify quota cooldown persistence
  // ─────────────────────────────────────────────

  /**
   * Loads active (unexpired) per-Client-ID Spotify quota block timestamps into the server's in-memory `quotaMap`.
   *
   * @param {Map} quotaMap - Server `spotifyQuotaByClient` map to update.
   * @returns {Promise<number>} Number of active quota cooldowns loaded.
   */
  async function loadQuotaStates(quotaMap) {
    if (!canAccess() || !quotaMap) return 0;
    try {
      const rows = await rest(
        `spotify_quota_states?quota_reset_at=gt.${Date.now()}&select=client_id,quota_reset_at`
      );
      if (!Array.isArray(rows)) return 0;
      let count = 0;
      for (const row of rows) {
        const key = row.client_id || '__default__';
        const prev = quotaMap.get(key) || { retryAt: 0, quotaResetAt: 0, lastRequestAt: 0, queue: Promise.resolve() };
        prev.quotaResetAt = Math.max(prev.quotaResetAt, Number(row.quota_reset_at) || 0);
        quotaMap.set(key, prev);
        count += 1;
      }
      return count;
    } catch (error) {
      warnOnce('loadQuotaStates', error);
      return 0;
    }
  }

  /**
   * Saves a Spotify quota `quotaResetAt` epoch timestamp for `clientId` so server restarts respect ongoing 429 bans.
   *
   * @param {string|null} clientId - Spotify Client ID (or empty/null for `__default__`).
   * @param {number} quotaResetAt - Unix epoch timestamp in milliseconds when Spotify allows writes again.
   * @returns {Promise<boolean>} True if saved cleanly.
   */
  async function saveQuotaReset(clientId, quotaResetAt) {
    if (!canAccess()) return false;
    const key = clientId || '__default__';
    try {
      await rest('spotify_quota_states?on_conflict=client_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          client_id: key,
          quota_reset_at: Number(quotaResetAt) || 0,
          updated_at: new Date().toISOString(),
        }),
      });
      return true;
    } catch (error) {
      warnOnce('saveQuotaReset', error);
      return false;
    }
  }

  // ─────────────────────────────────────────────
  // Mid-playlist migration checkpoints
  // ─────────────────────────────────────────────

  /**
   * Saves partial matching progress when Spotify quota interrupts a large playlist mid-way.
   *
   * @param {string} sessionId - Browser session ID.
   * @param {object} checkpoint - Partial match state `{ source, playlistId, title, destination, tracks, totalSourceTracks, stoppedAtIndex }`.
   * @param {object|null} [user] - Optional explicit user override; relies on `AsyncLocalStorage` otherwise.
   * @returns {Promise<boolean>} True if saved cleanly.
   */
  async function saveCheckpoint(sessionId, checkpoint, user) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !sessionId || !checkpoint?.playlistId) return false;
    const sid = hashSessionId(sessionId);
    const scope = actor?.id || sid;
    const rawKey = checkpoint.checkpointKey || `${checkpoint.destination}:${checkpoint.source}:${checkpoint.playlistId}`;
    // Namespace checkpoint key with `user_id` (or hashed `session_id`) so two listeners matching the same public playlist never collide.
    const ckKey = rawKey.startsWith(`${scope}:`) ? rawKey : `${scope}:${rawKey}`;
    try {
      await rest('migration_checkpoints?on_conflict=checkpoint_key', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          checkpoint_key: ckKey,
          session_id: sid,
          ...(actor ? { user_id: actor.id } : {}),
          source: checkpoint.source,
          playlist_id: checkpoint.playlistId,
          playlist_title: checkpoint.title || '',
          destination: checkpoint.destination,
          matched_tracks: checkpoint.tracks || [],
          total_tracks: checkpoint.totalSourceTracks || 0,
          stopped_at: checkpoint.stoppedAtIndex || 0,
          updated_at: new Date().toISOString(),
        }),
      }, actor);
      return true;
    } catch (error) {
      warnOnce('saveCheckpoint', error);
      return false;
    }
  }

  /**
   * Lists resumable checkpoints belonging to the active user/session, stripping the internal key scope prefix.
   *
   * @param {string} sessionId - Browser session ID.
   * @param {number} [limit=20] - Maximum checkpoints to return.
   * @param {object|null} [user] - Optional explicit user override.
   * @returns {Promise<Array<object>|null>} Formatted checkpoint objects, or null when unconfigured/failed.
   */
  async function listCheckpoints(sessionId, limit = 20, user) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !sessionId) return null;
    try {
      const sid = hashSessionId(sessionId);
      const scopeId = actor?.id || sid;
      const scope = actor
        ? `user_id=eq.${encodeURIComponent(actor.id)}`
        : `session_id=eq.${encodeURIComponent(sid)}`;
      const rows = await rest(
        `migration_checkpoints?${scope}&order=updated_at.desc&limit=${Number(limit) || 20}`,
        {},
        actor
      );
      if (!Array.isArray(rows)) return null;
      return rows.map((r) => ({
        checkpointKey: String(r.checkpoint_key || '').startsWith(`${scopeId}:`)
          ? String(r.checkpoint_key).slice(scopeId.length + 1)
          : r.checkpoint_key,
        source: r.source,
        playlistId: r.playlist_id,
        title: r.playlist_title,
        destination: r.destination,
        tracks: Array.isArray(r.matched_tracks) ? r.matched_tracks : [],
        matched: (Array.isArray(r.matched_tracks) ? r.matched_tracks : []).filter((t) => t.match).length,
        unmatched: (Array.isArray(r.matched_tracks) ? r.matched_tracks : []).filter((t) => !t.match).length,
        totalSourceTracks: r.total_tracks || 0,
        stoppedAtIndex: r.stopped_at || 0,
        partial: true,
        updatedAt: r.updated_at,
      }));
    } catch (error) {
      warnOnce('listCheckpoints', error);
      return null;
    }
  }

  /**
   * Deletes a completed or manually dismissed checkpoint scoped to the caller's user/session.
   *
   * @param {string} checkpointKey - Unscoped checkpoint key (`"dest:source:playlistId"`).
   * @param {string} sessionId - Browser session ID.
   * @param {object|null} [user] - Optional explicit user override.
   * @returns {Promise<boolean>} True if deleted cleanly.
   */
  async function deleteCheckpoint(checkpointKey, sessionId, user) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !checkpointKey || !sessionId) return false;
    try {
      const sid = hashSessionId(sessionId);
      const scopeId = actor?.id || sid;
      const fullKey = String(checkpointKey).startsWith(`${scopeId}:`) ? checkpointKey : `${scopeId}:${checkpointKey}`;
      const scope = actor
        ? `user_id=eq.${encodeURIComponent(actor.id)}`
        : `session_id=eq.${encodeURIComponent(sid)}`;
      await rest(
        `migration_checkpoints?checkpoint_key=eq.${encodeURIComponent(fullKey)}&${scope}`,
        {
          method: 'DELETE',
          headers: { Prefer: 'return=minimal' },
        },
        actor
      );
      return true;
    } catch (error) {
      warnOnce('deleteCheckpoint', error);
      return false;
    }
  }

  // ─────────────────────────────────────────────
  // Per-user playlists, sort logs, preferences & connected service labels
  // ─────────────────────────────────────────────

  /**
   * Upserts an imported or smart-sorted playlist into Postgres for a signed-in user (`user_playlists`).
   *
   * @param {object|null} user - Signed-in user record.
   * @param {object} playlist - Playlist object `{ id, source, title, tracks }`.
   * @returns {Promise<boolean>} True if persisted; false for guests or errors.
   * Gotchas: Caps stored rows per playlist JSONB record at 10,000 tracks to guard Postgres row size.
   */
  async function savePlaylist(user, playlist) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !actor || !playlist?.id) return false;
    try {
      await rest('user_playlists?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: String(playlist.id).slice(0, 80),
          user_id: actor.id,
          source: String(playlist.source || 'file').slice(0, 40),
          title: String(playlist.title || 'Playlist').slice(0, 200),
          tracks: Array.isArray(playlist.tracks) ? playlist.tracks.slice(0, 10000) : [],
          updated_at: new Date().toISOString(),
        }),
      }, actor);
      return true;
    } catch (error) {
      warnOnce('savePlaylist', error);
      return false;
    }
  }

  /**
   * Loads saved workspace playlists belonging strictly to the signed-in user (`user_playlists`).
   *
   * @param {object|null} user - Signed-in user record.
   * @param {number} [limit=100] - Maximum saved playlists to load.
   * @returns {Promise<Array<object>|null>} List of `{ id, source, title, tracks }`, or null for guests/errors.
   */
  async function listPlaylists(user, limit = 100) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !actor) return null;
    try {
      const rows = await rest(
        `user_playlists?user_id=eq.${encodeURIComponent(actor.id)}&select=id,source,title,tracks&order=updated_at.desc&limit=${Number(limit) || 100}`,
        {},
        actor
      );
      if (!Array.isArray(rows)) return null;
      return rows.map((row) => ({
        id: row.id,
        source: row.source,
        title: row.title,
        tracks: Array.isArray(row.tracks) ? row.tracks : [],
      }));
    } catch (error) {
      warnOnce('listPlaylists', error);
      return null;
    }
  }

  /**
   * Appends a sorting/audit summary event (`audit`, `suggest`, or `apply`) into `sort_results` for a signed-in user.
   *
   * @param {object|null} user - Signed-in user record.
   * @param {object} result - Sort summary `{ id, source, playlistId, playlistTitle, kind, payload }`.
   * @returns {Promise<boolean>} True if saved cleanly.
   */
  async function saveSortResult(user, result) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !actor || !result?.kind) return false;
    try {
      await rest('sort_results', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          // base64url (URL-safe base64 without `+`, `/`, or `=`) gives a compact unique record ID when none was supplied.
          id: result.id || crypto.randomBytes(9).toString('base64url'),
          user_id: actor.id,
          source: String(result.source || '').slice(0, 40),
          playlist_id: result.playlistId ? String(result.playlistId).slice(0, 200) : null,
          playlist_title: String(result.playlistTitle || '').slice(0, 200),
          kind: String(result.kind).slice(0, 24),
          payload: result.payload && typeof result.payload === 'object' ? result.payload : {},
        }),
      }, actor);
      return true;
    } catch (error) {
      warnOnce('saveSortResult', error);
      return false;
    }
  }

  /**
   * Fetches the signed-in user's personal AI sorting preferences (`user_preferences`).
   *
   * @param {object|null} user - Signed-in user record.
   * @param {{throwOnError?: boolean}} [opts={}] - Pass `{ throwOnError: true }` so callers can distinguish DB failures from empty preferences.
   * @returns {Promise<string>} Preference prompt text, or empty string if unset/guest.
   */
  async function getPreferences(user, opts = {}) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !actor) return '';
    try {
      const rows = await rest(
        `user_preferences?user_id=eq.${encodeURIComponent(actor.id)}&select=preferences&limit=1`,
        {},
        actor
      );
      return String(rows?.[0]?.preferences || '');
    } catch (error) {
      warnOnce('getPreferences', error);
      if (opts?.throwOnError) throw error;
      return '';
    }
  }

  /**
   * Saves up to 8,000 characters of personal sorting preferences for the signed-in user.
   *
   * @param {object|null} user - Signed-in user record.
   * @param {string} text - Listener sorting rules text.
   * @returns {Promise<boolean>} True if saved cleanly.
   */
  async function savePreferences(user, text) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !actor) return false;
    try {
      await rest('user_preferences?on_conflict=user_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          user_id: actor.id,
          preferences: String(text || '').slice(0, 8000),
          updated_at: new Date().toISOString(),
        }),
      }, actor);
      return true;
    } catch (error) {
      warnOnce('savePreferences', error);
      return false;
    }
  }

  /**
   * Stores display-only connected service labels (never OAuth tokens) in `user_service_links` for a signed-in user.
   *
   * @param {object|null} user - Signed-in user record.
   * @param {{provider: string, accountLabel?: string, externalId?: string}} link - Service label descriptor.
   * @returns {Promise<boolean>} True if upserted cleanly.
   */
  async function saveServiceLink(user, link) {
    const actor = actingUser(user);
    const provider = link?.provider === 'google' ? 'youtube' : link?.provider;
    if (!canAccess(actor) || !actor || !['spotify', 'youtube', 'apple'].includes(provider)) return false;
    try {
      await rest('user_service_links?on_conflict=user_id,provider', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          user_id: actor.id,
          provider,
          account_label: String(link.accountLabel || '').slice(0, 200),
          external_id: String(link.externalId || '').slice(0, 120),
          updated_at: new Date().toISOString(),
        }),
      }, actor);
      return true;
    } catch (error) {
      warnOnce('saveServiceLink', error);
      return false;
    }
  }

  /**
   * Lists a signed-in user's previously connected streaming service labels (`{ spotify, youtube, apple }`).
   *
   * @param {object|null} user - Signed-in user record.
   * @returns {Promise<object>} Map of provider name to account label string.
   */
  async function listServiceLinks(user) {
    const actor = actingUser(user);
    if (!canAccess(actor) || !actor) return {};
    try {
      const rows = await rest(
        `user_service_links?user_id=eq.${encodeURIComponent(actor.id)}&select=provider,account_label`,
        {},
        actor
      );
      const out = {};
      for (const row of rows || []) {
        if (row?.provider) out[row.provider] = row.account_label || row.provider;
      }
      return out;
    } catch (error) {
      warnOnce('listServiceLinks', error);
      return {};
    }
  }

  return {
    getStatus,
    warmCache,
    getCachedEntry,
    upsertCacheEntry,
    recordTransfer,
    listTransfers,
    findTransfer,
    markRolledBack,
    loadQuotaStates,
    saveQuotaReset,
    saveCheckpoint,
    listCheckpoints,
    deleteCheckpoint,
    savePlaylist,
    listPlaylists,
    saveSortResult,
    getPreferences,
    savePreferences,
    saveServiceLink,
    listServiceLinks,
  };
}

module.exports = {
  createSupabaseStore,
  defaultStore: createSupabaseStore(),
};
