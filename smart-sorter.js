/*
 * Rule-Based Music Classifier, Vibe Auditor & Smart Playlist Splitter (Node.js)
 *
 * Responsibility: Classifies tracks into canonical single-valued `genre`, `emotion`,
 * `language`, and `country` metadata, audits playlists for vibe/language/country clashes,
 * non-songs, and duplicate uploads, and enforces guardrails on LLM-generated playlists.
 *
 * Role in app: Runs in Node.js (loaded by `server.js` and `ai-provider.js`). Gives every
 * listener deterministic sorting/auditing with 0 API keys, and double-checks any Hybrid AI plan.
 *
 * Main flow:
 *   1. Load shared rules from `taxonomy.json` and build case-insensitive lookup Maps/Sets.
 *   2. Canonicalize artist/title text (`canonicalSongKey()`) for cross-upload duplicate detection.
 *   3. Classify each track (`classifyTrack()`): non-song check -> genre -> script language -> emotion -> strict country rule.
 *   4. Audit whole playlists (`auditPlaylist()`): regional scope check, vibe-family coherence, and split suggestions.
 *   5. Build built-in plans (`buildSmartPlaylistPlan()`) or sanitize Hybrid LLM plans (`validateAndEnrichPlan()`).
 *
 * Prerequisite concepts: Unicode normalization (NFKD/NFKC), Unicode script blocks, Sets/Maps,
 * regular expressions, non-obvious sorting domain rules (artist origin vs. vocal language).
 */
/**
 * Universal, rule-based music classifier, anti-mistake vibe auditor, and zero-key
 * Smart Playlist Organizer backed by taxonomy.json.
 *
 * Designed to prevent common sorting bugs for ANY listener:
 *   - Catch-all mixed vibe dumps (e.g. Afrobeats mixed with Bossa Nova, Rock, Reggae)
 *   - Decorative country/mood prefixes on genres ("Brazilian Phunk" -> "Phonk", "Russian Pop" -> "Pop")
 *   - Vocal language mismatches inside country/language playlists (artist origin != singing language)
 *   - Non-song DJ sets / Boiler Room videos / tutorials / interviews sneaking into playlists
 *   - Duplicate tracks across alternate uploads
 */

// ─────────────────────────────────────────────
// Taxonomy loading & rule tables
// ─────────────────────────────────────────────

const fs = require('node:fs');
const path = require('node:path');
const { cleanSearchInputs, parseDurationMs } = require('./catalog-utils');

const TAXONOMY_PATH = path.join(__dirname, 'taxonomy.json');
const taxonomy = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf8'));

// Build case-insensitive Map/Set structures once at module startup so auditing 1,000+ tracks stays fast.
const DIRECT_GENRE_CI = new Map(
  Object.entries(taxonomy.direct_genre_map || {}).map(([k, v]) => [k.toLowerCase(), v])
);
const KEEP_EXCEPTIONS = new Set(taxonomy.genre_keep_exceptions || []);
const BROAD_COUNTRY_BAN = new Set((taxonomy.broad_country_banlist || []).map((c) => c.toLowerCase()));
const GENRE_FAMILY_CI = new Map(
  Object.entries(taxonomy.genre_families || {}).map(([k, v]) => [k.toLowerCase(), v])
);
const PREFIX_RES = (taxonomy.country_prefix_patterns || []).map((pat) => new RegExp(pat, 'i'));

const GENRE_BUCKET_BY_GENRE = new Map();
const CANONICAL_GENRE_CI = new Map();
const BUCKET_BY_SLUG = new Map((taxonomy.vibe_buckets || []).map((b) => [b.slug, b]));
for (const key of Object.keys(taxonomy.genre_families || {})) {
  CANONICAL_GENRE_CI.set(key.toLowerCase(), key);
}
for (const val of Object.values(taxonomy.direct_genre_map || {})) {
  CANONICAL_GENRE_CI.set(String(val).toLowerCase(), val);
}
for (const bucket of taxonomy.vibe_buckets || []) {
  for (const genre of bucket.genres || []) {
    GENRE_BUCKET_BY_GENRE.set(genre.toLowerCase(), bucket);
    CANONICAL_GENRE_CI.set(genre.toLowerCase(), genre);
  }
}

const PARENT_BUCKET_FALLBACK = new Map([
  ['german_industrial_metal', 'hard_rock_metal'],
  ['american_psycho_numetal', 'hard_rock_metal'],
  ['nordic_shaman_folk', 'hard_rock_metal'],
  ['medieval_ritual_folk', 'folk_acoustic_classics'],
  ['fashionable', 'electropop_dance'],
  ['hyperpop_avant_club', 'electropop_dance'],
  ['synthpop_synthwave', 'electropop_dance'],
  ['tropical_house', 'festival_edm'],
  ['melodic_organic_house', 'festival_edm'],
  ['reggae_dub', 'chill_indie_altrnb'],
  ['latin_urban', 'pop_hits'],
  ['electro_swing', 'vocal_jazz_chanson'],
]);

const FAMILY_DEFAULT_BUCKET = new Map([
  ['afro_groove', 'afrobeats'],
  ['brazil_acoustic', 'brazilian_bossa_mpb'],
  ['reggae_dub', 'reggae_dub'],
  ['swing_retro', 'vocal_jazz_chanson'],
  ['cinematic_classical', 'cinematic_scores'],
  ['electronic_hard', 'techno_acid'],
  ['electronic_festival', 'festival_edm'],
  ['electronic_groove', 'electropop_dance'],
  ['metal', 'hard_rock_metal'],
  ['rock', 'alt_indie_rock'],
  ['post_punk_dark', 'post_punk_darkwave'],
  ['rap_urban', 'hip_hop_rap_trap'],
  ['rap_pop', 'hip_hop_rap_trap'],
  ['comedy_novelty', 'comedy_novelty'],
  ['lofi_chill', 'chill_indie_altrnb'],
  ['folk_acoustic', 'folk_acoustic_classics'],
  ['folk_medieval', 'medieval_ritual_folk'],
  ['folk_ritual', 'nordic_shaman_folk'],
  ['hyper_synth', 'synthpop_synthwave'],
  ['retro_euro', 'eurodisco_80s'],
  ['electropop_dance', 'electropop_dance'],
  ['club_fashion', 'fashionable'],
  ['phonk_baile', 'phonk'],
  ['latin_urban', 'latin_urban'],
  ['chanson_estrada', 'vocal_jazz_chanson'],
  ['turbo_folk', 'folk_acoustic_classics'],
  ['pop', 'pop_hits'],
]);

const EMOTION_SORT_RANK = new Map(
  ['Euphoric', 'Playful', 'Energetic', 'Empowering', 'Atmospheric', 'Romantic', 'Chill', 'Nostalgic', 'Devotional', 'Informative', 'Dark', 'Aggressive', 'Melancholic', 'Unknown']
    .map((emo, i) => [emo.toLowerCase(), i])
);

/** Resolves any canonical genre (or its broader genre family) to a `vibe_buckets` entry so tail subgenres are not orphaned. */
function resolveVibeBucketForGenre(genre) {
  const g = String(genre || '').trim().toLowerCase();
  if (!g || g === 'unknown') return null;
  if (GENRE_BUCKET_BY_GENRE.has(g)) return GENRE_BUCKET_BY_GENRE.get(g);
  const fam = GENRE_FAMILY_CI.get(g);
  return fam && FAMILY_DEFAULT_BUCKET.has(fam) ? BUCKET_BY_SLUG.get(FAMILY_DEFAULT_BUCKET.get(fam)) || null : null;
}

// Ordered specificity table: subgenres & distinctive artists appear BEFORE broad parents (e.g. Phonk / Electro-Swing before House / Pop).
const GENRE_RULES = [
  ['Phonk', ['phonk', 'phunk', 'montagem', 'automotivo', 'ultra slowed', 'drift phonk']],
  ['Baile Funk', ['baile funk', 'funk carioca', 'mc fioti', 'mc kevinho', 'pedro sampaio']],
  ['Afrobeats', ['afrobeats', 'afropop', 'afrobeat', 'amapiano', 'burna boy', 'rema', 'ckay', 'spinall', 'amaarae', 'wizkid', 'asake', 'tems', 'kabza de small']],
  ['Bossa Nova', ['bossa nova', 'tom jobim', 'antonio carlos jobim', 'joao gilberto', 'joão gilberto', 'garota de ipanema', 'stan getz']],
  ['MPB', ['mpb', 'musica popular brasileira', 'caetano veloso', 'jorge ben', 'rodrigo amarante', 'duda beat', 'chico buarque', 'elis regina']],
  ['Reggae', ['reggae', 'bob marley', 'peter tosh', 'brushy one string', 'tiken jah fakoly', 'damian marley', 'dub']],
  ['Electro-Swing', ['electro-swing', 'electro swing', 'caravan palace', 'parov stelar', 'big bad voodoo daddy', 'wolfgang lohr']],
  ['Instrumental Score', ['instrumental score', 'film score', 'soundtrack', 'hans zimmer', 'ramin djawadi', 'yanni', 'carolina eyck', 'ludovico einaudi', 'max richter', 'trevor jones']],
  ['Lo-Fi', ['lo-fi', 'lofi', 'chillhop', 'beats to relax', 'study beats']],
  ['Acid', ['acid techno', 'acid house', 'acid arab', 'acid blood', '303', 'acid']],
  ['Tropical House', ['tropical house', 'kygo', 'robin schulz', 'lost frequencies', 'felix jaehn', 'sam feldt', 'matoma', 'jonas blue', 'super-hi']],
  ['Melodic Techno', ['melodic techno', 'afterlife', 'anyma', 'artbat', 'argy', 'korolova']],
  ['Melodic House', ['melodic house', 'organic house', 'deep house', 'monolink', 'rüfüs', 'rufus du sol', 'flume', 'parra for cuva', 'vicetone', 'goldfish']],
  ['Hardstyle', ['hardstyle', 'rawstyle', 'frenchcore', 'uptempo', 'sub zero project', 'brennan heart', 'headhunterz', 'darren styles', 'dr. peacock', 'jebroer']],
  ['Hardbass', ['hardbass', 'russian village boys', 'gspd', 'xs project', 'dj blyatman']],
  ['Techno', ['hard techno', 'hardtechno', 'hardtekk', 'tekkno', 'techno', 'schranz', 'brutalismus', 'klangkuenstler', 'i hate models', 'nico moreno', 'fantasm', 'vieze asbak']],
  ['Psytrance', ['psytrance', 'psy-trance', 'vini vici', 'infected mushroom', 'mandragora', 'ghost rider']],
  ['Dubstep', ['dubstep', 'skrillex', 'zeds dead', 'excision', 'kayzo']],
  ['Drum and Bass', ['drum and bass', 'drum & bass', 'dnb', 'liquid dnb', 'pendulum', 'kenya grace']],
  ['Big Room', ['big room', 'festival edm', 'hardwell', 'blasterjaxx', 'kshmr', 'ummet ozcan', 'dimitri vegas', 'timmy trumpet', 'martin garrix', 'tiësto']],
  ['Eurodisco', ['eurodisco', 'italo disco', 'modern talking', 'boney m', 'c.c. catch', 'ricchi e poveri', 'bad boys blue', 'al bano']],
  ['Eurodance', ['eurodance', "gigi d'agostino", 'basshunter', 'eiffel 65', 'haddaway', 'sash!']],
  ['House', ['french house', 'tech house', 'polo & pan', 'fatboy slim', 'mall grab', 'disclosure', 'fred again', 'house']],
  ['Synthwave', ['synthwave', 'retrowave', 'outrun', 'kavinsky', 'carpenter brut', 'sovietwave']],
  ['Darkwave', ['darkwave', 'coldwave', 'cold wave', 'boy harsher', 'she past away', 'mareux', 'mr.kitty', 'plenka']],
  ['Post-Punk', ['post-punk', 'post punk', 'molchat doma', 'kino', 'кино', 'joy division', 'sadsvit', 'vtoroi ka', 'буерак']],
  ['Club-Fashion', ['club-fashion', 'fashionable', 'mall grab', 'crystal castles', 'little dark age', 'mcr-t', 'miss bashful', 'falkor return', 'miss kittin', 'ikkimel']],
  ['Synth-Pop', ['synth-pop', 'synthpop', 'depeche mode', 'new order', 'mgmt']],
  ['Hyperpop', ['hyperpop', '100 gecs', 'sophie', 'horsegiirl', 'elyotto', 'alice gas', 'kim petras', 'dorian electra']],
  ['Electropop', ['electropop', 'dance-pop', 'charli xcx', 'lady gaga', 'troye sivan', 'caroline polachek']],
  ['Cloud Rap', ['cloud rap', 'bladee', 'yung lean', 'ecco2k']],
  ['Emo Rap', ['emo rap', 'lil peep', 'xxxtentacion', 'juice wrld', '$uicideboy$']],
  ['Alt-R&B', ['alt-r&b', 'alternative r&b', 'frank ocean', 'the neighbourhood', 'chase atlantic', 'joji']],
  ['Indie Pop', ['indie pop', 'bedroom pop', 'aurora', 'lana del rey', 'billie eilish']],
  ['Dream Pop', ['dream pop', 'beach house', 'alvvays', 'cocteau twins']],
  ['Industrial Metal', ['industrial metal', 'neue deutsche härte', 'rammstein', 'eisbrecher', 'lindemann']],
  ['Power Metal', ['power metal', 'powerwolf', 'sabaton', 'blind guardian', 'dragonforce', 'wind rose']],
  ['Folk Metal', ['folk metal', 'viking metal', 'eluveitie', 'korpiklaani', 'tyr', 'finntroll', 'skálmöld', 'turisas', 'the hu']],
  ['Nu-Metal', ['nu-metal', 'nu metal', 'slipknot', 'korn', 'marilyn manson', 'system of a down', 'linkin park']],
  ['Ritual Folk', ['ritual folk', 'shaman folk', 'pagan folk', 'heilung', 'skald', 'wardruna', 'danheim']],
  ['Medieval Folk', ['medieval folk', 'bardcore', 'tavern', 'faun', 'alestorm']],
  ['Folk Rock', ['folk rock', 'protest folk', 'bob dylan', 'joan baez', 'leonard cohen', 'mamas & the papas', 'mamas and the papas']],
  ['Hard Rock', ['hard rock', 'black sabbath', 'ac/dc', 'led zeppelin', 'aerosmith', 'deep purple', 'ghost', 'bon jovi']],
  ['Pop-Punk', ['pop-punk', 'pop punk', 'blink-182', 'sum 41', 'my chemical romance']],
  ['Alternative Rock', ['alternative rock', 'alt-rock', 'grunge', 'radiohead', 'nirvana', 'fontaines d.c.', 'arctic monkeys']],
  ['Vocal Jazz', ['vocal jazz', 'crooner', 'frank sinatra', 'ella fitzgerald', 'the ink spots', 'bing crosby', 'nat king cole', 'cab calloway']],
  ['Chanson', ['chanson', 'estrada', 'charles aznavour', 'jacques brel', 'edith piaf', 'édith piaf', 'joe dassin', 'dalida', 'françoise hardy', 'francoise hardy', 'france gall', 'sylvie vartan', 'yves montand', 'georges brassens', 'serge gainsbourg']],
  ['Turbo-Folk', ['turbo-folk', 'turbo folk', 'azis', 'ceca', 'neda ukraden', 'tanja savic']],
  ['Comedy Rap', ['comedy rap', 'bbno$', 'yung gravy', 'lonely island']],
  ['Pop Rap', ['pop rap', 'oliver tree', 'pitbull', 'flo rida']],
  ['Trap', ['trap', 'playboi carti', 'travis scott', '21 savage', 'higher brothers', 'apashe']],
  ['Hip-Hop', ['hip-hop', 'hip hop', 'rap', 'drill', 'deutschrap', 'eminem', 'dr. dre', 'die antwoord', 'princess nokia']],
  ['Reggaeton', ['reggaeton', 'urbano', 'daddy yankee', 'bad bunny', 'don omar']],
  ['Country', ['country', 'johnny cash', 'marty robbins', 'dolly parton', 'john denver']],
  ['Comedy', ['parody', 'meme', 'comedy', 'tommy cash', 'little big']],
  ['Pop', ['madonna', 'katy perry', 'dua lipa', 'taylor swift', 'beyoncé', 'beyonce', 'shakira', 'britney spears', 'rihanna', 'bruno mars', 'ed sheeran']],
];

