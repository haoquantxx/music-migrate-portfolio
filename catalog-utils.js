/*
 * Catalog Normalization, Fuzzy Matching & File Import/Export Utilities (Node.js)
 *
 * Responsibility: Converts messy playlist entries from YouTube, Spotify, Apple Music,
 * CSV/JSON uploads, and plain text into a shared neutral track model, scores candidate
 * matches between source and destination catalogs, and exports playlists back to CSV.
 *
 * Role in app: Runs in Node.js (shared across server.js, smart-sorter.js, and unit tests).
 * Notice: app.js has a compact browser copy of some text-similarity helpers for UI ranking.
 *
 * Main flow:
 *   1. Extract direct Spotify/Apple URIs and parse/format song durations & ISRC codes.
 *   2. Clean noisy YouTube tags ("Official Video", "- Topic", "VEVO") via `cleanSearchInputs()` / `normalize()`.
 *   3. Score catalog candidates via `scoreCandidate()` using ISRC fast-paths, text similarity, and duration checks.
 *   4. Parse uploaded JSON/CSV/TSV/text files into neutral playlists via `parseImportedFiles()`.
 *   5. Serialize playlists back into RFC-style CSV downloads via `tracksToCsv()`.
 *
 * Prerequisite concepts: Regular expressions, Unicode normalization (NFD), Levenshtein edit distance,
 * ISRC recording codes, and quoted CSV parsing.
 */

// ─────────────────────────────────────────────
// Noise-stripping regex constants
// ─────────────────────────────────────────────

// Matches parenthetical/bracketed video noise (e.g., "Song (Official Music Video)" or "Track 【HD】")
const _VIDEO_TAG_RE =
  /(?:\s*[\(\[](?:official(?:\s+(?:music\s+)?video|\s+audio|\s+lyric\s+video|\s+mv)?|lyrics?(?:\s+video)?|audio|mv|pv|live(?:\s+at[^)\]]*)?|hd|4k|hq|topic|explicit|clean|remaster(?:ed)?(?:\s+\d{4})?)[\)\]]|\s*【[^】]*】)/gi;
// Matches featured-artist tags inside brackets (e.g., "Track (feat. Artist B)" or "Track [ft. Guest]") so search queries stay focused
const _FEAT_TAG_RE = /\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring)\s+[^)\]]+[\)\]]/gi;

// ─────────────────────────────────────────────
// URI, duration & ISRC parsers
// ─────────────────────────────────────────────

/**
 * Extracts a canonical `spotify:track:<id>` URI from either a raw URI or an `open.spotify.com/track/...` URL.
 *
 * @param {*} value - Input string (URI, web URL, or video ID).
 * @returns {string} Canonical Spotify track URI, or empty string if not a Spotify track link/URI.
 */
function extractSpotifyUri(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  // Matches canonical URI syntax (e.g., "spotify:track:4uLU6hMCjMI75M1A2tKUQC")
  const uriMatch = s.match(/spotify:track:([A-Za-z0-9]{10,40})/);
  if (uriMatch) return `spotify:track:${uriMatch[1]}`;
  // Matches web track URL (e.g., "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=abc")
  const urlMatch = s.match(/open\.spotify\.com\/track\/([A-Za-z0-9]{10,40})/i);
  if (urlMatch) return `spotify:track:${urlMatch[1]}`;
  return '';
}

/**
 * Extracts a canonical `apple:song:<id>` URI used internally for direct Apple Music track pass-through.
 *
 * @param {*} value - Input string containing an internal Apple song URI.
 * @returns {string} Canonical `apple:song:<id>` string, or empty string when absent.
 */
function extractAppleUri(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  // Matches internal Apple song identifiers (e.g., "apple:song:1234567890")
  const uriMatch = s.match(/apple:song:([A-Za-z0-9.-]+)/);
  if (uriMatch) return `apple:song:${uriMatch[1]}`;
  return '';
}

/**
 * Parses numbers or strings (`"3:45"`, `"225s"`, `"225000ms"`, `"180000"`) into song length in milliseconds.
 *
 * @param {*} value - Duration value in seconds, milliseconds, or `MM:SS` / `HH:MM:SS` clock string.
 * @param {boolean} [assumeMs=false] - True when CSV column headers already guarantee milliseconds (`duration_ms`).
 * @returns {number|null} Positive integer duration in ms, or null if empty/invalid.
 * Gotchas: When `assumeMs` is false, bare integers >= 10000 (or numeric inputs >= 1000) are guessed to be milliseconds.
 */
