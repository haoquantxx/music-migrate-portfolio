# Database Setup (Supabase Postgres)

By the end of this page, your `migrate` server saves the shared track cache and quota cooldowns in **Supabase Postgres**, and each signed-in person’s playlists, sort results, transfer history, checkpoints, and preferences in rows that only that person can read. If the Supabase keys are omitted, the server falls back to memory and local files.

Notice what is **not** stored in Postgres: Google, Spotify, and Apple user OAuth access/refresh tokens stay in server RAM. migrate account passwords are checked by Supabase Auth and are not written to these tables. The browser never receives Supabase tokens; the server keeps the session in `HttpOnly` cookies.

---

## 1. Create the Supabase project

Log in at [Supabase](https://supabase.com/dashboard) and click **New project**. The free plan is enough for local development and small deployments.

- Pick a project name (for example `migrate`) and generate a strong database password.
- Pick a region near most of your users (for global traffic, `us-east-1` works well; for local personal use, choose your closest region).
- Wait ~1–2 minutes until the project status is `ACTIVE_HEALTHY`.

> Free Supabase projects pause after 7 days without database activity. Normal traffic (cache lookups and history reads) keeps an active web deployment awake.

---

## 2. Understand and run the migration SQL

Open **SQL Editor → New query** and paste [supabase/schema.sql](../supabase/schema.sql). If this project already has the original four tables, paste [supabase/migrations/20261130120000_user_accounts.sql](../supabase/migrations/20261130120000_user_accounts.sql) instead. Both files are safe to run more than once.

### What belongs to one person

| Table | What it stores |
| :--- | :--- |
| `user_playlists` | Imported and sorted playlists |
| `sort_results` | Audit, suggestion, and apply summaries |
| `transfer_history` | Undo records |
| `migration_checkpoints` | Partial match progress |
| `user_preferences` | That listener’s sorting notes |
| `user_service_links` | Display name of a connected Spotify, YouTube, or Apple account. No tokens. |

Each of those tables has `user_id uuid references auth.users(id) on delete cascade` and indexes on `user_id`. Row Level Security is forced on. Policies are `to authenticated` and use `(select auth.uid()) = user_id`. Insert and update policies include `with check`, so a row cannot be reassigned to someone else. `anon` has no grants on these tables.

`user_id` is nullable on `transfer_history` and `migration_checkpoints` so older rows can stay in place. New signed-in writes always set it. A null `user_id` does not match `auth.uid()`, so those old rows stay invisible to signed-in people.

### What stays shared

`track_match_cache` and `spotify_quota_states` have no `user_id`. RLS is enabled and there are no policies for them. `anon` and `authenticated` are revoked. Only `SUPABASE_SECRET_KEY` can read the catalog cache. If one person already resolved a song, the next person can reuse that match without another Spotify search.

[supabase-store.js](../supabase-store.js) still hashes the browser’s `migrate_sid` before writing `session_id`. When someone is signed in, list and write calls also send `user_id`, and they send the person’s access token with the anon key when both are available so Postgres enforces the policy. The secret key remains the fallback for the shared cache.

---

## 3. Add the project URL and both keys to `.env`

In **Project Settings → API Keys**:

1. Copy the **Project URL** (`https://<project-ref>.supabase.co`).
2. Copy the **anon / publishable key** (`sb_publishable_...` or the legacy `anon` JWT). The Node server uses it to call Supabase Auth. It is not a browser key in this app.
3. Copy the **secret key** (`sb_secret_...`) or the legacy `service_role` key.

```env
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_ANON_KEY=sb_publishable_your_key_here
SUPABASE_SECRET_KEY=sb_secret_your_key_here
```

Keep all three in the server environment only. Do not commit `.env`, and do not send any of these values to the browser.

---

## 3b. Turn on email accounts and SMTP

Auth calls go from [auth.js](../auth.js) to Supabase Auth REST (`/auth/v1/signup`, `/token`, `/logout`, `/recover`, `/verify`, `/user`). The browser only talks to this Node server.

In the Supabase dashboard:

1. Open **Authentication → Sign In / Providers → Email**. Enable Email. Turn **Confirm email** on if you want a confirmation link before the first sign-in. Leave sign-ups open.
2. Set the password minimum to at least **8**. The server rejects shorter passwords before calling Supabase. The server also caps passwords at 72 characters, which is the length bcrypt will actually use.
3. Open **Authentication → URL Configuration**.
   - **Site URL**: your public origin, the same value as `APP_BASE_URL` (for local work, `http://127.0.0.1:8787`).
   - **Redirect URLs**: add `http://127.0.0.1:8787/auth.html` and `https://<your-domain>/auth.html`.
4. Open **Authentication → Emails → SMTP**. The built-in mailer is only for light testing and is rate-limited. For a public site, add your SMTP host, port, username, password, and sender address (for example Resend, Postmark, or Amazon SES).
5. Optional, recommended: edit the **Confirm signup** and **Reset password** templates so the link hits this server and the token never sits in the browser address bar.

Confirm signup:

```html
<a href="{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email">Confirm your email</a>
```

Reset password:

```html
<a href="{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery">Reset your password</a>
```

`{{ .SiteURL }}` must be the migrate origin, not the `supabase.co` host. The default Supabase confirmation link also works: the server sets `redirect_to` to `/auth.html`, and [auth-ui.js](../auth-ui.js) copies the hash into an httpOnly cookie and then removes it from the address bar.

Sign-up, sign-in, and password reset use the same generic messages whether or not the email is already registered. Auth routes are rate-limited per IP. Cookie-authenticated POST requests must send the `mm_csrf` cookie back in the `X-CSRF-Token` header.

### Guest mode

Someone can import a file, paste a list, audit, and smart-sort without an account. Those results stay in server memory. Saving them, connecting Spotify / YouTube / Apple Music, reading history, and migrating require a signed-in account. `POST /api/sort/apply` still previews the split for a guest and adds `prompt` telling them to sign up. `POST /api/transfer` returns `401` with `code: "AUTH_REQUIRED"`.

### Accounts the server exposes

| Route | Purpose |
| :--- | :--- |
| `GET /api/auth/session` | `{ user: { email } or null, csrfToken, guest }` |
| `POST /api/auth/signup` | Create an account. Confirmation email when Supabase requires it. |
| `POST /api/auth/signin` | Sets `mm_at` and `mm_rt` cookies. |
| `POST /api/auth/signout` | Revokes the Auth session and clears the cookies. |
| `POST /api/auth/forgot` | Sends the reset mail. |
| `GET /auth/confirm` | Verifies `token_hash` from the email. |
| `POST /api/auth/reset` | Sets a new password for the recovery session. |
| `POST /api/auth/refresh` | Rotates the access token from the refresh cookie. |
| `GET` / `PUT /api/preferences` | That person’s sorting notes. |
| `GET /api/library` | Titles of saved playlists. |

Cookies: `mm_at` and `mm_rt` are `HttpOnly; Secure; SameSite=Lax`. `mm_csrf` is readable by the page so it can be echoed in the header. `Secure` is always set. Current Chrome and Firefox accept that on `http://127.0.0.1`.

---

## 3c. What Remy and Kai need to integrate

The account pages are [auth.html](../auth.html), [auth.css](../auth.css), and [auth-ui.js](../auth-ui.js). They follow the ink-and-canvas direction from the workspace UI and do not edit that layout except for a small mount.

1. Keep this mount. Put `#mm-account-menu` in the top bar if the workspace chrome moves:

```html
<div id="mm-account-menu"></div>
<script src="/auth-ui.js" defer></script>
```

2. On every `POST`, `PUT`, `PATCH`, and `DELETE`, send header `X-CSRF-Token` with the `mm_csrf` cookie value. [app.js](../app.js) already does this in `api()`.
3. When a response has `code: "AUTH_REQUIRED"`, show its `error` text and link to `/auth.html?mode=signup`. Do not treat that 401 as a Spotify reconnect.
4. `GET /api/status` now includes `user` (`{ email }` or `null`), `guest`, and `savedServices` (labels only). `POST /api/sort/apply` includes `persisted`, `guest`, and `prompt`.
5. Do not read `mm_at` or `mm_rt`. Do not put Supabase keys or tokens in `localStorage`.
6. New pages: `/auth.html?mode=signup`, `signin`, `forgot`, and `reset`.

The server module is [auth.js](../auth.js). It is not a static file. A request for `/auth.js` returns 404.

### Header nuance: `sb_secret_...` vs. legacy JWT keys

Newer Supabase secret keys (`sb_secret_...`) are opaque keys, **not** JWTs. Per Supabase's API key documentation, sending a non-JWT key inside `Authorization: Bearer ...` can fail JWT verification. Look at how `rest()` in [supabase-store.js](../supabase-store.js) handles both seamlessly:

```js
const isJwtKey = key.split('.').length === 3;
headers: {
  apikey: key,
  ...(isJwtKey ? { Authorization: `Bearer ${key}` } : {}),
  ...
}
```

- Modern `sb_secret_...` key → sent on `apikey` only.
- Legacy 3-segment JWT `service_role` key → sent on both `apikey` and `Authorization: Bearer`.

---

## 4. How the Database Helpers Work (`supabase-store.js`)

Without installing `@supabase/supabase-js`, [supabase-store.js](../supabase-store.js) wraps Supabase's built-in **PostgREST** HTTP endpoints (`/rest/v1/<table>`):

| Function | Operation | Why it exists |
| :--- | :--- | :--- |
| `warmCache(map)` | `GET /track_match_cache?order=updated_at.desc&limit=800` | Preloads recent tracks into RAM on server boot |
| `getCachedEntry` / `upsertCacheEntry` | Read-through & `on_conflict=cache_key` upsert | Shares Deezer ISRC and Spotify matches globally across users |
| `recordTransfer` / `listTransfers` / `markRolledBack` | Session transfer & Undo audit log | Keeps rollback (`Undo`) buttons working even after server restarts |
| `loadQuotaStates` / `saveQuotaReset` | Persist `QUOTA_EXCEEDED` deadlines per `client_id` | Prevents server restarts from hammering Spotify during cooldown |
| `saveCheckpoint` / `listCheckpoints` / `deleteCheckpoint` | Save/resume interrupted matches (`429` mid-playlist) | Lets a signed-in person review already-matched songs without re-searching |
| `savePlaylist` / `listPlaylists` / `saveSortResult` | Persist imported playlists and sort summaries | Stores them with `user_id` so a later sign-in can reload that library |
| `getPreferences` / `savePreferences` | Read and write `user_preferences` | Keeps one listener’s notes off everyone else’s suggestions |
| `saveServiceLink` / `listServiceLinks` | Remember a connected service label | Stores the display name only. OAuth tokens stay in memory |

Every helper uses a `6000ms` timeout and catches network errors cleanly — if Postgres is unreachable or `.env` keys are blank, `migrate` drops back to RAM + `spotify-search-cache.json` without crashing.

---

## Check

1. **Test locally with automated mock-Postgres tests**:

```bash
npm test
```

[server.test.js](../server.test.js) still covers local fallback, both `sb_secret_...` and legacy JWT header modes, cache upserts, and guest import/sort. [auth.test.js](../auth.test.js) covers signup, sign-in, anonymous rejection of `/api/history`, cookie flags, and two users who cannot read each other’s rows.

2. **Test against your live Supabase project**:
   - Restart `npm start` cleanly.
   - Check `/api/status`:

```bash
curl -s http://127.0.0.1:8787/api/status | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.database)"
# Expected once .env has the URL and secret key:
# { configured: true, host: '<project-ref>.supabase.co', backend: 'supabase+local' }
```

**Next:** [04 · Multi-Format Imports, Smart Sync, Rollback & Deployment →](04-import-sync-rollback.md)