const EMOTION_KEYWORDS = [
  ['Aggressive', ['phonk', 'baile funk', 'hardstyle', 'hardbass', 'industrial metal', 'power metal', 'folk metal', 'nu-metal', 'gangsta', 'drill', 'trap', 'acid']],
  ['Melancholic', ['post-punk', 'darkwave', 'emo rap', 'sad', 'hurt', 'broken', 'alone', 'cry', 'goodbye', 'tear']],
  ['Euphoric', ['big room', 'tropical house', 'eurodance', 'edm', 'euphoric', 'sun', 'holiday']],
  ['Atmospheric', ['melodic techno', 'melodic house', 'organic house', 'dream pop', 'synthwave', 'instrumental score', 'ambient', 'slowed']],
  ['Playful', ['comedy', 'comedy rap', 'electro-swing']],
  ['Nostalgic', ['vocal jazz', 'chanson', 'estrada', 'eurodisco', 'folk rock', 'country']],
  ['Romantic', ['ballad', 'love', 'amour', 'amor']],
  ['Chill', ['indie pop', 'alt-r&b', 'lo-fi', 'bossa nova', 'mpb', 'afrobeats', 'reggae']],
  ['Energetic', ['techno', 'house', 'electropop', 'pop-punk', 'hard rock', 'rock', 'hip-hop', 'rap', 'reggaeton', 'turbo-folk']],
];

const LATIN_LANG_CUES = [
  ['Portuguese', ['bossa', 'mpb', 'samba', 'garota', 'ipanema', 'chove chuva', 'sozinho', 'montagem', 'baile', 'funk carioca', 'você', 'coração', 'saudade']],
  ['Spanish', ['reggaeton', 'corridos', 'te quiero', 'bailando', 'la camisa', 'amor mío', 'el perdón', 'con calma', 'despacito']],
  ['French', ['chanson', 'ne me quitte pas', 'la vie en rose', 'sous le ciel', 'je veux', 'amour plastique', 'aujourd', 'toujours', "l'amour", 'de lamour', 'le temps', 'tous les gar', 'mon amant', 'laisse tomber', 'emmenez-moi', "je t'aime"]],
  ['German', ['schrei nach liebe', 'du hast', 'deutschrap', 'vielleicht', 'schmerzen', 'liebe', 'nacht', 'herz', 'kleine']],
  ['Turkish', ['sevgi', 'yalan', 'aşk', 'kalbim', 'gözlerin', 'şarkı', 'beni']],
  ['Italian', ['felicità', 'italo disco', 'amore mio', 'ti amo', 'sarà perché', 'cantare']],
  ['Polish', ['ż', 'ć', 'ł', 'ń', 'ś', 'ź']],
];

// Playlist titles that unambiguously specify artist country scope (vs vocal language scope below).
const COUNTRY_HINT_TARGETS = new Map([
  ['germany', ['Germany']],
  ['deutschland', ['Germany']],
  ['france', ['France', 'Belgium', 'Canada']],
  ['russia', ['Russia', 'Ukraine', 'Belarus']],
  ['china', ['China', 'Taiwan', 'Hong Kong']],
  ['japan', ['Japan']],
  ['korea', ['South Korea', 'Korea']],
  ['south korea', ['South Korea', 'Korea']],
  ['israel', ['Israel']],
  ['italy', ['Italy']],
  ['spain', ['Spain', 'Mexico', 'Argentina', 'Colombia', 'Chile', 'Peru', 'Cuba', 'Puerto Rico', 'Dominican Republic']],
  ['brazil', ['Brazil']],
  ['poland', ['Poland']],
  ['turkey', ['Turkey']],
  ['greece', ['Greece']],
  ['kazakhstan', ['Kazakhstan']],
  ['uzbekistan', ['Uzbekistan', 'Azerbaijan', 'Iran', 'Kyrgyzstan']],
  ['balkans', ['Serbia', 'Albania', 'Romania', 'Bulgaria', 'Bosnia', 'Bosnia & Herzegovina', 'Croatia', 'North Macedonia']],
  ['india', ['India']],
  ['pakistan', ['Pakistan']],
  ['georgia', ['Georgia']],
]);

const LANGUAGE_HINT_TARGETS = new Map([
  ['german', ['German']],
  ['deutsch', ['German']],
  ['french', ['French']],
  ['russian', ['Russian', 'Ukrainian']],
  ['chinese', ['Chinese']],
  ['mandopop', ['Chinese']],
  ['cantopop', ['Chinese']],
  ['japanese', ['Japanese']],
  ['korean', ['Korean']],
  ['k-pop', ['Korean']],
  ['arabic', ['Arabic']],
  ['arab', ['Arabic']],
  ['turkish', ['Turkish']],
  ['hebrew', ['Hebrew']],
  ['italian', ['Italian']],
  ['spanish', ['Spanish']],
  ['polish', ['Polish']],
  ['greek', ['Greek']],
  ['kazakh', ['Kazakh']],
  ['persian', ['Persian']],
  ['uzbek', ['Uzbek', 'Persian', 'Azerbaijani', 'Uyghur', 'Kyrgyz']],
]);

// Matches parenthetical release editions like "(2020 Remaster)", "[Radio Edit]", "(Live in Paris)" for dedupe comparison.
const STRIP_SUFFIX_RE =
  /\s*[\(\[](?:official(?:\s+(?:music\s+)?video|\s+audio|\s+lyric\s+video|\s+mv)?|lyric\s+video|lyrics|audio|hd|4k|hq|(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|(?:original\s+)?radio\s+(?:edit|mix)|single\s+(?:edit|version)|album\s+version|version\s+edit|ao\s+vivo|with\s+band|live(?:\s+(?:at|in|on|from)\s+[^\)\]]+)?|(?:feat\.|ft\.|with)\s+[^\)\]]+|topic|explicit|clean)[\)\]]/gi;

// ─────────────────────────────────────────────
// Unicode normalization & canonical track keys
// ─────────────────────────────────────────────

/**
 * Strips combining diacritical marks using NFKD (Unicode Compatibility Decomposition — turns `"é"` into `"e"` + mark and removes the mark).
 *
 * @param {*} text - Input string.
 * @returns {string} Accent-free text.
 */