function parseDurationMs(value, assumeMs = false) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null;
    if (assumeMs) return Math.round(value);
    // Numbers under 1,000 (e.g., 214) are assumed to be seconds unless the column specified ms.
    return Math.round(value >= 1000 ? value : value * 1000);
  }
  const s = String(value).trim();
  if (!s) return null;
  // Matches explicit millisecond text (e.g., "185000 ms")
  if (/^\d+(?:\.\d+)?\s*ms$/i.test(s)) return Math.round(Number(s.replace(/ms$/i, '')));
  // Matches explicit seconds text (e.g., "185.5s")
  if (/^\d+(?:\.\d+)?\s*s$/i.test(s)) return Math.round(Number(s.replace(/s$/i, '')) * 1000);
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n <= 0) return null;
    if (assumeMs) return n;
    // Plain integers under 10,000s (~2.7 hours) without unit suffix are treated as seconds.
    return n >= 10000 ? n : n * 1000;
  }
  const parts = s.split(':');
  if ((parts.length === 2 || parts.length === 3) && parts.every((p) => /^\d+$/.test(p))) {
    const nums = parts.map(Number);
    const sec = parts.length === 2 ? nums[0] * 60 + nums[1] : nums[0] * 3600 + nums[1] * 60 + nums[2];
    return sec > 0 ? sec * 1000 : null;
  }
  return null;
}

/**
 * Formats millisecond song durations into human-readable `M:SS` or `H:MM:SS` strings.
 *
 * @param {*} ms - Duration in milliseconds.
 * @returns {string} Clock string (e.g., `"3:42"`), or empty string if non-positive/invalid.
 */
