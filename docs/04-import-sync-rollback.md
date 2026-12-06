# Imports, Smart Sync, Rollback & Deployment

By the end of this page, you will know how `migrate` imports offline library exports, prevents duplicate tracks, rolls back mistakes, and packages cleanly for Docker or cloud deployment.

---

## 1. Multi-Format Local File Imports (`FROM: Local CSV / JSON file(s)`)

Because many users want to organize or back up playlists exported from other tools without API lockouts, `parseImportedFiles()` in [catalog-utils.js](../catalog-utils.js) normalizes **five common formats** into one neutral track shape:

1. **JSON exports**: `{ playlistName, tracks }` or raw `[tracks]` arrays.
2. **Multi-playlist CSVs**: Files containing a `playlist` column (for example `sorted_tracks.csv`) automatically split comma-separated rows into separate playlist groups while skipping `unassigned` rows.
3. **Google Takeout (`music library songs.csv`)**: Combines split `Artist Name 1`, `Artist Name 2`, ... columns cleanly.
4. **Spotify / Exportify / Soundiiz CSVs**: Reads `Track Name`, `Artist Name(s)`, `Album Name`, `Duration (ms)`, `ISRC`, and `Spotify URI` (so re-imported Spotify URIs match with 0 API calls).
5. **Plain text / TSV lists**: One `"Title - Artist"` row per line (`#` comments ignored).

You can select **multiple files at once**, and **↓ Backup CSV** exports any loaded playlist cleanly with title, artist, album, duration, ISRC, source ID, and URI (`tracksToCsv()`).

---

## 2. Smart Sync & One-Click Rollback (`Undo`)

### Smart Sync (`POST /api/transfer`)

When **Smart sync** is checked:

1. Instead of always creating a duplicate playlist, `migrate` checks your destination account (Spotify `/me/playlists` or Apple Music `/v1/me/library/playlists`) for an owned playlist with the same title.
2. If found, it fetches existing items and skips tracks whose URI is already in the playlist — or returns `action: "skipped_existing"` cleanly without touching Spotify write endpoints.
3. When matching (`POST /api/match`), it also pre-checks that target playlist once to skip searching tracks already present there.

### Rollback (`POST /api/transfer/rollback`)

Every live transfer records a transaction (`tx_id`, `action`, `playlist_id`, `added_uris`):

- **Spotify `created` playlists**: Clicking **Undo** calls `DELETE /v1/playlists/{id}/followers` (Spotify's API mechanism for removing/unfollowing an owned playlist).
- **Spotify `updated` playlists**: Clicking **Undo** removes only the `added_uris` added in that transaction via Spotify's February 2026 endpoint `DELETE /v1/playlists/{id}/items` (`{ items: [{ uri }] }`) without touching tracks that were already there before Smart Sync ran.
- **Apple Music**: Undo is honestly disabled in the UI because Apple's public MusicKit API does not expose playlist deletion or track removal endpoints here.

---

## 3. Partial Checkpoints on Interruptions

If `POST /api/match` hits `429 QUOTA_EXCEEDED` after matching part of a playlist (for example track 140 of 200), the server:

1. Saves all 140 resolved tracks in `migration_checkpoints` (and caches each resolved song in `track_match_cache`).
2. Returns `{ partial: true, tracks: ... }` so the user can review and transfer those 140 tracks right away instead of losing progress.
3. Exposes saved checkpoints in `#saved-checkpoints` via `GET /api/checkpoints` so they can be reviewed cleanly after a page refresh or server restart.

---

## 4. Deploying Beyond `localhost` (`Dockerfile`)

When moving from `http://127.0.0.1:8787` to a public cloud host (Render, Fly.io, Railway, Cloud Run):

1. Look at the included [Dockerfile](../Dockerfile) and [.dockerignore](../.dockerignore):
   - `.dockerignore` prevents local secrets (`.env`, `*.p8`, `client_secret*.json`, `.local-playlist-preferences.md`) from ever entering the image.
   - `HOST=0.0.0.0` lets the container bind externally while local runs keep `HOST=127.0.0.1` cleanly.
2. In [server.js](../server.js), cookies automatically add `; Secure` when `APP_BASE_URL` uses `https://` or the reverse proxy passes `x-forwarded-proto: https`.
3. Update `APP_BASE_URL`, `GOOGLE_REDIRECT_URI`, and `SPOTIFY_REDIRECT_URI` in your host's environment variables AND add those HTTPS callback URLs in your Google Cloud / Spotify Developer Dashboards.
4. For public users beyond Spotify's 5-user Development Mode limit, instruct users to expand **Use your own Spotify Client ID** and paste their own PKCE Client ID unless your app qualifies for Spotify Extended Quota Mode.

---

## Check

Test local Docker packaging (if Docker is installed) or run the HTTP/import suite locally:

```bash
npm test
```

Verify Docker image syntax/build without committing secrets:

```bash
docker build -t migrate-app .
# Run locally with env file:
# docker run --rm -p 8787:8787 --env-file .env migrate-app
```
