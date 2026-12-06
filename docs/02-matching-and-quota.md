# Track Matching, ISRC & Surviving API Quotas

By the end of this page, you will understand why music migration apps burn through Spotify API quotas, why Spotify's Development Mode caps shared apps, and the concrete optimizations built into `migrate` to cut API calls and survive interruptions.

---

## The Problem: Search vs. Write Ratio & 2026 Spotify Limits

Two realities shape how music transfer apps have to be engineered:

1. **Searching is ~100× heavier than writing**: Adding tracks to a Spotify playlist (`POST /v1/playlists/{id}/items`) accepts up to **100 tracks in 1 HTTP call**. Resolving unknown songs via `GET /v1/search`, however, costs **1–3 HTTP calls per song**.
2. **February 2026 Spotify Development Mode rules**:
   - **Shared rolling quota (`429 QUOTA_EXCEEDED`)**: Heavy consecutive search bursts trigger a long per-Client-ID cooldown (`Retry-After` can be hours).
   - **5-user allowlist cap & batch removals**: Development Mode caps a Client ID at 5 allowlisted users, removes bulk track endpoints like `GET /tracks?ids=`, and requires 250,000+ monthly active users + business review for Extended Quota Mode.

If a server tracks rate limits in a single global variable, one exhausted Client ID stalls the entire server — and restarting after a crash re-searches every track from scratch.

---

## Six Defenses Built Into `migrate`

### 1. Clean Noisy Titles Before Searching (`catalog-utils.js`)

YouTube videos and imported lists often contain tags like `(Official Music Video)`, `[HD]`, `(feat. Artist)`, `【Official MV】`, or uploader suffixes like `LanaDelReyVEVO` / `Various Artists - Topic`.

`cleanSearchInputs()` removes noise while keeping real words inside song titles (for example, keeping *"Video"* in *"Video Games"*), and splits `"Artist - Song"` when the uploader field is generic:

```js
cleanSearchInputs({
  title: 'Video Games (Official Audio)',
  artist: 'LanaDelReyVEVO',
});
// -> { title: 'Video Games', artist: 'LanaDelRey', ... }
```

### 2. Neutral Matching + ISRC & Duration Scoring (`scoreCandidate`)

Instead of comparing Spotify, Apple, YouTube, and CSV rows differently everywhere, every source track is normalized into a neutral shape:

`{ id, videoId, uri, title, artist, album, durationMs, duration, isrc }`

`scoreCandidate(source, candidate)` scores results `0–100` into three clear buckets:

- **Exact (`100`)**: Exact **ISRC** (International Standard Recording Code — a unique global recording ID) match, **or** exact title + artist + duration within 5 seconds.
- **Confident (`82–99`)**: Strong title/artist match without contradicting duration (`<= 15s` boosts slightly).
- **Uncertain (`60–81`)** / **Missing (`< 60`)**: Held for manual review in the UI rather than blindly adding the wrong live version, sped-up edit, or remix (durations differing by `> 90s` subtract 30 points).

### 3. Zero-Call Direct URI Pass-Through

When a track already carries a `spotify:track:...` URI or `open.spotify.com/track/...` URL (for example when using `FROM: Spotify` with the AI organizer or re-importing an exported Spotify CSV), `spotifySearch()` immediately returns it as a `100` exact match with **zero calls** to Spotify `/v1/search`.

### 4. Public ISRC Pre-Enrichment (`deezerEnrichTrack`)

Before spending Spotify quota on fuzzy text searches, `deezerEnrichTrack()` queries Deezer's public unauthenticated `/search` endpoint gently (`140ms` spacing) and caches the result on disk and in Supabase.

If Deezer returns a high-confidence match (`score >= 82`) carrying an `isrc`, Spotify needs only a single exact lookup (`q=isrc:...`) instead of falling back through multiple text guesses. Users can also click **✧ Pre-tag ISRCs** (`POST /api/source/enrich`) to tag entire playlists without spending any Spotify quota.

### 5. Smart Sync Pre-Check *Before* Searching

When **Smart sync** is enabled, `POST /api/match` checks if a playlist of the same name already exists in the destination Spotify account (`buildExistingSpotifyTargetIndex()`).

- Reading up to 100 existing playlist tracks costs **1 API call**.
- Any source track already present in that destination playlist (matched by ISRC or normalized title/artist) reuses the existing `spotify:track:...` URI immediately with **zero search calls**.

### 6. Per-Client-ID Pacing Queue, Non-Sliding Deadlines & BYO Client ID

Look at how [server.js](../server.js) isolates traffic cleanly:

1. **Per-Client-ID quota state (`spotifyQuotaByClient`)**: Tracks cooldowns per Spotify Client ID instead of one global variable. If a deadline is already set (`quotaResetAt > Date.now()`), repeated 429s do **not** slide it forward.
2. **Serial pacing queue (`enqueueSpotifyRequest`)**: Serializes live Spotify API calls per Client ID with a `320ms` minimum spacing so multiple open tabs cannot fire parallel bursts into a 30-second rate limit.
3. **24-hour TTL on empty misses (`isSpotifyCacheEntryValid`)**: Positive matches stay cached in `track_match_cache`, while empty "not found" results expire after 24 hours so newly released tracks can be re-checked later.
4. **Bring Your Own Spotify Client ID (PKCE)**: Because OAuth PKCE requires **no client secret**, each user can expand **Use your own Spotify Client ID** in the UI to connect with their own Spotify Dashboard app ID — giving each user their own 5-user allowlist and isolated quota bucket.

---

## Check

Run the tests covering title cleanup, ISRC scoring, and 0-call URI pass-through matching:

```bash
npm test
```

Inspect these test cases in [server.test.js](../server.test.js):
- `cleanSearchInputs strips Topic/VEVO and video tags without stripping song words`
- `scoreCandidate uses ISRC exact fast-path and duration similarity adjustments`
- `extractSpotifyUri, CJK/feat cleanup, BYO Client ID, and 0-call URI pass-through work cleanly`

**Next:** [03 · Database Setup & Persistence (Supabase Postgres) →](03-database.md)