function formatDuration(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return '';
  const totalSec = Math.round(num / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Validates and canonicalizes an ISRC (International Standard Recording Code — a unique 12-character standard ID for one sound recording).
 *
 * @param {*} value - Raw ISRC string (hyphens/spaces allowed).
 * @returns {string} Uppercase 12-character ISRC (e.g. `"USRC17607839"`), or empty string if invalid.
 */
function normalizeIsrc(value) {
  const cleaned = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  // Standard ISRC format: 2-letter country + 3 alphanumeric registrant + 7 digits (e.g., "FRZ029100010")
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(cleaned) ? cleaned : '';
}

// ─────────────────────────────────────────────
// Text cleaning & similarity scoring
// ─────────────────────────────────────────────

/**
 * Cleans YouTube channel noise, bracketed video tags, and generic placeholders from track inputs before catalog search.
 *
 * @param {object} [source={}] - Raw track object `{ title, artist, isrc, durationMs, duration, uri, videoId, id }`.
 * @returns {{title: string, artist: string, isrc: string, durationMs: number|null, uri: string}} Cleaned search fields.
 * Gotchas: FIXME: When `artist` is missing and `title` contains `" - "`, this assumes `Artist - Title` order, which flips `title` and `artist` for tracks written as `Title - Artist`.
 */
function cleanSearchInputs(source = {}) {
  let title = String(source.title || '')
    .replace(_VIDEO_TAG_RE, ' ')
    .replace(_FEAT_TAG_RE, ' ')
    // Strip trailing pipe subtitles like " | Official Video" or " ｜ 4K"
    .replace(/\s+[|｜]\s+(?:official|mv|lyrics|4k|hd|full).*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  let artist = String(source.artist || '')
    // YouTube auto-generated Topic channels append "- Topic" and label channels append "VEVO" (e.g., "Adele - Topic")
    .replace(/\s*-\s*topic$/i, '')
    .replace(/(?:\s|-)*vevo$/i, '')
    .trim();
  // Discard useless placeholder uploader names so they do not pollute search queries.
  if (/^(?:various artists|unknown artist|youtube track|source track)$/i.test(artist)) artist = '';
  if (!artist && /\s+-\s+/.test(title)) {
    const idx = title.indexOf(' - ');
    const left = title.slice(0, idx).trim();
    const right = title.slice(idx + 3).trim();
    if (left && right) {
      artist = left;
      title = right;
    }
  }
  return {
    title: title || String(source.title || '').trim(),
    artist,
    isrc: normalizeIsrc(source.isrc),
    durationMs: parseDurationMs(source.durationMs ?? source.duration),
    uri: extractSpotifyUri(source.uri || source.videoId || source.id) || extractAppleUri(source.uri || source.videoId || source.id),
  };
}

/**
 * Normalizes a song title or artist name for accent-insensitive, punctuation-insensitive string comparison.
 *
 * @param {*} s - Raw string (handles Latin accents, CJK, Cyrillic, Arabic scripts via Unicode classes).
 * @returns {string} Lowercase normalized words separated by single spaces.
 */
function normalize(s) {
  return String(s || '')
    // NFD (Canonical Decomposition — separates accented letters like "é" into "e" + combining accent mark)
    .normalize('NFD')
    // Strip combining accent marks in Unicode block U+0300..U+036F (e.g., "Françoise" -> "Francoise")
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s*-\s*topic$/i, '')
    .replace(/(?:\s|-)*vevo$/i, '')
    .replace(_VIDEO_TAG_RE, ' ')
    .toLowerCase()
    // Keep any Unicode letter (\p{L}) or number (\p{N}) including Korean, Japanese, Chinese, Arabic, Cyrillic (e.g., "밤양갱!" -> "밤양갱")
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Computes similarity in [0, 1] combining Levenshtein edit distance (character edits between strings) and Dice word overlap.
 *
 * @param {string} left - Normalized left string.
 * @param {string} right - Normalized right string.
 * @returns {number} Similarity ratio between `0` (disjoint) and `1` (exact or complete word overlap).
 */
function textSimilarity(left, right) {
  if (!left || !right) return 0;
  if (left === right) return 1;
  // Convert via Array.from so multi-byte emoji or CJK surrogate pairs count as 1 character each.
  const a = Array.from(left);
  const b = Array.from(right);
  if (!a.length || !b.length) return 0;
  // Pattern: Dynamic programming row optimization for Levenshtein edit distance (O(|a|*|b|) time, O(|b|) space).
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  const edit = 1 - previous[b.length] / Math.max(a.length, b.length);
  const aTokens = new Set(left.split(' ').filter(Boolean));
  const bTokens = new Set(right.split(' ').filter(Boolean));
  // Dice coefficient (`2 * intersection / (|A| + |B|)`) recovers matches when words are reordered.
  const overlap =
    aTokens.size && bTokens.size
      ? (2 * [...aTokens].filter((token) => bTokens.has(token)).length) / (aTokens.size + bTokens.size)
      : 0;
  return Math.max(edit, overlap);
}

/**
 * Scores how well a source artist name matches a multi-artist target string (such as `"Daft Punk, Pharrell"`).
 *
 * @param {string} sourceArtist - Artist string from source track.
 * @param {string} targetArtists - Comma/semicolon/ampersand-delimited artists from catalog candidate.
 * @returns {number} Score in `[0, 1]`; `1` when any target artist equals or cleanly contains the source artist.
 */
function artistSimilarity(sourceArtist, targetArtists) {
  const source = normalize(sourceArtist);
  if (!source) return 0;
  const artists = String(targetArtists || '')
    .split(/[,;&]/)
    .map(normalize)
    .filter(Boolean);
  if (!artists.length) return 0;
  if (artists.some((artist) => artist === source || artist.includes(source) || source.includes(artist))) {
    return 1;
  }
  return Math.max(0, ...artists.map((artist) => textSimilarity(source, artist)));
}

// Minimum percentage score required for unattended auto-transfer; matches below 82 are held for human review.
const AUTO_MATCH_MIN_SCORE = 82;

/**
 * Scores one catalog candidate (`0–100`) against a source track using ISRC equality, weighted text similarity, and duration checks.
 *
 * @param {object} source - Normalized source track object.
 * @param {object} candidate - Catalog result object returned by Spotify, Apple Music, or Deezer.
 * @returns {{score: number, titleScore: number, artistScore: number, isrcMatch: boolean, durationDiffMs: number|null, matchQuality: string}} Detailed match score breakdown.
 * Gotchas: Returns `100` / `'exact'` immediately on matching ISRCs, even if localized track titles differ between catalogs.
 */
function scoreCandidate(source, candidate) {
  const srcIsrc = normalizeIsrc(source.isrc);
  const candIsrc = normalizeIsrc(candidate.isrc);
  const srcDurMs = parseDurationMs(source.durationMs ?? source.duration);
  const candDurMs = parseDurationMs(candidate.durationMs ?? candidate.duration);
  const durationDiffMs = srcDurMs && candDurMs ? Math.abs(srcDurMs - candDurMs) : null;

  // ISRC fast-path: exact recording identity beats title/artist heuristics across translated catalogs.
  if (srcIsrc && candIsrc && srcIsrc === candIsrc) {
    return {
      score: 100,
      titleScore: 1,
      artistScore: 1,
      isrcMatch: true,
      durationDiffMs,
      matchQuality: 'exact',
    };
  }

  const normSrcTitle = normalize(source.title);
  const normCandTitle = normalize(candidate.title);
  const titleSim = textSimilarity(normSrcTitle, normCandTitle);
  const cleanedSrc = cleanSearchInputs(source);
  const srcArtist = cleanedSrc.artist;
  const artistSim = srcArtist && normalize(candidate.artist) ? artistSimilarity(srcArtist, candidate.artist) : 0;

  // Weight title heavily (76%) vs artist (24%) so noisy YouTube channel uploaders don't bury exact title matches.
  let base = srcArtist && normalize(candidate.artist) ? titleSim * 0.76 + artistSim * 0.24 : titleSim;
  let points = Math.round(base * 100);

  // Duration sanity checks catch short previews, live cuts, or 1-hour extended remixes.
  if (durationDiffMs !== null) {
    if (durationDiffMs <= 5000) points += 7;
    else if (durationDiffMs <= 15000) points += 3;
    else if (durationDiffMs > 90000) points -= 30;
    else if (durationDiffMs > 45000) points -= 18;
  }

  points = Math.max(0, Math.min(100, points));
  const exact =
    titleSim === 1 &&
    (!srcArtist || artistSim === 1) &&
    (durationDiffMs === null || durationDiffMs <= 5000);
  if (exact) points = 100;

  // Bucket matches cleanly: exact / confident (>=82 auto-eligible) / uncertain (60..81 manual review) / missing (<60).
  const matchQuality = exact
    ? 'exact'
    : points >= AUTO_MATCH_MIN_SCORE
      ? 'confident'
      : points >= 60
        ? 'uncertain'
        : 'missing';

  return {
    score: points,
    titleScore: Number(titleSim.toFixed(3)),
    artistScore: Number(artistSim.toFixed(3)),
    isrcMatch: false,
    durationDiffMs,
    matchQuality,
  };
}

/**
 * Convenience wrapper returning only the numeric `0–100` score for sorting candidate arrays.
 *
 * @param {object} source - Source track object.
 * @param {object} candidate - Catalog candidate object.
 * @returns {number} Numeric match score from `0` to `100`.
 */
function score(source, candidate) {
  return scoreCandidate(source, candidate).score;
}

// ─────────────────────────────────────────────
// CSV parsing & neutral playlist import
// ─────────────────────────────────────────────

/**
 * Pattern: State-machine parser for RFC-4180 CSV or TSV text supporting quoted delimiters, escaped `""`, and multiline cells.
 *
 * @param {string} text - Raw delimited file contents.
 * @param {string} [delimiter=','] - Field separator character (`','` or `'\t'`).
 * @returns {Array<Array<string>>} Non-empty rows split into decoded string cells.
 */
function parseCsvRows(text, delimiter = ',') {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    // Escaped quote inside a quoted field (`"Song ""Remix"""` -> `Song "Remix"`)
    if (ch === '"' && quoted && text[i + 1] === '"') {
      cell += '"';
      i++;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (ch === delimiter && !quoted) {
      row.push(cell);
      cell = '';
    } else if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    if (row.some((v) => v !== '')) rows.push(row);
  }
  return rows;
}

/**
 * Builds one standardized track record matching the neutral schema used across sources, sorters, and DB persistence.
 *
 * @param {object} [raw={}] - Arbitrary input row from CSV, JSON, or manual line parser.
 * @param {number} [index=0] - Zero-based fallback track position.
 * @returns {object} Normalized neutral track object with bounded field lengths.
 */
function normalizeNeutralTrack(raw = {}, index = 0) {
  const hasExplicitMs = raw.durationMs !== null && raw.durationMs !== undefined && raw.durationMs !== '';
  const durationMs = hasExplicitMs
    ? parseDurationMs(raw.durationMs, Boolean(raw.assumeDurationMs))
    : parseDurationMs(raw.duration_ms, true) ?? parseDurationMs(raw.duration, false);
  // Clamp metadata strings so malformed or huge CSV cells do not bloat JSON payloads or DB columns.
  const title = String(raw.title || '').trim().slice(0, 300);
  const artist = String(raw.artist || '').trim().slice(0, 200);
  const uri = extractSpotifyUri(raw.uri || raw.videoId || raw.id) || extractAppleUri(raw.uri || raw.videoId || raw.id);
  const vid = String(raw.videoId || raw.id || uri || `file_${index + 1}`).trim().slice(0, 120);
  return {
    id: vid,
    videoId: vid,
    uri,
    title,
    artist,
    album: String(raw.album || '').trim().slice(0, 200),
    duration: String(raw.durationStr || formatDuration(durationMs)).trim(),
    durationMs,
    isrc: normalizeIsrc(raw.isrc),
    genre: String(raw.genre || '').trim().slice(0, 80),
    emotion: String(raw.emotion || '').trim().slice(0, 60),
    language: String(raw.language || '').trim().slice(0, 60),
    country: String(raw.country || '').trim().slice(0, 80),
    position: index,
  };
}

/**
 * Turns a file path (`"playlists/csv/French_Chanson_playlist.csv"`) into a clean fallback playlist title (`"French Chanson"`).
 *
 * @param {string} filename - Uploaded filename or path.
 * @returns {string} Readable playlist title.
 */
function stemName(filename) {
  return String(filename || 'Imported playlist')
    // Strip folder prefixes (`C:\dir\name.csv` -> `name.csv`)
    .replace(/^.*[/\\]/, '')
    // Strip known extensions (`.csv`, `.json`, `.txt`, `.tsv`)
    .replace(/\.(csv|json|txt|tsv)$/i, '')
    .replace(/_playlist$/i, '')
    .replace(/_/g, ' ')
    .trim() || 'Imported playlist';
}

/**
 * Parse local CSV, JSON, or TSV/text playlist files into one or more neutral playlists.
 * Handles:
 *  - Playlist JSON (`{ playlistName, tracks }`) or array JSON (`[tracks]`)
 *  - Multi-playlist CSVs (`playlists/csv/*.csv` and `sorted_tracks.csv` with `playlist` column)
 *  - Google Takeout `music library songs.csv` (`Video ID, Song Title, Album Title, Artist Name 1..19`)
 *  - Standard Spotify / Soundiiz / Exportify CSV (`Track Name, Artist Name(s), Album Name, Duration (ms), ISRC`)
 *  - Plain `Title - Artist` text lines
 *
 * @param {Array<{name: string, content: string}>} [files=[]] - Uploaded file descriptors `{ name, content }`.
 * @returns {Array<{title: string, tracks: Array<object>}>} Parsed playlists ready for workspace storage.
 * Gotchas: Throws if a JSON file fails parsing and caps parsed rows at 10,000 per playlist to bound memory.
 */
function parseImportedFiles(files = []) {
  const MAX_TRACKS_PER_PLAYLIST = 10000;
  const playlists = [];
  for (const file of files) {
    const name = String(file?.name || 'playlist.csv');
    // Strip UTF-8 BOM (Byte Order Mark \uFEFF often added by Excel) so column header checks match cleanly.
    const content = String(file?.content || '').replace(/^\uFEFF/, '');
    if (!content.trim()) continue;

    if (name.toLowerCase().endsWith('.json') || content.trim().startsWith('{') || content.trim().startsWith('[')) {
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw new Error(`Could not parse JSON file "${name}".`);
      }
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tracks) ? parsed.tracks : [];
      const title = (!Array.isArray(parsed) && parsed?.playlistName) || stemName(name);
      const tracks = list
        .map((item, idx) =>
          normalizeNeutralTrack(
            {
              videoId: item.videoId || item.id || item.origVideoId,
              uri: item.uri || item.spotifyUri || item.url,
              title: item.title || item.name || item.trackName,
              artist: Array.isArray(item.artists) ? item.artists.join(', ') : item.artists || item.artist || item.artistName,
              album: item.album || item.albumName,
              durationMs: item.durationMs ?? item.duration_ms ?? item.duration,
              durationStr: typeof item.duration === 'string' ? item.duration : '',
              isrc: item.isrc,
              genre: item.genre,
              emotion: item.emotion,
              language: item.language,
              country: item.country,
            },
            idx
          )
        )
        .filter((t) => t.title)
        .slice(0, MAX_TRACKS_PER_PLAYLIST);
      if (tracks.length) playlists.push({ title, tracks });
      continue;
    }

    const firstLine = content.split(/\r?\n/, 1)[0] || '';
    const isDelimited = firstLine.includes('\t') || firstLine.includes(',');
    if (isDelimited) {
      const delimiter = firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',';
      const rows = parseCsvRows(content, delimiter);
      if (rows.length >= 2) {
        const header = rows[0].map((h) => h.trim().toLowerCase());
        /** Looks up the first matching column index across common header aliases. @param {...string} names @returns {number} */
        const findCol = (...names) => header.findIndex((h) => names.includes(h));
        const titleIdx = findCol('title', 'song title', 'track', 'track name', 'song', 'song name', 'name');
        const artistIdx = findCol('artists', 'artist', 'artist name', 'artist name(s)', 'singer');
        // Google Takeout splits collaborations across "Artist Name 1", "Artist Name 2", ..., "Artist Name 19".
        const multiArtistIdxs = header
          .map((h, i) => (/^artist name \d+$/.test(h) ? i : -1))
          .filter((i) => i >= 0);
        const albumIdx = findCol('album', 'album name', 'album title');
        const durMsIdx = findCol('duration_ms', 'duration (ms)', 'durationms', 'track duration (ms)');
        const durIdx = findCol('duration', 'length', 'time');
        const isrcIdx = findCol('isrc');
        const idIdx = findCol('videoid', 'video id', 'id');
        const uriIdx = findCol('spotify uri', 'track uri', 'uri', 'url', 'spotify url');
        const playlistIdx = findCol('playlist', 'playlists', 'playlist name');
        const genreIdx = findCol('genre');
        const emotionIdx = findCol('emotion', 'mood');
        const langIdx = findCol('language', 'vocal language', 'sung language', 'sung_language');
        const countryIdx = findCol('country', 'artist country', 'artist_country', 'region');

        if (titleIdx >= 0) {
          const grouped = new Map();
          const defaultTitle = stemName(name);
          for (let r = 1; r < rows.length; r++) {
            const cols = rows[r];
            const title = (cols[titleIdx] || '').trim();
            if (!title) continue;
            let artist = artistIdx >= 0 ? (cols[artistIdx] || '').trim() : '';
            if (!artist && multiArtistIdxs.length) {
              artist = multiArtistIdxs.map((i) => (cols[i] || '').trim()).filter(Boolean).join(', ');
            }
            const track = normalizeNeutralTrack(
              {
                videoId: idIdx >= 0 ? cols[idIdx] : uriIdx >= 0 ? cols[uriIdx] : '',
                uri: uriIdx >= 0 ? cols[uriIdx] : idIdx >= 0 ? cols[idIdx] : '',
                title,
                artist,
                album: albumIdx >= 0 ? cols[albumIdx] : '',
                durationMs: durMsIdx >= 0 ? cols[durMsIdx] : durIdx >= 0 ? cols[durIdx] : null,
                assumeDurationMs: durMsIdx >= 0,
                durationStr: durIdx >= 0 ? cols[durIdx] : '',
                isrc: isrcIdx >= 0 ? cols[isrcIdx] : '',
                genre: genreIdx >= 0 ? cols[genreIdx] : '',
                emotion: emotionIdx >= 0 ? cols[emotionIdx] : '',
                language: langIdx >= 0 ? cols[langIdx] : '',
                country: countryIdx >= 0 ? cols[countryIdx] : '',
              },
              r - 1
            );
            const rawPls = playlistIdx >= 0 ? (cols[playlistIdx] || '').split(',').map((s) => s.trim()).filter(Boolean) : [];
            const targetNames = rawPls.length
              ? rawPls.filter((p) => {
                  const low = p.toLowerCase();
                  return low !== 'unassigned' && !low.startsWith('duplicate');
                })
              : [defaultTitle];
            if (!targetNames.length) continue;
            for (const pName of targetNames) {
              if (!grouped.has(pName)) grouped.set(pName, []);
              grouped.get(pName).push({ ...track, position: grouped.get(pName).length });
            }
          }
          // Single-playlist file shouldn't multiply unnecessarily when playlist column is identical across rows
          if (grouped.size === 1 && playlistIdx >= 0) {
            const [onlyKey, onlyTracks] = [...grouped.entries()][0];
            playlists.push({
              title: grouped.size === 1 && name.toLowerCase().includes('_playlist') ? defaultTitle : onlyKey,
              tracks: onlyTracks.slice(0, MAX_TRACKS_PER_PLAYLIST),
            });
          } else {
            for (const [pName, pTracks] of grouped.entries()) {
              if (pTracks.length) playlists.push({ title: pName.replace(/_/g, ' '), tracks: pTracks.slice(0, MAX_TRACKS_PER_PLAYLIST) });
            }
          }
          continue;
        }
      }
    }

    // Fallback plain "Title - Artist" text format
    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    const fallbackTracks = lines
      .map((line, idx) => {
        // Split on tab or spaced hyphen/en-dash/em-dash (e.g., "Le temps de l'amour - Françoise Hardy")
        const parts = line.split(/\t|\s+[–—-]\s+/);
        return normalizeNeutralTrack({ title: parts[0], artist: parts.slice(1).join(' - ') }, idx);
      })
      .filter((t) => t.title)
      .slice(0, MAX_TRACKS_PER_PLAYLIST);
    if (fallbackTracks.length) playlists.push({ title: stemName(name), tracks: fallbackTracks });
  }
  return playlists;
}

// ─────────────────────────────────────────────
// CSV serialization & module exports
// ─────────────────────────────────────────────

/**
 * Escapes one cell value for safe CSV export by doubling embedded double quotes.
 *
 * @param {*} value - Cell content to serialize.
 * @returns {string} Quoted CSV cell string.
 */
function csvEscape(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

/**
 * Serializes a playlist's tracks to CRLF-delimited CSV, adding sorting tag columns when any track carries them.
 *
 * @param {string} playlistTitle - Playlist title written into every row's first column.
 * @param {Array<object>} [tracks=[]] - Array of normalized track objects.
 * @returns {string} Complete CSV file string with `\r\n` line endings for Excel compatibility.
 */
function tracksToCsv(playlistTitle, tracks = []) {
  const hasMeta = tracks.some((t) => t.genre || t.emotion || t.language || t.country);
  const header = ['Playlist', 'Title', 'Artist', 'Album', 'Duration', 'Duration Ms', 'ISRC', 'Source ID', 'URI'];
  if (hasMeta) header.push('Country', 'Genre', 'Emotion', 'Language');
  const rows = [header];
  for (const t of tracks) {
    const row = [
      playlistTitle || '',
      t.title || '',
      t.artist || '',
      t.album || '',
      t.duration || formatDuration(t.durationMs) || '',
      t.durationMs || '',
      t.isrc || '',
      t.videoId || t.id || '',
      t.uri || '',
    ];
    if (hasMeta) row.push(t.country || '', t.genre || '', t.emotion || '', t.language || '');
    rows.push(row);
  }
  return rows.map((r) => r.map(csvEscape).join(',')).join('\r\n');
}

module.exports = {
  parseDurationMs,
  formatDuration,
  normalizeIsrc,
  extractSpotifyUri,
  extractAppleUri,
  cleanSearchInputs,
  normalize,
  textSimilarity,
  artistSimilarity,
  AUTO_MATCH_MIN_SCORE,
  scoreCandidate,
  score,
  parseCsvRows,
  parseImportedFiles,
  tracksToCsv,
};