function foldDiacritics(text) {
  return String(text || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Converts text into lowercase Unicode words/numbers with apostrophes removed so `"L'Amour"` matches `"Lamour"`.
 *
 * @param {*} text - Input string.
 * @returns {string} Cleaned alphanumeric words separated by spaces.
 */
function cleanAlnum(text) {
  return foldDiacritics(text)
    .toLowerCase()
    // Strip straight and curly apostrophes/backticks (e.g. "l'amour" -> "lamour")
    .replace(/['\u2018\u2019`]/g, '')
    // Replace remaining punctuation with spaces while keeping non-Latin letters (\p{L}) and digits (\p{N})
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts the normalized lead artist name before collaboration separators (`,`, `&`, `feat.`, `ft.`, `x`).
 *
 * @param {*} artists - Raw artist credits string.
 * @returns {string} Normalized primary artist token.
 */
function primaryArtistToken(artists) {
  const norm = String(artists || '').normalize('NFKC').trim();
  if (!norm) return '';
  const parts = norm
    .split(/\s*(?:,|&|•|\||\bfeat\.?\b|\bft\.?\b|\bx\b|\band\b)\s*/i)
    .map(cleanAlnum)
    .filter(Boolean);
  return parts[0] || cleanAlnum(norm);
}

/**
 * Repeatedly strips stacked edition tags from the end of a title (e.g., `"Song (Official Video) [2021 Remaster]"` -> `"Song"`).
 *
 * @param {*} title - Raw track title.
 * @returns {string} Clean base title without trailing edition suffixes.
 */
function stripEditionNoise(title) {
  let t = String(title || '').normalize('NFKC').trim();
  let prev = null;
  // Loop until fixed point in case two parenthetical tags were stacked back-to-back.
  while (prev !== t) {
    prev = t;
    t = t.replace(STRIP_SUFFIX_RE, '').trim();
  }
  return t.replace(/\s+-\s+(?:official\s+(?:music\s+)?video|official\s+audio|topic)$/i, '').trim();
}

/**
 * Builds a canonical deduplication key (`"<primary-artist>::<base-title>"`) so re-uploads of the same track collide.
 *
 * @param {string} artist - Track artist string.
 * @param {string} title - Track title string.
 * @returns {string} Canonical duplicate-detection key.
 */
function canonicalSongKey(artist, title) {
  const cleaned = cleanSearchInputs({ artist, title });
  const baseTitle = stripEditionNoise(cleaned.title || title);
  const tKey = cleanAlnum(baseTitle);
  const aKey = primaryArtistToken(cleaned.artist || artist);
  return aKey ? `${aKey}::${tKey}` : tKey;
}

// ─────────────────────────────────────────────
// Genre, country, language, non-song & emotion classification
// ─────────────────────────────────────────────

/**
 * Normalizes noisy genre labels by resolving synonyms and stripping decorative country/mood prefixes (`"Russian Pop"` -> `"Pop"`).
 *
 * @param {*} rawGenre - Input genre string (from AI or CSV).
 * @returns {string} Canonical genre name, or `'Unknown'`.
 */
function normalizeGenre(rawGenre) {
  let g = String(rawGenre || '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!g) return 'Unknown';
  if (KEEP_EXCEPTIONS.has(g)) return g;
  const resolveCanonical = (val) => {
    const key = String(val || '').trim().toLowerCase();
    const spaced = key.replace(/-/g, ' ');
    return DIRECT_GENRE_CI.get(key) || CANONICAL_GENRE_CI.get(key) || DIRECT_GENRE_CI.get(spaced) || CANONICAL_GENRE_CI.get(spaced) || '';
  };
  const low = g.toLowerCase();
  const direct = resolveCanonical(low);
  if (direct) return direct;
  if (low.includes('phonk') || low.includes('phunk')) return 'Phonk';
  if (low.includes('hard techno') || low.includes('hardtekk') || low.includes('hardtechno')) return 'Techno';
  if (/\s+edm$/.test(low) && low !== 'edm') {
    const base = g.replace(/\s+edm$/i, '').trim();
    g = resolveCanonical(base) || base;
  }
  for (const rx of PREFIX_RES) {
    const candidate = g.replace(rx, '').trim();
    if (candidate && candidate !== g && !KEEP_EXCEPTIONS.has(g)) {
      return resolveCanonical(candidate) || candidate;
    }
  }
  return resolveCanonical(g) || g;
}

/**
 * Rejects umbrella region/language labels (`"Latin America"`, `"Chinese"`, `"International"`) that violate the specific-country rule.
 *
 * @param {*} country - Candidate artist country label.
 * @returns {boolean} True if missing, banned region, or grouped with `&` (except genuine country names like Trinidad & Tobago).
 */
function isBroadCountry(country) {
  const c = String(country || '').trim();
  if (!c) return true;
  if (BROAD_COUNTRY_BAN.has(c.toLowerCase())) return true;
  return c.includes('&') && c !== 'Trinidad & Tobago' && c !== 'Bosnia & Herzegovina';
}

/**
 * Maps a normalized genre to its broader sonic vibe family (`taxonomy.json` `genre_families`) for clash checks.
 *
 * @param {string} genre - Raw or canonical genre name.
 * @returns {string} Vibe family slug, or empty string if unknown.
 */
function vibeFamilyForGenre(genre) {
  const g = normalizeGenre(genre);
  if (!g || g === 'Unknown') return '';
  return GENRE_FAMILY_CI.get(g.toLowerCase()) || g.toLowerCase();
}

/**
 * Infers likely vocal language from Unicode scripts (Korean before Japanese Kana before Chinese Han) or Latin cues.
 *
 * @param {*} text - Track title string.
 * @returns {string} Inferred language name (e.g., `'Korean'`, `'Japanese'`, `'French'`), or `'Unknown'`.
 * Gotchas: FIXME: `LATIN_LANG_CUES` checks substring inclusion (`low.includes(cue)`), so short Polish characters or unanchored cues can false-match substrings unless checked with word boundaries.
 */
function detectScriptLanguage(text) {
  const s = String(text || '');
  if (!s.trim()) return 'Unknown';
  // Arabic script block U+0600..U+06FF: distinguish Persian-specific letters (`پ چ ژ گ ک ی`) from Arabic.
  if (/[\u0600-\u06FF]/.test(s)) return /[پچژگکی]/.test(s) ? 'Persian' : 'Arabic';
  if (/[\u0590-\u05FF]/.test(s)) return 'Hebrew';
  // Check Hangul (\uAC00-\uD7AF) & Kana (\u3040-\u30FF) BEFORE CJK Han (\u4E00-\u9FFF) so Japanese Kanji tracks with Kana don't misclassify as Chinese.
  if (/[\uAC00-\uD7AF]/.test(s)) return 'Korean';
  if (/[\u3040-\u30FF]/.test(s)) return 'Japanese';
  if (/[\u4E00-\u9FFF]/.test(s)) return 'Chinese';
  if (/[\u0370-\u03FF]/.test(s)) return 'Greek';
  if (/[\u10A0-\u10FF]/.test(s)) return 'Georgian';
  if (/[\u0900-\u097F]/.test(s)) return 'Hindi';
  if (/[А-Яа-яЁё]/.test(s)) {
    if (/[әөүұқғһң]/i.test(s)) return 'Kazakh';
    if (/[єіїґ]/i.test(s)) return 'Ukrainian';
    return 'Russian';
  }
  const low = s.toLowerCase();
  for (const [lang, cues] of LATIN_LANG_CUES) {
    if (cues.some((cue) => low.includes(cue))) return lang;
  }
  if (/\b(?:the|you|your|you're|we're|they're|i'm|it's|don't|can't|won't|would|should|could|with|from|this|that|what|when|where|which|who|why|about|never|always|again)\b/i.test(s)) {
    return 'English';
  }
  return 'Unknown';
}

/**
 * Flags non-song YouTube uploads (long live DJ sets over `max_single_song_seconds`, year-stamped mixes, tutorials, interviews).
 *
 * @param {object} [track={}] - Normalized track object.
 * @returns {string|null} Diagnostic non-song reason code, or null if the track looks like a normal song.
 */
function detectNonSong(track = {}) {
  const rules = taxonomy.non_song_rules || {};
  const maxSec = Number(rules.max_single_song_seconds || 1200);
  const durMs = track.durationMs ?? parseDurationMs(track.duration);
  const durSec = durMs ? Math.round(durMs / 1000) : null;
  const title = String(track.title || '');
  const artist = String(track.artist || '');
  if (durSec && durSec > maxSec) return `long_video_${durSec}s_likely_liveset_or_mix`;
  // Over 12 minutes ending with a 20xx year usually indicates a festival/live set recording (e.g., "Boiler Room 2024").
  if (durSec && durSec > 720 && /\b20\d{2}$/.test(title.trim())) return `long_video_${durSec}s_year_mix_or_set`;
  const combined = `${artist} ${title}`.toLowerCase();
  for (const kw of rules.title_or_artist_keywords || []) {
    if (combined.includes(String(kw).toLowerCase())) return `keyword:${kw}`;
  }
  return null;
}

/**
 * Matches title/artist/album metadata against the ordered `GENRE_RULES` table when no genre tag exists.
 *
 * @param {object} track - Normalized track object.
 * @returns {string} Matched canonical genre, or `'Unknown'`.
 */
function inferGenreFromText(track) {
  const hay = `${track.title || ''} ${track.artist || ''} ${track.album || ''}`.toLowerCase();
  if (/\b(?:instrumental|karaoke|piano cover)\b/.test(hay) && /\b(?:score|ost|theme|symphony|soundtrack)\b/.test(hay)) {
    return 'Instrumental Score';
  }
  for (const [genre, kws] of GENRE_RULES) {
    for (const kw of kws) {
      if (kw.length <= 4) {
        // Short keywords (<=4 chars like "dub", "rap", "mpb", "ost") require word boundaries so "love" doesn't match inside words.
        if (new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(hay)) return genre;
      } else if (hay.includes(kw)) {
        return genre;
      }
    }
  }
  return 'Unknown';
}

/**
 * Infers a single emotional mood tag from genre + title clues when none was supplied.
 *
 * @param {string} genre - Canonical genre string.
 * @param {string} title - Track title.
 * @returns {string} Valid mood label or `'Unknown'`.
 */
function inferEmotionFromText(genre, title) {
  const hay = `${genre === 'Unknown' ? '' : genre} ${title || ''}`.toLowerCase().trim();
  if (!hay) return 'Unknown';
  for (const [emotion, kws] of EMOTION_KEYWORDS) {
    if (kws.some((kw) => hay.includes(kw))) return emotion;
  }
  return genre && genre !== 'Unknown' ? 'Energetic' : 'Unknown';
}

const EXPLICIT_INSTRUMENTAL_RE = /\b(?:instrumental|karaoke|no\s+vocals?|pure\s+music|piano\s+cover|violin\s+cover|symphony|quartet|orchestra)\b/i;

/**
 * Assigns single-valued `genre`, `emotion`, `language`, `country`, `vibeFamily`, and `nonSongReason` to one track.
 *
 * @param {object} [track={}] - Track metadata object.
 * @returns {object} Track classification summary record.
 */
function classifyTrack(track = {}) {
  const nonSongReason = detectNonSong(track);
  const titleText = String(track.title || '');
  const text = `${titleText} ${track.artist || ''}`;
  const rawGenre = track.genre ? normalizeGenre(track.genre) : '';
  const genre = rawGenre && rawGenre !== 'Unknown' ? rawGenre : inferGenreFromText(track);
  const rawLang = String(track.language || '').trim();
  const isExplicitInst = EXPLICIT_INSTRUMENTAL_RE.test(text) || genre === 'Instrumental' || genre === 'Classical';
  const inferredLang = detectScriptLanguage(titleText);
  const language = rawLang && rawLang !== 'Unknown'
    ? rawLang
    : isExplicitInst && inferredLang === 'Unknown'
      ? 'Instrumental'
      : inferredLang;
  const rawEmotion = String(track.emotion || '').trim();
  const emotion = rawEmotion && (taxonomy.valid_emotions || []).includes(rawEmotion) ? rawEmotion : inferEmotionFromText(genre, track.title);
  // Country must come from verified artist metadata, NEVER guessed from sung language
  const rawCountry = String(track.country || '').trim();
  const country = rawCountry && rawCountry !== 'Unknown' && !isBroadCountry(rawCountry) ? rawCountry : 'Unknown';
  const confidence = (track.genre && track.language && genre !== 'Unknown' && language !== 'Unknown')
    ? 'high'
    : (genre !== 'Unknown' || language !== 'Unknown')
      ? 'medium'
      : 'low';
  const vibeFamily = vibeFamilyForGenre(genre);
  return {
    videoId: track.videoId || track.id || '',
    genre,
    emotion,
    language,
    country,
    vibeFamily,
    nonSongReason,
    confidence,
    reason: track.genre ? `Normalized existing tag (${genre}) · ${language} · ${emotion}` : `Inferred from title/artist/script clues (${genre} · ${language})`,
  };
}

// ─────────────────────────────────────────────
// Per-user sorting preferences & scope detection
// ─────────────────────────────────────────────

const EUROPEAN_COUNTRIES = new Set([
  'France', 'Italy', 'Germany', 'Spain', 'Portugal', 'Belgium', 'Netherlands',
  'Austria', 'Switzerland', 'Sweden', 'Norway', 'Denmark', 'Finland', 'Greece',
  'Poland', 'Czechia', 'Czech Republic', 'Hungary', 'Romania', 'United Kingdom',
  'UK', 'Ireland', 'Russia', 'Ukraine', 'Belarus', 'Serbia', 'Croatia', 'Bulgaria',
  'Bosnia & Herzegovina', 'Albania', 'North Macedonia', 'Moldova', 'Lithuania',
  'Latvia', 'Estonia', 'Slovakia', 'Slovenia', 'Iceland',
]);
const OLD_EUROPEAN_GENRES = new Set(['Chanson', 'Estrada', 'Eurodisco', 'Disco', 'Italo Disco']);
const OLD_EUROPEAN_RETRO_GENRES = new Set(['Vocal Jazz', 'Classical', 'Opera', 'Folk', 'Folk Rock', 'Ballad', 'Eurodance']);
const OLD_EUROPEAN_LANGUAGES = new Set(['French', 'Italian', 'German', 'Spanish', 'Portuguese', 'Polish', 'Greek', 'Russian', 'Ukrainian', 'Dutch', 'Swedish']);

/**
 * Checks whether a classified track belongs to classic/retro European repertoire (for opt-in Old European grouping).
 *
 * @param {object} track - Source track metadata.
 * @param {object} info - Normalized classification record from `classifyTrack()`.
 * @returns {boolean} True when genre/era and European origin/language match classic European repertoire.
 */
function isOldEuropeanTrack(track, info) {
  if (!info || info.nonSongReason) return false;
  if (OLD_EUROPEAN_GENRES.has(info.genre)) return true;
  if (!OLD_EUROPEAN_RETRO_GENRES.has(info.genre)) return false;
  return EUROPEAN_COUNTRIES.has(info.country) || OLD_EUROPEAN_LANGUAGES.has(info.language) || Boolean(track?.country && EUROPEAN_COUNTRIES.has(track.country));
}

/**
 * Parses free-text DB `preferences` and per-run `userRequest` into deterministic sorting directives.
 * Evaluates clauses in order so a per-run `userRequest` can override saved defaults cleanly without leaking across users.
 *
 * @param {string} [preferences=''] - Saved user preferences loaded from Postgres (`user_preferences`).
 * @param {string} [userRequest=''] - Optional per-run instruction typed into the UI prompt box.
 * @returns {object} Normalized directive object `{ hasSavedPreferences, oldEuropeanMode, separateLanguages, strictLanguageMatch, allowMixedVibes, groupIndiaPakistan, splitGreaterChina, appliedRules }`.
 */
function parseSortingPreferences(preferences = '', userRequest = '') {
  const savedText = String(preferences || '').trim();
  const reqText = String(userRequest || '').trim();
  const clauses = [...savedText.split(/[\r\n.!?;]+/), ...reqText.split(/[\r\n.!?;]+/)]
    .map((c) => c.trim())
    .filter(Boolean);

  let oldEuropeanMode = null;
  let separateLanguages = null;
  let strictLanguageMatch = true;
  let allowMixedVibes = false;
  let groupIndiaPakistan = false;
  let splitGreaterChina = false;

  const negationRe = /\b(?:do\s+not|don'?t|dont|never|avoid|without|doesn'?t|must\s+not|should\s+not|shouldn'?t|not)\b|don'?t\s+care\b/i;

  for (const clause of clauses) {
    const hasNeg = negationRe.test(clause);

    if (/\b(?:(?:old|classic|vintage|retro|older|traditional)\s+european|european\s+classics?|old\s+europe)\b/i.test(clause)) {
      if (hasNeg || /\b(?:distinct|apart)\b|\bsplit\b|\bkeep\b[^.!;\n]*\bseparate\b/i.test(clause)) {
        // Explicit "don't care to group together" or "keep distinct" takes precedence over grouping together.
        oldEuropeanMode = 'separate';
      } else if (/\b(?:group|combine|merge|bundle|put|keep)\b/i.test(clause)) {
        oldEuropeanMode = 'together';
      }
    }

    if (/\b(?:vocal\s+)?languages?\b|\blanguage\s+mix(?:es)?\b|\bsung\s+languages?\b/i.test(clause)) {
      if (/\b(?:do\s+not|don'?t|dont|never|ignore|skip)\b[^.!;\n]*\b(?:separate|split|check|mismatch|language)|mix\s+languages|\blanguage\s+(?:does\s+not|doesn'?t)\s+matter/i.test(clause)) {
        separateLanguages = false;
      } else if (/\b(?:separate|distinct|verify|group\s+by\s+language)\b/i.test(clause)) {
        separateLanguages = true;
      }
    }

    if (/\b(?:ignore|allow|skip)\b[^.!;\n]*\b(?:english|language\s+mismatch|wrong\s+language)\b/i.test(clause)) {
      strictLanguageMatch = false;
    } else if (/\bnever\s+infer\b[^.!;\n]*\blanguage\b|\bgerman\s+playlists\s+should\s+not\b/i.test(clause)) {
      strictLanguageMatch = true;
    }

    if (/\b(?:allow\s+mixed|mix\s+vibes|ignore\s+vibe|don'?t\s+split\s+(?:by\s+)?(?:genre|vibe)|do\s+not\s+split\s+(?:by\s+)?(?:genre|vibe))\b/i.test(clause)) {
      allowMixedVibes = true;
    }

    if (/\bindia\b[^.!;\n]*\bpakistan\b[^.!;\n]*\b(?:together|combine|same|group)\b|\bgroup\s+india\s+and\s+pakistan\b/i.test(clause)) {
      groupIndiaPakistan = !hasNeg;
    }

    if (/\b(?:china|taiwan|hong\s+kong)\b[^.!;\n]*\b(?:separate|apart|distinct)\b/i.test(clause)) {
      splitGreaterChina = !hasNeg;
    } else if (/\bgroup\s+chinese(?:-language)?\s+songs\s+together\b/i.test(clause)) {
      splitGreaterChina = false;
    }
  }

  if (separateLanguages === false) strictLanguageMatch = false;

  const appliedRules = [];
  if (oldEuropeanMode === 'together') appliedRules.push('Group old European songs together');
  if (oldEuropeanMode === 'separate') appliedRules.push('Keep old European styles separate');
  if (separateLanguages === false) appliedRules.push('Skip separate vocal-language mixes');
  if (separateLanguages === true) appliedRules.push('Keep vocal languages separate');
  if (!strictLanguageMatch && separateLanguages !== false) appliedRules.push('Allow mixed vocal languages in country lists');
  if (allowMixedVibes) appliedRules.push('Allow mixed vibe families');
  if (groupIndiaPakistan) appliedRules.push('Group India & Pakistan together');
  if (splitGreaterChina) appliedRules.push('Keep China / Taiwan / Hong Kong separate');

  return {
    hasSavedPreferences: Boolean(savedText),
    oldEuropeanMode,
    separateLanguages,
    strictLanguageMatch,
    allowMixedVibes,
    groupIndiaPakistan,
    splitGreaterChina,
    appliedRules,
  };
}

/**
 * Determines whether a playlist name expresses a Country rule (`"France"`), a Vocal Language rule (`"French Mix"`), or neither (`'none'`).
 *
 * @param {string} playlistTitle - Playlist name being audited.
 * @param {object} [parsedPrefs={}] - Directive overrides from `parseSortingPreferences()`.
 * @returns {{mode: 'country'|'language'|'none', expectedCountries: Array<string>, expectedLanguages: Array<string>}} Expected rule scope.
 */
function resolvePlaylistScope(playlistTitle, parsedPrefs = {}) {
  const cleaned = cleanAlnum(playlistTitle);
  const tokens = cleaned.split(' ').filter(Boolean);
  const filler = new Set(['playlist', 'list', 'music', 'songs', 'tracks', 'track', 'artist', 'artists', 'only']);
  const langMod = new Set(['mix', 'language', 'lang', 'vocal', 'vocals', 'lyrics', 'sung', 'hits']);
  const coreCountryTokens = tokens.filter((t) => !filler.has(t));
  const coreCountryName = coreCountryTokens.join(' ');
  const hasExplicitLangWord = tokens.some((t) => langMod.has(t));

  /**
   * Resolves expected country set for a single token, applying user-level regional overrides (India/Pakistan, Greater China).
   *
   * @param {string} key - Normalized country token.
   * @returns {Array<string>} Allowed country labels for auditing.
   */
  const targetsForCountry = (key) => {
    if (parsedPrefs.groupIndiaPakistan && (key === 'india' || key === 'pakistan')) return ['India', 'Pakistan'];
    if (parsedPrefs.splitGreaterChina && key === 'china') return ['China'];
    return COUNTRY_HINT_TARGETS.get(key) || [];
  };

  // Country names stay artist-origin scoped ONLY when explicit language modifiers ("mix", "vocals") aren't present.
  if (coreCountryTokens.length && !hasExplicitLangWord) {
    if (COUNTRY_HINT_TARGETS.has(coreCountryName)) {
      return { mode: 'country', expectedCountries: [...targetsForCountry(coreCountryName)], expectedLanguages: [] };
    }
    if (coreCountryTokens.every((t) => COUNTRY_HINT_TARGETS.has(t))) {
      const cSet = new Set();
      for (const t of coreCountryTokens) {
        for (const c of targetsForCountry(t)) cSet.add(c);
      }
      return { mode: 'country', expectedCountries: [...cSet], expectedLanguages: [] };
    }
  }

  const coreLangTokens = tokens.filter((t) => !filler.has(t) && !langMod.has(t));
  if (coreLangTokens.length && coreLangTokens.every((t) => LANGUAGE_HINT_TARGETS.has(t))) {
    const lSet = new Set();
    for (const t of coreLangTokens) {
      for (const l of LANGUAGE_HINT_TARGETS.get(t)) lSet.add(l);
    }
    return { mode: 'language', expectedCountries: [], expectedLanguages: [...lSet] };
  }
  return { mode: 'none', expectedCountries: [], expectedLanguages: [] };
}

/**
 * Checks whether two sonic vibe families can coexist inside one playlist under active user preferences.
 *
 * @param {string} famA - First vibe family key.
 * @param {string} famB - Second vibe family key.
 * @param {object} [parsedPrefs={}] - Directive overrides from `parseSortingPreferences()`.
 * @returns {boolean} True when both families belong together without flagging a vibe clash.
 */
function isCompatibleFamily(famA, famB, parsedPrefs = {}) {
  if (famA === famB) return true;
  if (famA === 'cinematic_classical' && famB === 'instrumental') return true;
  if (parsedPrefs.oldEuropeanMode === 'together') {
    const euroRetro = new Set(['retro_euro', 'chanson_estrada']);
    if (euroRetro.has(famA) && euroRetro.has(famB)) return true;
  }
  return false;
}

/**
 * Audits an entire playlist for non-songs, duplicates, country mismatches, vocal-language mismatches, and vibe clashes.
 *
 * @param {Array<object>} [tracks=[]] - Array of normalized tracks.
 * @param {string} [playlistTitle=''] - Source playlist name used to infer regional country/language scope.
 * @param {string|{preferences?: string, userRequest?: string}} [prefOrOpts=''] - Saved user preferences text or `{ preferences, userRequest }`.
 * @returns {object} Detailed audit report `{ healthScore, summary, vibeClashes, languageMismatches, countryMismatches, nonSongs, duplicates, recommendedSplits, tracks, appliedPreferences }`.
 */
function auditPlaylist(tracks = [], playlistTitle = '', prefOrOpts = '') {
  const prefText = typeof prefOrOpts === 'string' ? prefOrOpts : (prefOrOpts?.preferences || '');
  const reqText = typeof prefOrOpts === 'string' ? '' : (prefOrOpts?.userRequest || '');
  const parsedPrefs = parseSortingPreferences(prefText, reqText);

  const classified = [];
  const classMap = new Map();
  const nonSongs = [];
  const duplicates = [];
  const seenKeys = new Map();

  for (const track of tracks) {
    const vid = track.videoId || track.id || '';
    const info = classifyTrack(track);
    classified.push({ track, info });
    classMap.set(vid, info);
    if (info.nonSongReason) {
      nonSongs.push({ videoId: vid, title: track.title, artist: track.artist || '', issue: info.nonSongReason });
      continue;
    }
    // Prefer exact ISRC code for duplicate matching when available; fall back to normalized artist::title key.
    const skey = track.isrc ? `isrc:${track.isrc}` : canonicalSongKey(track.artist, track.title);
    if (skey && seenKeys.has(skey)) {
      duplicates.push({ videoId: vid, duplicateOfVideoId: seenKeys.get(skey), title: track.title, artist: track.artist || '' });
    } else if (skey) {
      seenKeys.set(skey, vid);
    }
  }

  const actionable = classified.filter(({ info }) => !info.nonSongReason);
  const langCounts = new Map();
  for (const { info } of actionable) {
    if (info.language && info.language !== 'Instrumental' && info.language !== 'Unknown') {
      langCounts.set(info.language, (langCounts.get(info.language) || 0) + 1);
    }
  }
  const scope = resolvePlaylistScope(playlistTitle, parsedPrefs);
  const nonInstTotal = [...langCounts.values()].reduce((a, b) => a + b, 0);
  const sortedLangs = [...langCounts.entries()].sort((a, b) => b[1] - a[1]);
  const [domLang, domLangCount] = sortedLangs[0] || ['', 0];
  // Auto-detect an implicit regional playlist only when >=60% (and at least 4 tracks) share one non-English language.
  const dominantNonEnLang = domLang && domLang !== 'English' && nonInstTotal >= 4 && domLangCount / nonInstTotal >= 0.6;
  const isCountryPlaylist = scope.mode === 'country';
  const isLanguagePlaylist = scope.mode === 'language' || (!isCountryPlaylist && dominantNonEnLang);
  const isRegional = isCountryPlaylist || isLanguagePlaylist;
  const allowedLangs = new Set(scope.expectedLanguages.length ? scope.expectedLanguages : isLanguagePlaylist && domLang ? [domLang] : []);
  const allowedCountries = new Set(scope.expectedCountries);
  const languageMismatches = [];
  const countryMismatches = [];

  // Country rule: tracks in a country playlist follow artist country even if sung in English; language playlists follow vocal language.
  if (isCountryPlaylist && allowedCountries.size) {
    for (const { track, info } of actionable) {
      if (info.country && info.country !== 'Unknown' && !allowedCountries.has(info.country)) {
        countryMismatches.push({
          videoId: track.videoId || track.id || '',
          title: track.title,
          artist: track.artist || '',
          actualCountry: info.country,
          expectedCountries: [...allowedCountries],
        });
      }
    }
  } else if (parsedPrefs.strictLanguageMatch && isLanguagePlaylist && allowedLangs.size) {
    for (const { track, info } of actionable) {
      if (info.language && !['Instrumental', 'Unknown'].includes(info.language) && !allowedLangs.has(info.language)) {
        languageMismatches.push({
          videoId: track.videoId || track.id || '',
          title: track.title,
          artist: track.artist || '',
          actualLanguage: info.language,
          expectedLanguages: [...allowedLangs],
        });
      }
    }
  }

  /** Resolves the audit vibe family, unifying classic European genres when the user opted to group old European songs together. */
  const effectiveFamily = (track, info) =>
    parsedPrefs.oldEuropeanMode === 'together' && isOldEuropeanTrack(track, info)
      ? 'old_european_retro'
      : info.vibeFamily;

  const familyCounts = new Map();
  for (const { track, info } of actionable) {
    const fam = effectiveFamily(track, info);
    if (!fam || fam === 'pop' || fam === 'unknown') continue;
    familyCounts.set(fam, (familyCounts.get(fam) || 0) + 1);
  }
  const sortedFamilies = [...familyCounts.entries()].sort((a, b) => b[1] - a[1]);
  const [domFamily] = sortedFamilies[0] || ['', 0];
  const incompatibleFamilies = new Set(
    sortedFamilies
      .filter(([fam]) => !isCompatibleFamily(domFamily, fam, parsedPrefs))
      .map(([fam]) => fam)
  );

  const vibeClashes = [];
  // Regional playlists (France, Korea, etc.) and users opting to mix vibes skip sonic vibe clash penalties.
  if (!parsedPrefs.allowMixedVibes && !isRegional && domFamily && incompatibleFamilies.size && actionable.length >= 4) {
    for (const { track, info } of actionable) {
      const fam = effectiveFamily(track, info);
      if (incompatibleFamilies.has(fam)) {
        const bucket = GENRE_BUCKET_BY_GENRE.get(info.genre.toLowerCase());
        vibeClashes.push({
          videoId: track.videoId || track.id || '',
          title: track.title,
          artist: track.artist || '',
          genre: info.genre,
          vibeFamily: fam,
          dominantFamily: domFamily,
          suggestedPlaylist: parsedPrefs.oldEuropeanMode === 'together' && isOldEuropeanTrack(track, info)
            ? 'Old European Classics'
            : (bucket?.name || info.genre),
          issue: `${info.genre} (${fam}) clashes with dominant '${domFamily}' vibe`,
        });
      }
    }
  }

  const dupIds = new Set(duplicates.map((d) => d.videoId));
  const bucketGroups = new Map();
  const singletons = [];
  for (const { track, info } of actionable) {
    const vid = track.videoId || track.id || '';
    if (dupIds.has(vid)) continue;
    if (parsedPrefs.oldEuropeanMode === 'together' && isOldEuropeanTrack(track, info)) {
      if (!bucketGroups.has('old_european_classics')) {
        bucketGroups.set('old_european_classics', {
          slug: 'old_european_classics',
          name: 'Old European Classics',
          category: 'era',
          description: 'Classic European Chanson, Eurodisco, Estrada, and vintage standards grouped together per your preferences.',
          trackIds: [],
        });
      }
      bucketGroups.get('old_european_classics').trackIds.push(vid);
      continue;
    }
    const bucket = GENRE_BUCKET_BY_GENRE.get(info.genre.toLowerCase());
    if (bucket) {
      if (!bucketGroups.has(bucket.slug)) bucketGroups.set(bucket.slug, { ...bucket, trackIds: [] });
      bucketGroups.get(bucket.slug).trackIds.push(vid);
    } else {
      singletons.push(vid);
    }
  }

  const recommendedSplits = [];
  if (bucketGroups.size > 1 || vibeClashes.length > 0) {
    for (const grp of bucketGroups.values()) {
      // Only suggest splits with at least 2 tracks so isolated singletons don't create 1-song playlists.
      if (grp.trackIds.length >= 2) {
        recommendedSplits.push({
          name: grp.name,
          category: grp.category,
          description: grp.description,
          trackIds: grp.trackIds,
          reason: `Cohesive ${grp.name} cluster (${grp.trackIds.length} tracks) separated cleanly by your sorting rules.`,
        });
      }
    }
  }

  // Weighted health deductions (capped at 100): non-songs (-8), language/country (-6), vibe clash (-5), duplicate (-4).
  const penalty = Math.min(
    100,
    nonSongs.length * 8 +
      languageMismatches.length * 6 +
      countryMismatches.length * 6 +
      vibeClashes.length * 5 +
      duplicates.length * 4
  );
  const totalIssues = nonSongs.length + languageMismatches.length + countryMismatches.length + vibeClashes.length + duplicates.length;
  return {
    title: playlistTitle || 'Playlist',
    totalTracks: tracks.length,
    healthScore: Math.max(0, 100 - penalty),
    summary: {
      totalTracks: tracks.length,
      cleanTracks: actionable.length - duplicates.length - vibeClashes.length - languageMismatches.length - countryMismatches.length,
      distinctVibeFamilies: sortedFamilies.length,
      dominantVibeFamily: domFamily || (isCountryPlaylist ? 'country_artist' : isRegional ? 'regional_language' : 'mixed'),
      vibeClashesCount: vibeClashes.length,
      languageMismatchesCount: languageMismatches.length,
      countryMismatchesCount: countryMismatches.length,
      nonSongsCount: nonSongs.length,
      duplicatesCount: duplicates.length,
      needsClean: totalIssues > 0,
      needsSplit: recommendedSplits.length > 1,
    },
    appliedPreferences: {
      hasSavedPreferences: parsedPrefs.hasSavedPreferences,
      oldEuropeanMode: parsedPrefs.oldEuropeanMode,
      rules: parsedPrefs.appliedRules,
    },
    vibeClashes,
    languageMismatches,
    countryMismatches,
    nonSongs,
    duplicates,
    recommendedSplits,
    isolatedCount: singletons.length,
    tracks: [...classMap.values()],
  };
}

// ─────────────────────────────────────────────
// Zero-key smart splitter & Hybrid AI plan validator
// ─────────────────────────────────────────────

const MAX_SORTED_PLAYLISTS = 60;
const REGIONAL_NAME_RE = /\b(?:european|central\s+asian|south\s+asian|east\s+asian|southeast\s+asian|asian|middle\s+eastern|nordic|balkan|caucasus|iberian|latin\s+american|african|slavic)\b/i;

/**
 * Merges a suggested playlist into `byKey` keyed by normalized title so repeated batches or auto-splits never emit duplicate playlist names.
 *
 * @param {Map<string, object>} byKey - Mutable map of `normalizedName -> playlistObject`.
 * @param {object} group - Candidate playlist object `{ name, category, description, reason, confidence, trackIds }`.
 * @returns {void}
 */
function mergeOutputPlaylist(byKey, group) {
  const key = cleanAlnum(group?.name) || String(group?.name || '').trim().toLowerCase();
  if (!key || !Array.isArray(group?.trackIds) || !group.trackIds.length) return;
  const dedupedIds = [...new Set(group.trackIds.filter(Boolean))];
  if (!dedupedIds.length) return;
  const existing = byKey.get(key);
  if (!existing) {
    byKey.set(key, { ...group, trackIds: dedupedIds });
    return;
  }
  existing.trackIds = [...new Set([...existing.trackIds, ...dedupedIds])];
  if (!existing.description && group.description) existing.description = group.description;
  if (group.confidence === 'low') existing.confidence = 'low';
  if (group.reason && existing.reason && !existing.reason.includes(group.reason)) {
    existing.reason = `${existing.reason} ${group.reason}`.slice(0, 260);
  } else if (!existing.reason && group.reason) {
    existing.reason = group.reason;
  }
}

/**
 * Determines whether an LLM-suggested playlist represents a regional, country, or vocal-language collection
 * whose intentional cross-genre cohesion must not be shattered by sonic vibe-family auto-splitting.
 *
 * @param {object} pl - Proposed playlist `{ name, category }`.
 * @param {object} parsedPrefs - Parsed user directives.
 * @returns {boolean} True when regional/country/language preservation applies.
 */
function isRegionalOrLanguageGroup(pl, parsedPrefs) {
  if (pl.category === 'country' || pl.category === 'language') return true;
  if (resolvePlaylistScope(pl.name, parsedPrefs).mode !== 'none') return true;
  return REGIONAL_NAME_RE.test(String(pl.name || ''));
}

/**
 * Splits a generic multi-language catch-all (e.g. "Global Pop & Vocals") into per-language mixes when user rules keep vocal languages separate.
 *
 * @param {object} pl - Playlist descriptor.
 * @param {Array<string>} trackIds - Non-duplicate, non-quarantined track IDs.
 * @param {Map<string, object>} enrichedById - Track classification map.
 * @returns {Array<object>|null} Split language playlists, or null when splitting is unnecessary or too fragmented.
 */
function splitMixedLanguageCatchAll(pl, trackIds, enrichedById) {
  const byLang = new Map();
  for (const id of trackIds) {
    const info = enrichedById.get(id);
    const lang = info?.language;
    if (!lang || ['English', 'Instrumental', 'Unknown'].includes(lang)) continue;
    if (!byLang.has(lang)) byLang.set(lang, []);
    byLang.get(lang).push(id);
  }
  const viable = [...byLang.entries()].filter(([, ids]) => ids.length >= 2);
  if (viable.length < 2) return null;
  return viable.map(([lang, ids]) => ({
    name: `${lang} Mix`,
    category: 'language',
    description: `Verified ${lang} vocal tracks.`,
    reason: `Split '${pl.name}' by vocal language (${ids.length} ${lang} tracks) per your language separation preference.`,
    confidence: 'high',
    trackIds: ids,
  }));
}

const ANGLOSPHERE_COUNTRIES = new Set(['United States', 'USA', 'United Kingdom', 'UK', 'Canada', 'Australia', 'New Zealand', 'Ireland']);
const BALKAN_COUNTRIES = new Set(['Serbia', 'Croatia', 'Romania', 'Bulgaria', 'Albania', 'Bosnia', 'Bosnia & Herzegovina', 'North Macedonia', 'Montenegro']);
const SPANISH_COUNTRIES = new Set(['Spain', 'Mexico', 'Argentina', 'Colombia', 'Chile', 'Peru', 'Cuba', 'Puerto Rico', 'Dominican Republic', 'Venezuela', 'Ecuador']);
const ARABIC_COUNTRIES = new Set(['Egypt', 'Lebanon', 'Saudi Arabia', 'Algeria', 'Morocco', 'Syria', 'Iraq', 'Jordan', 'Tunisia', 'UAE', 'United Arab Emirates', 'Kuwait', 'Qatar', 'Oman', 'Yemen', 'Libya', 'Sudan', 'Palestine']);
const GREATER_CHINA_COUNTRIES = new Set(['China', 'Taiwan', 'Hong Kong', 'Macau']);
const PRODUCER_EXPORT_ENGLISH_COUNTRIES = new Set(['Germany', 'France', 'Italy', 'Poland', 'Greece', 'Japan', 'South Korea', 'Brazil', 'Netherlands', 'Belgium', 'Norway', 'Sweden', 'Finland', 'Denmark', 'Austria', 'Switzerland', 'Portugal']);
const SHARP_SUBGENRES = new Set([
  'Techno', 'Acid', 'Big Room', 'Hardstyle', 'Hardbass', 'Phonk', 'Baile Funk',
  'Industrial Metal', 'Power Metal', 'Folk Metal', 'Nu-Metal', 'Medieval Folk',
  'Electro-Swing', 'Chanson', 'Eurodisco', 'Post-Punk', 'Darkwave',
  'Tropical House', 'Melodic House', 'Melodic Techno', 'Synthwave',
  'Comedy Rap', 'Comedy', 'Bossa Nova', 'MPB', 'Afrobeats',
]);

/**
 * Extracts regional grouping & verification flags from user preference text cleanly.
 *
 * @param {string} preferences - Saved listener preference markdown.
 * @param {object} parsedPrefs - Normalized flags from `parseSortingPreferences()`.
 * @returns {object} Regional merge flags.
 */
function parseRegionalDirectives(preferences, parsedPrefs) {
  const txt = String(preferences || '');
  return {
    mergeUkraineIntoRussia: /\bukraine\b[^.\n]*\brussia\b|\brussia\b[^.\n]*\bukraine\b/i.test(txt),
    mergeNeighborsIntoUzbekistan: /(?:azerbaijan|persia|iran)[^.\n]*\buzbek/i.test(txt),
    unifyChinese: !parsedPrefs.splitGreaterChina,
    unifyArabic: /arabic[^.\n]*(?:together|group)/i.test(txt) || parsedPrefs.separateLanguages === true,
    unifySpanish: /spanish[^.\n]*(?:together|group)/i.test(txt) || parsedPrefs.separateLanguages === true,
    turkeyNoHardTechno: /turkey[^.\n]*(?:exclude\s+hard\s+techno|without\s+hard\s+techno)/i.test(txt),
  };
}

/**
 * Upgrades broad AI labels (`EDM`, `Pop`, `Rock`, `Unknown`) to specific taxonomy subgenres when `inferGenreFromText()` finds an exact rule hit.
 *
 * @param {object} track - Source track record.
 * @param {string} rawGenre - Raw or AI-classified genre.
 * @returns {string} Canonical sharp genre string.
 */
function refineTrackGenre(track, rawGenre) {
  const norm = normalizeGenre(rawGenre);
  if (!['EDM', 'Pop', 'Rock', 'Electropop', 'Unknown'].includes(norm)) return norm;
  const inferred = inferGenreFromText(track);
  return SHARP_SUBGENRES.has(inferred) ? inferred : norm;
}

const LANG_TO_REGIONAL_BUCKET = new Map([
  ['French', { key: 'reg_france', name: 'France', category: 'country', description: 'French-language tracks grouped cleanly together.', reason: 'Unified French-language and French-origin tracks cleanly.' }],
  ['German', { key: 'reg_germany', name: 'Germany', category: 'country', description: 'German-language tracks grouped cleanly together.', reason: 'Unified German-language and German-origin tracks cleanly.' }],
  ['Italian', { key: 'reg_italy', name: 'Italy', category: 'country', description: 'Italian-language and Italian-origin tracks.', reason: 'Unified Italian vocal and origin tracks cleanly.' }],
  ['Polish', { key: 'reg_poland', name: 'Poland', category: 'country', description: 'Polish vocal and artist tracks.', reason: 'Unified Polish tracks cleanly.' }],
  ['Turkish', { key: 'reg_turkey', name: 'Turkey', category: 'country', description: 'Turkish vocal and melodic tracks (excluding hard techno).', reason: 'Unified Turkish tracks cleanly.' }],
  ['Greek', { key: 'reg_greece', name: 'Greece', category: 'country', description: 'Greek vocal and artist tracks.', reason: 'Unified Greek tracks cleanly.' }],
  ['Korean', { key: 'reg_korea', name: 'Korea', category: 'country', description: 'Korean vocal and artist tracks.', reason: 'Unified Korean tracks cleanly.' }],
  ['Hebrew', { key: 'reg_israel', name: 'Israel', category: 'country', description: 'Hebrew and Israeli tracks.', reason: 'Unified Hebrew and Israeli tracks cleanly.' }],
  ['Kazakh', { key: 'reg_kazakhstan', name: 'Kazakhstan', category: 'country', description: 'Kazakh vocal and artist tracks kept separate from Russia.', reason: 'Unified Kazakhstan tracks cleanly.' }],
  ['Uzbek', { key: 'reg_uzbekistan', name: 'Uzbekistan', category: 'country', description: 'Uzbekistan & Central/Persian regional tracks.', reason: 'Unified Uzbekistan and Turkic-Persian regional tracks cleanly.' }],
  ['Georgian', { key: 'reg_georgia', name: 'Georgia', category: 'country', description: 'Georgian and Caucasus tracks.', reason: 'Unified Georgia & Caucasus tracks cleanly.' }],
]);

const REGIONAL_PARENT_ROLLUP = new Map([
  ['reg_armenia', 'reg_georgia'],
  ['reg_belarus', 'reg_russia'],
  ['reg_kyrgyzstan', 'reg_uzbekistan'],
  ['reg_tajikistan', 'reg_uzbekistan'],
  ['reg_turkmenistan', 'reg_uzbekistan'],
  ['reg_nigeria', 'sonic:afrobeats'],
  ['reg_ghana', 'sonic:afrobeats'],
  ['reg_senegal', 'sonic:afrobeats'],
  ['reg_kenya', 'sonic:afrobeats'],
]);

// Core regional hubs kept in large-library Playlist DNA; small unrequested EU/Asian EDM exporter countries defer to Sonic DNA.
const CORE_REGIONAL_KEYS = new Set([
  'reg_chinese', 'reg_arabic', 'reg_spanish', 'reg_russia', 'reg_uzbekistan', 'reg_kazakhstan',
  'reg_india_pakistan', 'reg_germany', 'reg_france', 'reg_italy', 'reg_greece', 'reg_poland',
  'reg_balkans', 'reg_turkey', 'reg_korea', 'reg_israel', 'reg_brazil', 'reg_georgia',
]);

/**
 * Maps one classified track into its regional country or vocal-language bucket without emitting duplicate `Russia` + `Russian Mix` playlists.
 *
 * @param {object} track - Source track metadata.
 * @param {object} info - Normalized track tag `{ genre, language, country }`.
 * @param {string} refinedGenre - Refined canonical genre.
 * @param {object} parsedPrefs - Parsed user preference directives.
 * @param {object} regionalDirs - Regional merge directives from `parseRegionalDirectives()`.
 * @param {{preferLang: boolean, includeCountryBuckets: boolean, pruneUnrequestedExporters?: boolean}} opts - Gating flags.
 * @returns {{key: string, name: string, category: 'language'|'country', description: string, reason: string}|null} Target regional playlist descriptor.
 */
function resolveRegionalBucket(track, info, refinedGenre, parsedPrefs, regionalDirs, opts) {
  const lang = info.language || 'Unknown';
  const country = !info.country || info.country === 'Unknown' || isBroadCountry(info.country) ? '' : info.country;

  if (opts.preferLang) {
    if (regionalDirs.unifyChinese && (['Chinese', 'Mandarin', 'Cantonese'].includes(lang) || GREATER_CHINA_COUNTRIES.has(country))) {
      return { key: 'reg_chinese', name: 'Chinese Mix', category: 'language', description: 'Chinese-language songs grouped together across regions.', reason: 'Grouped Chinese-language vocals together.' };
    }
    if (regionalDirs.unifyArabic && (lang === 'Arabic' || ARABIC_COUNTRIES.has(country))) {
      return { key: 'reg_arabic', name: 'Arabic Mix', category: 'language', description: 'Arabic-language songs grouped together.', reason: 'Grouped Arabic-language vocals together.' };
    }
    if (regionalDirs.unifySpanish && (lang === 'Spanish' || SPANISH_COUNTRIES.has(country))) {
      return { key: 'reg_spanish', name: 'Spanish Mix', category: 'language', description: 'Spanish-language songs grouped together.', reason: 'Grouped Spanish-language vocals together.' };
    }
  }

  // When country buckets are active, unify single-nation vocal languages (e.g. Belgian French -> France, Austrian German -> Germany).
  if (opts.includeCountryBuckets) {
    if ((lang === 'Turkish' || country === 'Turkey') && regionalDirs.turkeyNoHardTechno && ['Techno', 'Acid'].includes(refinedGenre)) {
      return null;
    }
    if (lang === 'Russian' || (regionalDirs.mergeUkraineIntoRussia && lang === 'Ukrainian')) {
      return { key: 'reg_russia', name: 'Russia', category: 'country', description: 'Russian and shared post-Soviet Russian-language tracks.', reason: 'Grouped Russian-language and regional tracks coherently.' };
    }
    if (regionalDirs.mergeNeighborsIntoUzbekistan && ['Persian', 'Azerbaijani'].includes(lang)) {
      return LANG_TO_REGIONAL_BUCKET.get('Uzbek');
    }
    if (LANG_TO_REGIONAL_BUCKET.has(lang)) {
      return LANG_TO_REGIONAL_BUCKET.get(lang);
    }
  }

  if (opts.includeCountryBuckets && country && !ANGLOSPHERE_COUNTRIES.has(country) && (!regionalDirs.unifyChinese || !GREATER_CHINA_COUNTRIES.has(country)) && !ARABIC_COUNTRIES.has(country) && !SPANISH_COUNTRIES.has(country)) {
    if (parsedPrefs.hasSavedPreferences && parsedPrefs.strictLanguageMatch && ['English', 'Instrumental'].includes(lang) && PRODUCER_EXPORT_ENGLISH_COUNTRIES.has(country)) {
      return null;
    }
    let label = country;
    if (parsedPrefs.groupIndiaPakistan && (country === 'India' || country === 'Pakistan')) label = 'India & Pakistan';
    else if (regionalDirs.mergeUkraineIntoRussia && country === 'Ukraine') label = 'Russia';
    else if (regionalDirs.mergeNeighborsIntoUzbekistan && (country === 'Azerbaijan' || country === 'Iran')) label = 'Uzbekistan';
    else if (BALKAN_COUNTRIES.has(country)) label = 'Balkans';
    else if (country === 'South Korea') label = 'Korea';

    const key = `reg_${cleanAlnum(label).replace(/\s+/g, '_')}`;
    if (opts.pruneUnrequestedExporters && !CORE_REGIONAL_KEYS.has(key) && !REGIONAL_PARENT_ROLLUP.has(key) && !parsedPrefs.requestedCountryKeys.has(label.toLowerCase())) {
      return null;
    }
    return {
      key,
      name: label,
      category: 'country',
      description: `${label} tracks grouped by singer/artist origin.`,
      reason: `Grouped ${label} artist tracks coherently by country/region.`,
    };
  }

  if (opts.preferLang && lang && !['English', 'Instrumental', 'Unknown'].includes(lang)) {
    const label = regionalDirs.mergeUkraineIntoRussia && lang === 'Ukrainian' ? 'Russia' : `${lang} Mix`;
    const key = regionalDirs.mergeUkraineIntoRussia && lang === 'Ukrainian'
      ? 'reg_russia'
      : lang === 'Russian' && opts.includeCountryBuckets
        ? 'reg_russia'
        : `reg_lang_${lang.toLowerCase()}`;
    return {
      key,
      name: label,
      category: 'language',
      description: `Verified ${lang} vocal tracks.`,
      reason: `Grouped ${lang} tracks separately so vocal music stays cohesive.`,
    };
  }
  return null;
}

/**
 * Flags missing metadata or ambiguous `Instrumental` tracks (since music exports lack lyrics) into `reviewNotes` once per track.
 *
 * @param {Array<object>} reviewNotes - Mutable review notes array.
 * @param {Set<string>} notedIds - Set of already-noted `videoId` values.
 * @param {object} tag - Track classification metadata.
 * @param {object} srcTrack - Original source track metadata.
 * @returns {void}
 */
function appendMetadataReviewNote(reviewNotes, notedIds, tag, srcTrack) {
  const vid = tag?.videoId || srcTrack?.videoId || '';
  if (!vid || notedIds.has(vid)) return;
  const lang = String(tag?.language || '').trim() || 'Unknown';
  const country = !tag?.country || tag.country === 'Unknown' || isBroadCountry(tag.country) ? 'Unknown' : tag.country;
  const missingIssues = [];
  if (lang === 'Unknown') {
    missingIssues.push('vocal language missing (verify sung language vs pure instrumental music)');
  } else if (lang === 'Instrumental' && !EXPLICIT_INSTRUMENTAL_RE.test(`${srcTrack?.title || ''} ${srcTrack?.artist || ''}`)) {
    missingIssues.push('marked Instrumental without explicit cue — double-check if vocals are sung despite missing lyrics');
  }
  if (country === 'Unknown') {
    missingIssues.push('singer country/region missing');
  }
  if (missingIssues.length) {
    reviewNotes.push({ videoId: vid, reason: `Metadata check needed: ${missingIssues.join('; ')}.` });
    notedIds.add(vid);
  }
}

const SHARP_SONIC_PRIMARY_SLUGS = new Set([
  'techno_acid', 'hardstyle_hardbass', 'phonk', 'fashionable', 'post_punk_darkwave',
  'german_industrial_metal', 'american_psycho_numetal', 'nordic_shaman_folk', 'medieval_ritual_folk',
  'comedy_novelty', 'brazilian_bossa_mpb', 'afrobeats', 'reggae_dub', 'electro_swing',
  'eurodisco_80s', 'vocal_jazz_chanson', 'fallout_prewar', 'golden_america',
]);
const PINNED_SMALL_KEYS = new Set(['afrobeats', 'brazilian_bossa_mpb', 'electro_swing', 'reggae_dub', 'reg_georgia', 'reg_italy', 'reg_brazil', 'fallout_prewar', 'golden_america']);

const CULTURAL_SCENE_DEFS = [
  {
    slug: 'fallout_prewar',
    name: 'Fallout Pre-War Radio',
    category: 'era',
    description: 'Pre-war Atomic Cafe & Fallout radio vocal standards.',
    sceneRe: /\bfallout\b|\bpre-?war\b|\batomic\s+radio\b/i,
    textRe: /\b(?:the ink spots|skeeter davis|vera lynn|i don't want to see tomorrow|i don't want to set the world on fire|atom bomb baby|civilization \(bongo|into each life some rain)\b/i,
  },
  {
    slug: 'golden_america',
    name: 'Golden America',
    category: 'era',
    description: 'Rat Pack crooner and timeless American vocal standards.',
    sceneRe: /\bgolden\s+america\b|\brat\s+pack\b/i,
    textRe: /\b(?:frank sinatra|dean martin|tony bennett|michael buble|michael bublé|nat king cole)\b/i,
  },
  {
    slug: 'fashionable',
    name: 'Girlie Pop & Club Fashion',
    category: 'mood',
    description: 'Sleek avant-club, high-fashion alt-electronic and glam pop.',
    sceneRe: /\b(?:girlie|fashion|club-?fashion|cunty)\b/i,
  },
  {
    slug: 'post_punk_darkwave',
    name: 'Post-Punk, Darkwave & Emo',
    category: 'mood',
    description: 'Melancholic Doomer post-punk, coldwave, and gloomy darkwave.',
    sceneRe: /\bdoomer\b/i,
  },
  {
    slug: 'comedy_novelty',
    name: 'Comedy & Novelty',
    category: 'mood',
    description: 'Playful parodies, internet meme tracks, and comedy rap.',
    sceneRe: /\bmeme\b|\bcomedy\b/i,
  },
  {
    slug: 'medieval_ritual_folk',
    name: 'Medieval, Bardcore & Ritual Folk',
    category: 'genre',
    description: 'Tavern acoustic folk, sea shanties, and bardcore.',
    sceneRe: /\btavern\b|\bbardcore\b/i,
  },
];

/** Resolves a track's explicit AI `scene` cue or iconic cultural phenomenon marker into a canonical bucket descriptor without overriding locked pure Techno/Phonk/Hardstyle. */
function resolveCulturalSceneBucket(track, aiScene, info, parsedPrefs) {
  if (parsedPrefs.oldEuropeanMode === 'together' && isOldEuropeanTrack(track, info)) return null;
  if (['Techno', 'Acid', 'Hardstyle', 'Hardbass', 'Phonk', 'Baile Funk', 'Industrial Metal'].includes(info?.genre)) return null;
  const hay = `${track?.artist || ''} ${track?.title || ''}`;
  const sc = String(aiScene || '').trim();
  const hasExplicitScene = sc && !/^(?:none|unknown|n\/a)$/i.test(sc);
  for (const def of CULTURAL_SCENE_DEFS) {
    if ((hasExplicitScene && def.sceneRe.test(sc)) || (def.textRe && def.textRe.test(hay))) {
      const existing = BUCKET_BY_SLUG.get(def.slug);
      return existing || def;
    }
  }
  return null;
}

function ensureVibeBucket(vibeBuckets, bucket) {
  if (!bucket) return null;
  if (!vibeBuckets.has(bucket.slug)) vibeBuckets.set(bucket.slug, { ...bucket, trackIds: [] });
  return vibeBuckets.get(bucket.slug);
}

function ensureRegionBucket(regionBuckets, reg) {
  if (!reg) return null;
  if (!regionBuckets.has(reg.key)) {
    regionBuckets.set(reg.key, {
      key: reg.key,
      name: reg.name,
      category: reg.category,
      description: reg.description,
      reason: reg.reason,
      confidence: 'high',
      trackIds: [],
    });
  }
  return regionBuckets.get(reg.key);
}

/**
 * Balance Pass: folds sub-threshold playlists (`< minSize`) into broader parent region or sonic DNA buckets
 * instead of emitting tiny 3-5 track fragments, while respecting small user-pinned buckets down to `>= 5`.
 */
function applyBalancePass(vibeBuckets, regionBuckets, trackEntries, minSize, regionalDirs, parsedPrefs, opts) {
  const minFor = (key) => (PINNED_SMALL_KEYS.has(key) && minSize > 5 ? 5 : minSize);
  const { regionRegistry } = opts;

  for (const [key, grp] of [...regionBuckets.entries()]) {
    grp.trackIds = [...new Set(grp.trackIds)];
    if (grp.trackIds.length >= minFor(key)) continue;
    const rollup = REGIONAL_PARENT_ROLLUP.get(key);
    regionBuckets.delete(key);
    if (rollup && rollup.startsWith('sonic:')) {
      const targetBucket = BUCKET_BY_SLUG.get(rollup.slice(6));
      const dest = ensureVibeBucket(vibeBuckets, targetBucket);
      if (dest) dest.trackIds.push(...grp.trackIds);
    } else if (rollup && regionRegistry.has(rollup)) {
      const dest = ensureRegionBucket(regionBuckets, regionRegistry.get(rollup));
      if (dest) dest.trackIds.push(...grp.trackIds);
    } else {
      for (const vid of grp.trackIds) {
        const entry = trackEntries.get(vid);
        if (!entry) continue;
        const fallback = resolveVibeBucketForGenre(entry.refinedGenre) || (entry.info.genre !== 'Unknown' ? BUCKET_BY_SLUG.get('pop_hits') : null);
        const dest = ensureVibeBucket(vibeBuckets, fallback);
        if (dest) dest.trackIds.push(vid);
      }
    }
  }

  for (const [slug, grp] of [...vibeBuckets.entries()]) {
    grp.trackIds = [...new Set(grp.trackIds)];
    if (grp.trackIds.length >= minFor(slug)) continue;
    let cur = slug;
    let hops = 0;
    while (PARENT_BUCKET_FALLBACK.has(cur) && hops < 3) {
      cur = PARENT_BUCKET_FALLBACK.get(cur);
      hops++;
      const target = BUCKET_BY_SLUG.get(cur);
      if (!target) continue;
      const dest = ensureVibeBucket(vibeBuckets, target);
      if (dest && (dest.trackIds.length + grp.trackIds.length >= minFor(cur) || !PARENT_BUCKET_FALLBACK.has(cur))) {
        dest.trackIds.push(...grp.trackIds);
        vibeBuckets.delete(slug);
        break;
      }
    }
  }
}

/** Sorts track IDs inside one playlist using Emotion as secondary tie-breaker flow + summarizes top secondary axis. */
function finalizePlaylistDNA(name, category, description, rawReason, trackIds, trackEntries) {
  const deduped = [...new Set(trackIds)];
  deduped.sort((a, b) => {
    const ea = trackEntries.get(a);
    const eb = trackEntries.get(b);
    const ra = EMOTION_SORT_RANK.get(String(ea?.info?.emotion || 'Unknown').toLowerCase()) ?? 99;
    const rb = EMOTION_SORT_RANK.get(String(eb?.info?.emotion || 'Unknown').toLowerCase()) ?? 99;
    if (ra !== rb) return ra - rb;
    return `${ea?.track?.artist || ''} ${ea?.track?.title || ''}`.localeCompare(`${eb?.track?.artist || ''} ${eb?.track?.title || ''}`);
  });
  const secCounts = new Map();
  for (const vid of deduped) {
    const entry = trackEntries.get(vid);
    if (!entry) continue;
    const tag = category === 'country' || category === 'language' ? entry.refinedGenre : entry.info.emotion;
    if (tag && tag !== 'Unknown') secCounts.set(tag, (secCounts.get(tag) || 0) + 1);
  }
  const topSecondary = [...secCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([t]) => t).join(' / ');
  const suffix = topSecondary ? ` Secondary axis: ${topSecondary}.` : '';
  return { name, category, description, reason: `${rawReason}${suffix}`, confidence: 'high', trackIds: deduped };
}

/**
 * Deterministic Post-Classification Assignment Pass ("Playlist DNA + Balance Pass"):
 * routes classified tracks along Primary Axis (Signature Sonic DNA / Country / Language / Genre),
 * consolidates small fragments `< MIN_PLAYLIST_SIZE` into parent hubs, and orders tracks by Emotion flow.
 *
 * @param {Array<object>|null} classifiedTracks - Track classifications `{ videoId, genre, emotion, language, country, confidence, reason }`, or `null` for offline rule classification.
 * @param {Array<object>} [sourceTracks=[]] - Original source track list.
 * @param {string} [userRequest=''] - Optional prompt request.
 * @param {string} [playlistTitle=''] - Original source playlist title.
 * @param {object} [options={}] - Options including `preferences`, `engine`, `batchCount`, `unknownResolution`, `reviewNotes`, `summary`, `includeCountryBuckets`, `minPlaylistSize`.
 * @returns {object} Complete deterministic sorting plan.
 */
function buildDeterministicPlaylistPlan(classifiedTracks, sourceTracks = [], userRequest = '', playlistTitle = '', options = {}) {
  const savedPrefs = options?.preferences || '';
  const parsedPrefs = parseSortingPreferences(savedPrefs, userRequest);
  const requestedCountryKeys = new Set();
  for (const k of ['netherlands', 'sweden', 'belgium', 'austria', 'finland', 'denmark', 'norway', 'switzerland', 'japan', 'estonia', 'lithuania', 'slovenia']) {
    if (new RegExp(`\\b${k}\\b`, 'i').test(`${savedPrefs} ${userRequest}`)) requestedCountryKeys.add(k);
  }
  const parsedWithReq = { ...parsedPrefs, requestedCountryKeys };
  const regionalDirs = parseRegionalDirectives(savedPrefs, parsedPrefs);
  const req = String(userRequest || '').toLowerCase();
  const preferLang =
    parsedPrefs.separateLanguages === false
      ? false
      : parsedPrefs.separateLanguages === true || /\b(?:language|country|region|separate\s+lang)\b/.test(req) || sourceTracks.length >= 20;
  const includeCountryBuckets =
    typeof options.includeCountryBuckets === 'boolean'
      ? options.includeCountryBuckets
      : sourceTracks.length >= 20 || /\b(?:country|region)\b/.test(req);
  const allowDualPlacement = /\bboth\s+country\s+and\s+(?:sound|genre)\b/i.test(req);
  const usePlaylistDnaPrimary = sourceTracks.length >= 60 && !allowDualPlacement;

  const rawById = new Map((classifiedTracks || []).map((t) => [t.videoId || t.id || '', t]));
  const mergedInputTracks = sourceTracks.map((src) => {
    const vid = src.videoId || src.id || '';
    const ai = rawById.get(vid);
    if (!ai) return src;
    const genre = refineTrackGenre(src, ai.genre);
    const country = !ai.country || ai.country === 'Unknown' || isBroadCountry(ai.country) ? 'Unknown' : ai.country;
    return {
      ...src,
      genre,
      emotion: !ai.emotion || ai.emotion === 'Unknown' ? src.emotion : ai.emotion,
      language: !ai.language || ai.language === 'Unknown' ? src.language : ai.language,
      country: country === 'Unknown' ? (src.country || 'Unknown') : country,
      scene: ai.scene && !/^(?:none|unknown)$/i.test(ai.scene) ? ai.scene : (src.scene || ''),
      confidence: ai.confidence || src.confidence,
      reason: ai.reason || src.reason,
    };
  });

  const mergedById = new Map(mergedInputTracks.map((m) => [m.videoId || m.id || '', m]));
  const audit = auditPlaylist(mergedInputTracks, playlistTitle, { preferences: savedPrefs, userRequest });
  const classById = new Map();
  for (const t of audit.tracks) {
    const ai = rawById.get(t.videoId);
    const mergedScene = ai?.scene && !/^(?:none|unknown)$/i.test(ai.scene) ? ai.scene : (mergedById.get(t.videoId)?.scene || '');
    classById.set(t.videoId, ai ? { ...t, ...(mergedScene ? { scene: mergedScene } : {}), confidence: ai.confidence || t.confidence, reason: ai.reason || t.reason } : t);
  }
  const finalTracks = audit.tracks.map((t) => classById.get(t.videoId) || t);

  const duplicateIds = new Set(audit.duplicates.map((d) => d.videoId));
  const reviewNotes = [...(options.reviewNotes || [])];
  const notedIds = new Set(reviewNotes.map((r) => r.videoId));
  const addNote = (videoId, reason) => {
    if (videoId && !notedIds.has(videoId)) {
      reviewNotes.push({ videoId, reason });
      notedIds.add(videoId);
    }
  };
  for (const n of audit.nonSongs) addNote(n.videoId, `Non-song quarantined (${n.issue}) — excluded from cohesive playlists.`);
  for (const d of audit.duplicates) addNote(d.videoId, `Duplicate of another upload (${d.duplicateOfVideoId}) — skipped to prevent repeats.`);
  for (const l of audit.languageMismatches) addNote(l.videoId, `Language mismatch: ${l.actualLanguage} inside expected ${l.expectedLanguages.join('/')}.`);
  for (const c of audit.countryMismatches) addNote(c.videoId, `Country mismatch: ${c.actualCountry} inside expected ${c.expectedCountries.join('/')}.`);

  const vibeBuckets = new Map();
  const regionBuckets = new Map();
  const regionRegistry = new Map();
  const trackEntries = new Map();
  const oldEuropeanMeta = {
    slug: 'old_european_classics',
    name: 'Old European Classics',
    category: 'era',
    description: 'Classic European Chanson, Eurodisco, Estrada, and vintage standards grouped together per your preferences.',
  };

  for (const track of mergedInputTracks) {
    const vid = track.videoId || track.id || '';
    const info = classById.get(vid);
    if (!info || info.nonSongReason || duplicateIds.has(vid)) continue;
    const refinedGenre = refineTrackGenre(track, info.genre);
    trackEntries.set(vid, { track, info, refinedGenre });

    const reg = resolveRegionalBucket(track, info, refinedGenre, parsedWithReq, regionalDirs, {
      preferLang,
      includeCountryBuckets,
      pruneUnrequestedExporters: sourceTracks.length >= 60,
    });
    if (reg && !regionRegistry.has(reg.key)) regionRegistry.set(reg.key, reg);

    const isOldEuro = parsedPrefs.oldEuropeanMode === 'together' && isOldEuropeanTrack(track, info);
    const sceneBucket = resolveCulturalSceneBucket(track, info.scene || rawById.get(vid)?.scene, info, parsedPrefs);
    const vibeBucket = isOldEuro ? oldEuropeanMeta : (sceneBucket || resolveVibeBucketForGenre(refinedGenre));

    if (usePlaylistDnaPrimary) {
      if (vibeBucket && (isOldEuro || SHARP_SONIC_PRIMARY_SLUGS.has(vibeBucket.slug))) {
        ensureVibeBucket(vibeBuckets, vibeBucket).trackIds.push(vid);
      } else if (reg) {
        ensureRegionBucket(regionBuckets, reg).trackIds.push(vid);
      } else if (vibeBucket) {
        ensureVibeBucket(vibeBuckets, vibeBucket).trackIds.push(vid);
      }
    } else {
      if (vibeBucket) ensureVibeBucket(vibeBuckets, vibeBucket).trackIds.push(vid);
      if (reg) ensureRegionBucket(regionBuckets, reg).trackIds.push(vid);
    }
  }

  const minCluster = typeof options.minPlaylistSize === 'number'
    ? options.minPlaylistSize
    : (classifiedTracks && sourceTracks.length >= 100 ? 12 : sourceTracks.length >= 25 ? 3 : 2);
  applyBalancePass(vibeBuckets, regionBuckets, trackEntries, minCluster, regionalDirs, parsedPrefs, { regionRegistry });

  const playlists = [];
  const minFor = (key) => (PINNED_SMALL_KEYS.has(key) && minCluster > 5 ? 5 : minCluster);
  for (const grp of vibeBuckets.values()) {
    const deduped = [...new Set(grp.trackIds)];
    if (deduped.length >= minFor(grp.slug)) {
      const rawReason = grp.slug === 'old_european_classics'
        ? `Grouped ${deduped.length} classic European tracks together per your saved preference.`
        : `Cohesive ${grp.name} cluster (${deduped.length} tracks) organized by sonic DNA.`;
      playlists.push(finalizePlaylistDNA(grp.name, grp.category, grp.description, rawReason, deduped, trackEntries));
    }
  }
  for (const grp of regionBuckets.values()) {
    const deduped = [...new Set(grp.trackIds)];
    if (deduped.length >= minFor(grp.key)) {
      playlists.push(finalizePlaylistDNA(grp.name, grp.category, grp.description, grp.reason, deduped, trackEntries));
    }
  }
  playlists.sort((a, b) => b.trackIds.length - a.trackIds.length);
  const capped = playlists.slice(0, MAX_SORTED_PLAYLISTS);

  const groupedSet = new Set(capped.flatMap((p) => p.trackIds));
  for (const [vid, { track, info }] of trackEntries.entries()) {
    if (classifiedTracks) appendMetadataReviewNote(reviewNotes, notedIds, info, track);
    if (!groupedSet.has(vid)) {
      addNote(vid, `Kept unassigned as an isolated singleton (${info.genre}, ${info.language}) instead of forcing a vibe clash.`);
    }
  }

  const engine = options.engine || (classifiedTracks ? 'hybrid-llm+rules' : 'built-in-rules');
  const defaultSummary = engine === 'built-in-rules'
    ? `Built-in Smart Engine analyzed ${sourceTracks.length} tracks: ${capped.length} cohesive playlist(s), ${audit.vibeClashes.length} vibe clash(es) flagged, ${audit.nonSongs.length} non-song(s) & ${audit.duplicates.length} duplicate(s) quarantined.`
    : `Classified ${sourceTracks.length} tracks and deterministically grouped ${groupedSet.size} tracks across ${capped.length} cohesive playlist(s) (${audit.nonSongs.length} non-song(s) & ${audit.duplicates.length} duplicate(s) quarantined).`;

  return {
    summary: options.summary || defaultSummary,
    analyzed: sourceTracks.length,
    batchCount: options.batchCount || 0,
    engine,
    ...(options.unknownResolution ? { unknownResolution: options.unknownResolution } : {}),
    appliedPreferences: audit.appliedPreferences,
    audit,
    tracks: finalTracks,
    playlists: capped,
    reviewNotes,
  };
}

/**
 * Generates coherent playlist suggestions completely offline (0 AI keys) from audit buckets and vocal-language clusters,
 * honoring saved user preferences from the database as well as per-run request hints.
 *
 * @param {Array<object>} [tracks=[]] - Input playlist tracks.
 * @param {string} [userRequest=''] - Optional request hint (`"language"`, `"country"`, etc.).
 * @param {string} [playlistTitle=''] - Original playlist name.
 * @param {{preferences?: string}} [options={}] - Saved per-user preferences passed from Postgres/session.
 * @returns {object} Structured sorting plan matching Hybrid AI output format (`tracks`, `playlists`, `reviewNotes`, `audit`, `appliedPreferences`).
 */
function buildSmartPlaylistPlan(tracks = [], userRequest = '', playlistTitle = '', options = {}) {
  return buildDeterministicPlaylistPlan(null, tracks, userRequest, playlistTitle, {
    ...options,
    engine: 'built-in-rules',
    includeCountryBuckets: /\b(?:country|region)\b/i.test(String(userRequest || '')),
  });
}

/**
 * Post-validates LLM-generated tags and playlist proposals against taxonomy, duplicate, non-song, and vibe-separation rules,
 * respecting explicit per-user preferences so guardrails do not override deliberate user choices.
 *
 * @param {object} rawPlan - Merged LLM output from `ai-provider.js`.
 * @param {Array<object>} sourceTracks - Original playlist track list.
 * @param {string} [playlistTitle=''] - Original source playlist title.
 * @param {{preferences?: string, userRequest?: string}} [options={}] - User preferences & prompt context.
 * @returns {object} Guardrail-verified plan with final `audit` report and `appliedPreferences` attached.
 */
function validateAndEnrichPlan(rawPlan, sourceTracks, playlistTitle = '', options = {}) {
  const prefOpts = { preferences: options?.preferences || '', userRequest: options?.userRequest || '' };
  const parsedPrefs = parseSortingPreferences(prefOpts.preferences, prefOpts.userRequest);
  const trackById = new Map(sourceTracks.map((t) => [t.videoId || t.id || '', t]));
  const reviewNotes = [...(rawPlan.reviewNotes || [])];
  const notedIds = new Set(reviewNotes.map((r) => r.videoId));
  const enrichedTracks = (rawPlan.tracks || []).map((t) => {
    const src = trackById.get(t.videoId) || {};
    const genre = normalizeGenre(t.genre);
    const country = !t.country || t.country === 'Unknown' || isBroadCountry(t.country) ? 'Unknown' : t.country;
    const ns = detectNonSong(src);
    if (ns && !notedIds.has(t.videoId)) {
      reviewNotes.push({ videoId: t.videoId, reason: `Non-song quarantined (${ns}).` });
      notedIds.add(t.videoId);
    } else if (!ns) {
      appendMetadataReviewNote(reviewNotes, notedIds, { ...t, genre, country }, src);
    }
    return { ...t, genre, country };
  });
  // Map track classifications by videoId once (`O(1)` lookup inside loops instead of `O(N)` `.find()`).
  const enrichedById = new Map(enrichedTracks.map((x) => [x.videoId, x]));

  // Merge groups by normalized playlist title across splits/batches so identical split names combine cleanly instead of duplicating.
  const mergedPlaylists = new Map();
  // Collect tracks left behind by per-playlist auto-splits so matching genres across batches reunite cleanly instead of being dropped.
  const crossSplitRemainders = [];
  for (const pl of rawPlan.playlists || []) {
    const items = (pl.trackIds || []).map((id) => trackById.get(id)).filter(Boolean);
    const plAudit = auditPlaylist(
      items.map((item) => {
        const tag = enrichedById.get(item.videoId || item.id);
        return tag ? { ...item, ...tag } : item;
      }),
      pl.name,
      prefOpts
    );
    const dupSet = new Set(plAudit.duplicates.map((d) => d.videoId));
    const nsSet = new Set(plAudit.nonSongs.map((n) => n.videoId));
    const filteredIds = [...new Set((pl.trackIds || []).filter((id) => trackById.has(id) && !dupSet.has(id) && !nsSet.has(id)))];
    if (!filteredIds.length) continue;

    if (parsedPrefs.allowMixedVibes) {
      mergeOutputPlaylist(mergedPlaylists, { ...pl, trackIds: filteredIds });
      continue;
    }

    // Preserve regional/country and vocal-language playlists rather than shattering cultural groupings by BPM/genre.
    if (isRegionalOrLanguageGroup(pl, parsedPrefs)) {
      if (pl.category === 'language' && parsedPrefs.separateLanguages === true && resolvePlaylistScope(pl.name, parsedPrefs).mode === 'none' && !REGIONAL_NAME_RE.test(pl.name || '')) {
        const langSplits = splitMixedLanguageCatchAll(pl, filteredIds, enrichedById);
        if (langSplits) {
          for (const split of langSplits) mergeOutputPlaylist(mergedPlaylists, split);
          continue;
        }
      }
      mergeOutputPlaylist(mergedPlaylists, { ...pl, trackIds: filteredIds });
      continue;
    }

    // Auto-split mixed catch-all playlists when >= 1 cohesive sub-bucket exists and vibe clashes remain, sending outliers to cross-batch remainders.
    if (plAudit.vibeClashes.length > 0 && plAudit.recommendedSplits.length >= 1) {
      const coveredBySplits = new Set();
      for (const split of plAudit.recommendedSplits) {
        for (const id of split.trackIds) coveredBySplits.add(id);
        mergeOutputPlaylist(mergedPlaylists, {
          name: split.name,
          category: split.category,
          description: split.description,
          reason: `Auto-split from '${pl.name}' to resolve ${plAudit.vibeClashes.length} vibe clash(es).`,
          confidence: 'high',
          trackIds: split.trackIds,
        });
      }
      for (const id of filteredIds) {
        if (!coveredBySplits.has(id)) crossSplitRemainders.push({ id, sourceName: pl.name });
      }
      continue;
    }

    mergeOutputPlaylist(mergedPlaylists, { ...pl, trackIds: filteredIds });
  }

  // Merge single-track auto-split remainders into already-created genre buckets or new >=2 track clusters.
  const remainderBuckets = new Map();
  for (const { id, sourceName } of crossSplitRemainders) {
    const genre = enrichedById.get(id)?.genre;
    if (!genre || genre === 'Unknown') continue;
    const knownBucket = GENRE_BUCKET_BY_GENRE.get(genre.toLowerCase());
    const targetName = knownBucket?.name || genre;
    const targetKey = cleanAlnum(targetName);
    if (mergedPlaylists.has(targetKey)) {
      mergeOutputPlaylist(mergedPlaylists, { name: targetName, trackIds: [id] });
      continue;
    }
    if (!remainderBuckets.has(targetKey)) {
      remainderBuckets.set(targetKey, {
        name: targetName,
        category: knownBucket?.category || 'genre',
        description: knownBucket?.description || `${targetName} tracks grouped across cleaned catch-all splits.`,
        reason: `Merged ${targetName} tracks extracted from mixed '${sourceName}' playlists.`,
        confidence: 'medium',
        trackIds: [],
      });
    }
    remainderBuckets.get(targetKey).trackIds.push(id);
  }
  for (const grp of remainderBuckets.values()) {
    if (grp.trackIds.length >= 2) mergeOutputPlaylist(mergedPlaylists, grp);
  }

  const finalPlaylists = [...mergedPlaylists.values()]
    .sort((a, b) => b.trackIds.length - a.trackIds.length)
    .slice(0, MAX_SORTED_PLAYLISTS);

  const mergedAudit = auditPlaylist(
    sourceTracks.map((item) => {
      const tag = enrichedById.get(item.videoId || item.id);
      return tag ? { ...item, ...tag } : item;
    }),
    playlistTitle,
    prefOpts
  );
  return {
    ...rawPlan,
    appliedPreferences: mergedAudit.appliedPreferences,
    tracks: enrichedTracks,
    playlists: finalPlaylists,
    reviewNotes,
    audit: mergedAudit,
  };
}

const LOCKED_TITLE_RE = /^phonk$/i;
const BROAD_DONOR_TITLE_RE = /\b(?:pop (?:&|and) ballads|pop hits|electropop|hip-hop|gangsta rap|vocal jazz|1960s chanson|folk rock|acoustic|alternative|medieval)\b/i;

/** Returns true when an AI-suggested cultural title violates user boundaries (Phonk splits, Country+Pop, Country+Techno, or broad regions). */
function isForbiddenCulturalTitle(title) {
  const t = String(title || '').trim();
  if (!t || t.length > 80) return true;
  if (/\b(?:brazilian|drift|russian)\s+ph[ou]nk\b/i.test(t)) return true;
  if (/\b(?:korean|american|chinese|russian|japanese|french|german|british|uk|indian)\s+pop\b/i.test(t)) return true;
  if (/\b(?:turkish|russian|german)\s+(?:hard\s+)?techno\b/i.test(t)) return true;
  return BROAD_COUNTRY_BAN.has(t.toLowerCase()) || /\brussia & eastern europe\b|\bbalkans & caucasus\b/i.test(t);
}

/**
 * Applies AI-suggested cultural titles (`renames`) and micro-phenomenon playlists (`spotlights`) deterministically,
 * enforcing user guardrails (unified Phonk, no Country-Pop splits), anti-hallucination ID filtering, min cluster size,
 * and Emotion tie-breaker sorting.
 */
function applyCulturalCuration(plan, curation = {}, sourceTracks = [], options = {}) {
  if (!plan || !Array.isArray(plan.playlists) || !curation) return plan;
  const audit = plan.audit || {};
  const blockedIds = new Set([
    ...(audit.nonSongs || []).map((n) => n.videoId),
    ...(audit.duplicates || []).map((d) => d.videoId),
  ]);
  const srcById = new Map(sourceTracks.map((t) => [t.videoId || t.id || '', t]));
  const trackEntries = new Map();
  for (const t of plan.tracks || []) {
    if (!t.videoId || blockedIds.has(t.videoId) || t.nonSongReason) continue;
    trackEntries.set(t.videoId, { track: srcById.get(t.videoId) || t, info: t, refinedGenre: t.genre || 'Unknown' });
  }

  const playlists = plan.playlists.map((p) => ({ ...p, trackIds: [...(p.trackIds || [])] }));
  const usedNames = new Set(playlists.map((p) => cleanAlnum(p.name)));
  let renamedCount = 0;

  // 1. Apply safe cultural renames to non-country/non-locked clusters.
  const renameMap = new Map();
  for (const r of curation.renames || []) {
    const curKey = cleanAlnum(r?.currentName);
    const nextTitle = String(r?.culturalTitle || '').trim().slice(0, 80);
    if (curKey && nextTitle && !isForbiddenCulturalTitle(nextTitle)) renameMap.set(curKey, r);
  }
  for (const pl of playlists) {
    if (pl.category === 'country' || pl.category === 'language' || LOCKED_TITLE_RE.test(pl.name)) continue;
    const match = renameMap.get(cleanAlnum(pl.name));
    if (!match) continue;
    const nextTitle = String(match.culturalTitle || '').trim().slice(0, 80);
    const nextKey = cleanAlnum(nextTitle);
    if (!nextKey || (nextKey !== cleanAlnum(pl.name) && usedNames.has(nextKey))) continue;
    usedNames.delete(cleanAlnum(pl.name));
    usedNames.add(nextKey);
    pl.name = nextTitle;
    if (match.description) pl.description = String(match.description).trim().slice(0, 180);
    if (match.reason) pl.reason = `${String(match.reason).trim().slice(0, 220)} (AI cultural title; ${pl.trackIds.length} tracks).`;
    renamedCount++;
  }

  // 2. Merge validated cultural spotlights and extract spotted tracks from broad generic donor buckets.
  const minSpotlight = typeof options.minSpotlight === 'number'
    ? options.minSpotlight
    : (trackEntries.size >= 100 ? 5 : trackEntries.size >= 25 ? 4 : 3);
  const spotlightGroups = new Map();
  for (const s of curation.spotlights || []) {
    const title = String(s?.title || '').trim().slice(0, 80);
    if (isForbiddenCulturalTitle(title)) continue;
    const validIds = [...new Set((s.trackIds || []).filter((id) => trackEntries.has(id)))];
    if (!validIds.length) continue;
    const key = cleanAlnum(title);
    if (!spotlightGroups.has(key)) {
      spotlightGroups.set(key, {
        name: title,
        category: ['genre', 'mood', 'era', 'custom'].includes(s.category) ? s.category : 'mood',
        description: String(s.description || `${title} cultural spotlight.`).slice(0, 180),
        reason: String(s.reason || `Cultural phenomenon curated into ${title}.`).slice(0, 200),
        trackIds: [],
      });
    }
    spotlightGroups.get(key).trackIds.push(...validIds);
  }

  const spottedIds = new Set();
  const minDonorKeep = trackEntries.size >= 100 ? 10 : 3;
  for (const [key, sp] of spotlightGroups.entries()) {
    sp.trackIds = [...new Set(sp.trackIds)];
    if (sp.trackIds.length < minSpotlight) continue;
    for (const id of sp.trackIds) spottedIds.add(id);

    const existing = playlists.find((p) => cleanAlnum(p.name) === key);
    if (existing) {
      const mergedIds = [...new Set([...existing.trackIds, ...sp.trackIds])];
      Object.assign(existing, finalizePlaylistDNA(existing.name, existing.category, sp.description || existing.description, sp.reason, mergedIds, trackEntries));
    } else {
      playlists.push(finalizePlaylistDNA(sp.name, sp.category, sp.description, sp.reason, sp.trackIds, trackEntries));
    }
  }

  // Remove tracks now spotlighted from broad generic donor catch-alls (Pop & Ballads, Electropop, Vocal Jazz, Hip-Hop, etc.).
  const cleanedPlaylists = [];
  if (spottedIds.size > 0) {
    for (const pl of playlists) {
      if (!spotlightGroups.has(cleanAlnum(pl.name)) && BROAD_DONOR_TITLE_RE.test(pl.name)) {
        const remaining = pl.trackIds.filter((id) => !spottedIds.has(id));
        if (remaining.length >= minDonorKeep) cleanedPlaylists.push({ ...pl, trackIds: remaining });
      } else {
        cleanedPlaylists.push(pl);
      }
    }
  } else {
    cleanedPlaylists.push(...playlists);
  }

  cleanedPlaylists.sort((a, b) => b.trackIds.length - a.trackIds.length);
  const capped = cleanedPlaylists.slice(0, MAX_SORTED_PLAYLISTS);
  const groupedSet = new Set(capped.flatMap((p) => p.trackIds));
  const reviewNotes = (plan.reviewNotes || []).filter(
    (note) => !(groupedSet.has(note.videoId) && /^Kept unassigned as an isolated singleton/i.test(note.reason || ''))
  );

  return {
    ...plan,
    playlists: capped,
    reviewNotes,
    culturalCuration: {
      renamedCount,
      spotlightsApplied: [...spotlightGroups.values()].filter((s) => s.trackIds.length >= minSpotlight).length,
      tracksSpotted: spottedIds.size,
    },
  };
}

module.exports = {
  taxonomy,
  normalizeGenre,
  isBroadCountry,
  vibeFamilyForGenre,
  cleanAlnum,
  primaryArtistToken,
  canonicalSongKey,
  detectScriptLanguage,
  detectNonSong,
  classifyTrack,
  parseSortingPreferences,
  auditPlaylist,
  buildDeterministicPlaylistPlan,
  applyCulturalCuration,
  buildSmartPlaylistPlan,
  validateAndEnrichPlan,
};
