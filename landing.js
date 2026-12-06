/*
 * Public Marketing Landing Page Controller (Browser)
 *
 * Responsibility: Populates all marketing copy, comparison tables, FAQs, SVG service marks,
 * and the interactive 3-scene hero demo on `/` (`landing.html`), and forwards returning OAuth
 * redirects (`/?connected=...` / `/?auth=...`) on to `/app`.
 *
 * Role in app: Runs strictly in the browser — it CANNOT read `.env`, open ports, or hold secrets
 * (all OAuth/API secrets stay on `server.js`).
 *
 * Main flow:
 *   1. Define centralized `COPY` strings and sample animation data.
 *   2. Redirect returning OAuth callbacks immediately via `forwardAuthReturn()`.
 *   3. Hydrate `[data-copy]` and `[data-href]` DOM slots safely with `textContent` (`fillCopy()`).
 *   4. Render steps, match ladder, comparison table, services grid, trust points, FAQ, and demo tabs.
 *   5. Run the hero scene timer (`showScene()` / `restartTimer()`), respecting OS reduced-motion settings.
 *
 * Prerequisite concepts: DOM queries & `createElement`, XSS-safe `textContent`, SVG logos, `prefers-reduced-motion`.
 */
/* Marketing copy lives in this file. Edit strings here; the page reads them on load.
   Routes for the other agent's auth work are COPY.routes.signup and COPY.routes.signin. */

// ─────────────────────────────────────────────
// Centralized marketing copy & sample demo data
// ─────────────────────────────────────────────

// FIXME: Draft editorial review markers (`confirm` list and `match.placeholder`) remain inside `COPY` below; they are currently unrendered in the DOM, but should be cleaned up once copy is finalized.
const COPY = {
  brand: 'migrate',
  routes: {
    signup: '/signup',
    signin: '/signin',
    privacy: '/privacy.html',
    terms: '/terms.html',
    youtube: 'https://www.youtube.com/t/terms',
    how: '#how',
  },
  nav: { signIn: 'Sign in', signUp: 'Sign up' },
  hero: {
    eyebrow: '',
    title: 'Your whole library, sorted into playlists that make sense, and moved where you want it.',
    lede: 'We group every song by genre, mood, country, and language, then move it to your new service or tidy the one you have. You review every playlist before anything is added, moved, or cleaned up.',
    primary: 'Connect your library',
    secondary: 'See how it works',
    fine: 'The animation is a sample. No account is connected.',
  },
  how: {
    eyebrow: '',
    title: 'How it works',
    steps: [
      { n: '1', title: 'Connect your library', body: 'Sign in to the service you use now. If you\'re moving, connect the one you\'re going to as well.' },
      { n: '2', title: 'Review what we found', body: 'We match your songs and draft smart playlists from your whole library, grouped by genre, mood, country, and language. You see the matches, and every song we couldn\'t match, before anything is written.' },
      { n: '3', title: 'Approve, then we make the change', body: 'When you\'re happy, we create those playlists on the destination, or apply the cleanup you approved on the library you already have.' },
    ],
  },
  match: {
    eyebrow: '',
    title: 'We look for the song, not just the first search result.',
    lede: 'Switching services shouldn\'t mean a quieter library. Typical transfers miss songs when the exact listing isn\'t found, or they grab a live cut, a lyric video, or a random compilation instead of the recording you actually saved. Our search is built to recover more of what you already own: ISRC first (the standard code for one specific recording, used before a name search); then alternate versions (another official version of the same recording rather than stopping at not found); greyed-out and unavailable tracks are included in the search, not skipped; unmatched songs stay visible, and we never hide them or mark the transfer done as if complete. We will not guess a success rate here.',
    placeholder: '[PLACEHOLDER: real match rate once measured]',
    steps: [
      { k: '1', title: 'ISRC first', body: 'The standard code for one specific recording, used before a name search.' },
      { k: '2', title: 'Alternate versions', body: 'Another official version of the same recording, rather than stopping at not found.' },
      { k: '3', title: 'Greyed-out tracks stay in the search', body: 'Unavailable tracks are included, not skipped.' },
      { k: '4', title: 'Unmatched songs stay visible', body: 'We never hide them, or mark the transfer done as if it were complete.' },
    ],
  },
  group: {
    eyebrow: '',
    title: 'Every song, grouped, and nothing changes until you say so.',
    lede: 'A transfer that only copies the playlists you already have leaves the rest of your library as a pile of likes and loose tracks. We take the whole library and draft playlists grouped by genre, mood, country, and language. You see those draft playlists first. You can keep, edit, or discard them. No playlist is created, no track is moved, and no cleanup is applied until you review and approve. This is grouping of music you already have, not a generated mix of new recommendations.',
    trackTitle: '밤양갱',
    trackArtist: '비비',
    tags: [
      { k: 'Genre', v: 'K-pop' },
      { k: 'Mood', v: 'Bright' },
      { k: 'Country', v: 'Korea' },
      { k: 'Language', v: 'Korean' },
    ],
    playlist: 'Korean · bright',
    playlistMeta: 'Draft playlist · not created until you approve',
  },
  compare: {
    eyebrow: '',
    title: 'How this is different from a typical transfer',
    lede: 'Plenty of tools will copy a playlist from one service to another. That\'s useful, and it\'s not all we do. Here\'s how we differ from a typical transfer tool, in terms we can stand behind.',
    caption: 'migrate compared with a typical transfer tool',
    colTopic: '',
    colTypical: 'A typical transfer tool',
    colUs: 'migrate',
    close: 'A typical tool can still be a good choice if you only need to copy a short playlist as-is. If you care about the songs that usually go missing, or you want the rest of your library organized, not just duplicated, this is built for that.',
    rows: [
      ['What gets copied', 'Your existing playlists, and often liked songs or albums', 'That, and smart playlists drafted from your whole library, grouped by genre, mood, country, and language.'],
      ['When a song is hard to find', 'Many tools match on title, artist, album, sometimes ISRC, then leave misses for you to fix by hand', 'ISRC first, then alternate versions, including greyed-out or unavailable tracks. We show unmatched songs instead of hiding them.'],
      ['Organizing the library', 'Typical tools keep your playlists as they are', 'Draft playlists from your existing library, grouped for you to review before any change.'],
      ['When something is written', 'Some tools write as soon as the transfer runs', 'We wait for your approval before creating playlists or applying cleanup.'],
    ],
  },
  services: {
    eyebrow: '',
    title: 'Services you can connect',
    lede: 'You can move music to or from YouTube Music, Spotify, Apple Music, QQ Music, and NetEase Cloud Music, and you can start from a file import. What we can read or write depends on the service. We\'ll show you what\'s available when you connect. The marks here are drawn for migrate. They are not official logos.',
    items: [
      { id: 'yt', name: 'YouTube Music' },
      { id: 'sp', name: 'Spotify' },
      { id: 'am', name: 'Apple Music' },
      { id: 'qq', name: 'QQ Music' },
      { id: 'ne', name: 'NetEase Cloud Music' },
      { id: 'file', name: 'File import' },
    ],
  },
  trust: {
    eyebrow: '',
    title: 'Your library stays yours.',
    privacy: 'Privacy policy',
    terms: 'Terms',
    items: [
      { body: 'You sign in with the music service itself. We never ask for your streaming password.' },
      { body: 'We do not download, store, or stream your audio files. A transfer copies information about your music (titles, artists, and the playlists you approve) so the destination service can play its own catalog.' },
      { body: 'We don\'t create playlists, move tracks, or clean up a library until you approve the draft.' },
      { body: 'You can disconnect a music service at any time.' },
    ],
  },
  faq: {
    eyebrow: '',
    title: 'Questions',
    items: [
      { q: 'Which music services can I use?', a: 'You can move music to or from YouTube Music, Spotify, Apple Music, QQ Music, and NetEase Cloud Music, and you can start from a file import. What we can read or write depends on the service. We\'ll show you what\'s available when you connect.' },
      { q: 'Will you change or delete anything in my old library without asking?', a: 'No. We don\'t write anything, on the service you\'re leaving or the one you\'re moving to, until you review the draft and approve it. A transfer copies your music to the new service. It does not take it down from the old one unless you later approve a cleanup.' },
      { q: 'What happens if a song can\'t be found?', a: 'We keep looking past a failed exact match: ISRC first, then alternate versions, including tracks that appear greyed out or unavailable. If we still can\'t match a song, we show it to you instead of hiding it. Some recordings simply aren\'t in the destination catalog, or aren\'t available in your country. Those will stay on the unmatched list.' },
      { q: 'How do the smart playlists work?', a: 'We group every song in your library by genre, mood, country, and language, and we put those groups in front of you as draft playlists. You decide what to keep before any playlist is created. This uses music you already have. It is not a list of new recommendations.' },
      { q: 'Can I tidy my current library without switching services?', a: 'Yes. If you want to stay where you are, you can use the same review flow to organize or clean up that library. Nothing is changed until you approve it.' },
      { q: 'How do you handle my account and library data?', a: 'You authorize access through the music service\'s own sign-in. We don\'t ask for your streaming password, and we don\'t store your audio. The details are in our privacy policy.' },
    ],
  },
  close: {
    title: 'Ready to see what your library looks like, organized?',
    lede: 'Connect your account, review the matches and the draft playlists, and approve the change only when you\'re ready.',
    primary: 'Connect your library',
    secondary: 'See how it works',
    fine: 'You can disconnect at any time. We don\'t change your library until you approve.',
  },
  confirm: [
    '[CONFIRM: file import is a source, and which formats that import accepts]',
    '[CONFIRM: which services support transfer, and which support cleanup without switching]',
    '[CONFIRM: nothing is written, on the source or the destination, until the draft is approved]',
    '[CONFIRM: matching tries ISRC before a name search, and on which services that lookup exists]',
    '[CONFIRM: alternate versions means another official version of the same recording, and lyric videos and unofficial uploads are never auto-picked]',
    '[CONFIRM: greyed-out and unavailable tracks are included in the search, not skipped]',
    '[CONFIRM: unmatched songs stay in a visible list, and low-confidence matches are flagged separately]',
    '[CONFIRM: draft groups can be kept, edited, or discarded]',
    '[CONFIRM: drafts are built only from the listener\'s own library, not from new recommendations]',
    '[CONFIRM: liked songs, albums, and artists can be moved, and on which services]',
    '[CONFIRM: sign-in is the music service\'s own OAuth flow, and we never ask for the streaming password]',
    '[CONFIRM: audio files are not downloaded, stored, or streamed, and which metadata is retained]',
    '[CONFIRM: disconnecting or revoking access deletes the tokens]',
    '[CONFIRM: how tokens are stored, encrypted, and how long they are kept]',
    '[CONFIRM: how long metadata is kept, and that it is not sold]',
    '[CONFIRM: the exact service list and which direction each one supports]',
    '[CONFIRM: a transfer reads the source and does not remove it unless a later cleanup is approved]',
    '[CONFIRM: how genre, mood, country, and language grouping is produced]',
    '[CONFIRM: what the first screen is after sign-in]',
    '[PLACEHOLDER: real match rate once measured]',
  ],
  footer: {
    privacy: 'Privacy',
    terms: 'Terms',
    youtube: 'YouTube Terms',
    note: 'YouTube content is shown with attribution. Catalog matches are for the transfer you review. They are not used to train a model by this app.',
  },
  demo: {
    label: 'Sample',
    scenes: [
      { id: 'mess', label: 'Liked songs' },
      { id: 'group', label: 'Grouped' },
      { id: 'move', label: 'Migration' },
    ],
    messyTitle: 'Liked songs',
    messyNote: 'Mixed genres, languages, and a set that is not a song.',
    songs: [
      { title: 'Last Last', artist: 'Burna Boy' },
      { title: 'Garota de Ipanema', artist: 'Tom Jobim' },
      { title: '밤양갱', artist: '비비' },
      { title: '晴天', artist: '周杰倫' },
      { title: 'Boiler Room DJ set', artist: 'Resident DJ' },
    ],
    groupsTitle: 'Suggested playlists',
    groups: [
      { name: 'Germany', meta: 'Country', tone: 'de' },
      { name: 'Chill', meta: 'Mood', tone: 'chill' },
      { name: 'K-pop', meta: 'Genre · Korean', tone: 'kpop' },
    ],
    moveTitle: 'Spotify · private playlist',
    counts: [
      { n: '3', label: 'Matched', kind: 'matched' },
      { n: '1', label: 'Needs review', kind: 'review' },
      { n: '1', label: 'Unmatched', kind: 'unmatched' },
    ],
    rows: [
      { title: 'Last Last', detail: 'ISRC match', kind: 'matched' },
      { title: '밤양갱', detail: 'ISRC match', kind: 'matched' },
      { title: '晴天', detail: 'ISRC match', kind: 'matched' },
      { title: 'Garota de Ipanema', detail: 'Live version · review', kind: 'review' },
      { title: 'Boiler Room DJ set', detail: 'No catalog result', kind: 'unmatched' },
    ],
  },
};

// ─────────────────────────────────────────────
// DOM selectors & declarative copy binding helpers
// ─────────────────────────────────────────────

/**
 * Selects the first DOM element matching `sel` inside `root`.
 *
 * @param {string} sel - CSS selector string.
 * @param {ParentNode} [root=document] - Container element to search within.
 * @returns {Element|null} First matching element, or null if missing.
 */
const $ = (sel, root = document) => root.querySelector(sel);

/**
 * Selects all matching DOM elements as a standard JavaScript Array (instead of a NodeList).
 *
 * @param {string} sel - CSS selector string.
 * @param {ParentNode} [root=document] - Container element to search within.
 * @returns {Array<Element>} Matching elements array.
 */
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/**
 * Resolves a dot-separated lookup path (like `'hero.title'`) against the `COPY` dictionary.
 *
 * @param {string} path - Dot-delimited key path.
 * @returns {*} Looked-up string, object, or array, or undefined if missing.
 */
function read(path) {
  return path.split('.').reduce((obj, key) => (obj == null ? obj : obj[key]), COPY);
}

/**
 * Strips any internal `[CONFIRM: ...]` draft review wrappers so copy renders cleanly in the UI.
 *
 * @param {*} value - Raw string from `COPY`.
 * @returns {string} Display-ready copy text.
 */
function visible(value) {
  // Matches draft wrapper markers like `[CONFIRM: file import works]` and keeps only the inner text.
  return String(value).replace(/\[CONFIRM:\s*([^\]]*)\]/g, '$1');
}

/**
 * Pattern: Declarative DOM hydration — populates every `[data-copy]` text node and `[data-href]` link from `COPY`.
 * Uses `textContent` (never `innerHTML`) so copy strings cannot accidentally inject raw HTML.
 *
 * @returns {void}
 */
function fillCopy() {
  $$('[data-copy]').forEach((node) => {
    const value = read(node.dataset.copy);
    if (typeof value === 'string') node.textContent = visible(value);
  });
  $$('[data-href]').forEach((node) => {
    const href = read(node.dataset.href);
    if (typeof href === 'string') node.setAttribute('href', href);
  });
  document.title = `${visible(COPY.hero.title)} — ${COPY.brand}`;
}

/**
 * Creates a DOM element with optional CSS class and XSS-safe plain-text content.
 *
 * @param {string} tag - HTML tag name (e.g., `'li'`, `'article'`).
 * @param {string|null} className - Space-separated CSS classes, or null for none.
 * @param {*} [text] - Optional text assigned via `textContent`.
 * @returns {HTMLElement} Newly created element.
 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = visible(text);
  return node;
}

// ─────────────────────────────────────────────
// Section renderers (How, Match, Comparison, Services, FAQ)
// ─────────────────────────────────────────────

/**
 * Renders the 3-step onboarding cards into `#how-steps`.
 *
 * @returns {void}
 */
function renderSteps() {
  const list = $('#how-steps');
  COPY.how.steps.forEach((step) => {
    const item = el('li', 'step');
    item.append(el('span', 'step-n', step.n), el('h3', null, step.title), el('p', null, step.body));
    list.append(item);
  });
}

/**
 * Renders the 4-stage track recovery ladder (ISRC -> Alternates -> Unavailable -> Visible unmatched) into `#match-ladder`.
 *
 * @returns {void}
 */
function renderLadder() {
  const list = $('#match-ladder');
  COPY.match.steps.forEach((step) => {
    const item = el('li', 'ladder-step');
    item.append(el('span', 'step-n', step.k), el('h3', null, step.title), el('p', null, step.body));
    list.append(item);
  });
}

/**
 * Populates the decorative grouped-playlist mosaic grid inside `#group-visual`.
 *
 * @returns {void}
 */
function renderGroup() {
  const host = $('#group-visual');
  if (!host) return;
  const tones = ['de', 'chill', 'kpop', 'am', 'file', 'de', 'chill', 'kpop'];
  const names = COPY.demo.groups.map((group) => group.name).concat(['Night', 'Piano', 'Brazil', 'Drive', 'Choir']);
  names.forEach((name, index) => {
    const card = el('article', 'art-card mosaic-card');
    card.append(el('span', `art-cover tone-${tones[index % tones.length]}`, ''), el('b', null, name));
    host.append(card);
  });
}

/**
 * Renders the side-by-side "First result" vs "Kept in view" comparison visual inside `#match-visual`.
 *
 * @returns {void}
 */
function renderVersus() {
  const host = $('#match-visual');
  if (!host) return;
  const before = el('article', 'versus-card');
  before.append(el('h3', null, 'First result'));
  const miss = el('div', 'result-row is-unmatched');
  miss.append(el('b', null, 'Garota de Ipanema'), el('small', null, 'Not found'));
  const wrong = el('div', 'result-row is-review');
  wrong.append(el('b', null, 'Boiler Room DJ set'), el('small', null, 'Dropped'));
  before.append(miss, wrong);
  const after = el('article', 'versus-card is-kept');
  after.append(el('h3', null, 'Kept in view'));
  const exact = el('div', 'result-row is-matched');
  exact.append(el('b', null, '밤양갱'), el('small', null, 'ISRC match'));
  const alt = el('div', 'result-row is-review');
  alt.append(el('b', null, 'Garota de Ipanema'), el('small', null, 'Alternate · review'));
  const none = el('div', 'result-row is-unmatched');
  none.append(el('b', null, 'Boiler Room DJ set'), el('small', null, 'Unmatched, still listed'));
  after.append(exact, alt, none);
  host.append(before, after);
}

/**
 * Builds one `<td>` comparison table cell with an `aria-hidden` status icon (`aria-hidden` hides decorative symbols from screen readers).
 *
 * @param {'yes'|'no'} kind - Visual cell variant.
 * @param {string} text - Cell description text.
 * @returns {HTMLTableCellElement} Formatted table cell.
 */
function scoreCell(kind, text) {
  const td = document.createElement('td');
  td.className = `score score-${kind}`;
  const icon = el('span', 'score-icon', kind === 'yes' ? '✓' : '✕');
  icon.setAttribute('aria-hidden', 'true');
  td.append(icon, el('p', null, text));
  return td;
}

/**
 * Renders the feature comparison table rows into `#compare-body`.
 *
 * @returns {void}
 */
function renderTable() {
  const body = $('#compare-body');
  COPY.compare.rows.forEach((row) => {
    const tr = document.createElement('tr');
    const topic = el('th', null, row[0]);
    topic.scope = 'row';
    tr.append(topic, scoreCell('no', row[1]), scoreCell('yes', row[2]));
    body.append(tr);
  });
}

// Inline brand-style SVG icons owned by migrate (no third-party trademark files loaded from external CDNs).
const LOGOS = {
  yt: '<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="14" fill="#ff2d2d"/><path d="M20 15.5v17l15-8.5z" fill="#fff"/></svg>',
  sp: '<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="14" fill="#1db954"/><path d="M15 32V22M24 32V16M33 32V24" stroke="#06210f" stroke-width="3.2" stroke-linecap="round"/></svg>',
  file: '<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="14" fill="#2c2c2e"/><path d="M16 18h7l3 3h6v13H16z" fill="none" stroke="#fff" stroke-width="2"/></svg>',
  qq: '<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="14" fill="#ffc400"/><text x="24" y="32" text-anchor="middle" font-size="22" font-family="ui-sans-serif,system-ui" font-weight="700" fill="#1d1d1f">Q</text></svg>',
  ne: '<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="14" fill="#e10600"/><text x="24" y="32" text-anchor="middle" font-size="20" font-family="ui-sans-serif,system-ui" font-weight="700" fill="#fff">云</text></svg>',
  am: '<svg viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="landing-am" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fb5c74"/><stop offset="1" stop-color="#6b4dff"/></linearGradient></defs><rect width="48" height="48" rx="14" fill="url(#landing-am)"/><path d="M22 14v14.5a4.2 4.2 0 1 1-2.2-3.7V14H30" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

/**
 * Populates supported music service tiles inside `#service-grid`.
 *
 * @returns {void}
 * Gotchas: `mark.innerHTML` is safe only because `LOGOS` is a static developer-authored dictionary, never user input.
 */
function renderServices() {
  const list = $('#service-grid');
  COPY.services.items.forEach((item) => {
    const li = el('li', 'service-tile');
    const mark = el('span', 'service-logo');
    mark.innerHTML = LOGOS[item.id] || '';
    const copy = el('span', 'service-copy');
    copy.append(el('b', null, item.name));
    if (item.role) copy.append(el('small', null, item.role));
    li.append(mark, copy);
    list.append(li);
  });
}

/**
 * Renders the privacy and control guarantees list inside `#trust-grid`.
 *
 * @returns {void}
 */
function renderTrust() {
  const list = $('#trust-grid');
  COPY.trust.items.forEach((item) => {
    const li = el('li');
    if (item.title) li.append(el('h3', null, item.title));
    li.append(el('p', null, item.body));
    list.append(li);
  });
}

/**
 * Renders expandable `<details>` accordion FAQ items inside `#faq-list`.
 *
 * @returns {void}
 */
function renderFaq() {
  const list = $('#faq-list');
  COPY.faq.items.forEach((item) => {
    const details = document.createElement('details');
    const summary = el('summary', null, item.q);
    details.append(summary, el('p', null, item.a));
    list.append(details);
  });
}

// ─────────────────────────────────────────────
// Interactive hero demo & scene switcher
// ─────────────────────────────────────────────

/**
 * Builds one sample track row for the first scene ("Liked songs") of the interactive hero demo.
 *
 * @param {{title: string, artist: string}} song - Sample track title and artist.
 * @param {number} index - Zero-based row index used to cycle art gradient tones.
 * @returns {HTMLElement} Styled song row element.
 */
function songRow(song, index) {
  const row = el('div', 'song-row');
  row.append(el('span', `row-art tone-${['kpop', 'chill', 'de', 'am', 'file'][index % 5]}`, ''), el('b', null, song.title), el('small', null, song.artist));
  return row;
}

/**
 * Builds either the "From" or "To" endpoint badge shown above the hero demo card.
 *
 * @param {string} label - Direction kicker (`'From'` or `'To'`).
 * @param {string} logo - Key inside `LOGOS` (e.g., `'yt'`, `'sp'`).
 * @param {string} name - Service display name.
 * @returns {HTMLElement} Route endpoint badge element.
 */
function routeEnd(label, logo, name) {
  const node = el('div', 'route-end');
  const mark = el('span', 'route-logo');
  mark.innerHTML = LOGOS[logo] || '';
  node.append(el('span', 'route-kicker', label), mark, el('b', null, name));
  return node;
}

/**
 * Populates the compact service strip in the "How it works" section (`#how-services`).
 *
 * @returns {void}
 */
function renderHowServices() {
  const list = $('#how-services');
  if (!list) return;
  COPY.services.items.forEach((item) => {
    const li = el('li', 'strip-tile');
    const mark = el('span', 'strip-logo');
    mark.innerHTML = LOGOS[item.id] || '';
    li.append(mark, el('span', null, item.name));
    list.append(li);
  });
}

/**
 * Renders the 3-tab interactive sample widget ("Liked songs" -> "Grouped" -> "Migration") inside `#demo`.
 *
 * @returns {void}
 * Gotchas: Attaches internal scene elements onto `host._scenes` so `showScene()` can toggle active state without re-querying DOM children.
 */
function renderDemo() {
  const demo = COPY.demo;
  const host = $('#demo');
  host.innerHTML = '';
  const bar = el('div', 'demo-bar');
  bar.append(el('span', 'demo-kicker', demo.label));
  const tabs = el('div', 'demo-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Sample');
  demo.scenes.forEach((scene, index) => {
    const btn = el('button', 'demo-tab', scene.label);
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.dataset.scene = String(index);
    btn.addEventListener('click', () => showScene(index, true));
    tabs.append(btn);
  });
  bar.append(tabs);

  const messy = el('div', 'demo-scene');
  messy.append(el('h3', null, demo.messyTitle), el('p', 'demo-note', demo.messyNote));
  demo.songs.forEach((song, index) => messy.append(songRow(song, index)));

  const route = el('div', 'demo-route');
  route.append(routeEnd('From', 'yt', 'YouTube Music'), el('span', 'demo-arrow', '→'), routeEnd('To', 'sp', 'Spotify'));
  const grouped = el('div', 'demo-scene');
  grouped.append(el('h3', null, demo.groupsTitle));
  const grid = el('div', 'group-grid');
  demo.groups.forEach((group) => {
    const card = el('article', 'art-card');
    card.append(el('span', `art-cover tone-${group.tone}`, ''), el('b', null, group.name), el('small', null, group.meta));
    grid.append(card);
  });
  grouped.append(grid);

  const moved = el('div', 'demo-scene');
  moved.append(el('h3', null, demo.moveTitle));
  const counts = el('div', 'count-row');
  demo.counts.forEach((count) => {
    const cell = el('div', `count count-${count.kind}`);
    cell.append(el('b', null, count.n), el('span', null, count.label));
    counts.append(cell);
  });
  moved.append(counts);
  demo.rows.forEach((row) => {
    const line = el('div', `result-row is-${row.kind}`);
    line.append(el('b', null, row.title), el('small', null, row.detail));
    moved.append(line);
  });

  host.append(bar, route, messy, grouped, moved);
  host._scenes = [messy, grouped, moved];
}

let sceneIndex = 0;
let sceneTimer = 0;

/**
 * Switches the hero demo widget to a specific scene tab and optionally resets the auto-advance timer.
 *
 * @param {number} index - Zero-based scene index (`0` = Liked songs, `1` = Grouped, `2` = Migration).
 * @param {boolean} pause - True when triggered by a user click so the auto-cycle timer resets cleanly.
 * @returns {void}
 */
function showScene(index, pause) {
  const host = $('#demo');
  const scenes = host._scenes || [];
  sceneIndex = index % scenes.length;
  scenes.forEach((scene, i) => scene.classList.toggle('is-on', i === sceneIndex));
  $$('.demo-tab').forEach((tab, i) => {
    const on = i === sceneIndex;
    tab.classList.toggle('is-on', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  if (pause) restartTimer();
}

/**
 * Restarts the 4.2-second hero demo slideshow timer unless the visitor enabled `prefers-reduced-motion` (OS accessibility setting asking sites not to auto-animate).
 *
 * @returns {void}
 */
function restartTimer() {
  clearInterval(sceneTimer);
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) return;
  sceneTimer = setInterval(() => showScene(sceneIndex + 1, false), 4200);
}

// ─────────────────────────────────────────────
// OAuth redirect bridge & initial page boot
// ─────────────────────────────────────────────

/**
 * Forwards OAuth callback parameters (`/?connected=...` or `/?auth=...`) on to `/app`, where the workspace consumes them.
 *
 * @returns {void}
 * Gotchas: Uses `location.replace` so clicking the Back button doesn't bounce back through an intermediate redirect.
 */
function forwardAuthReturn() {
  const params = new URLSearchParams(location.search);
  if (params.has('connected') || params.has('auth')) {
    location.replace(`/app${location.search}`);
  }
}

forwardAuthReturn();
fillCopy();
renderSteps();
renderHowServices();
renderLadder();
renderGroup();
renderVersus();
renderTable();
renderServices();
renderTrust();
renderFaq();
renderDemo();
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// If animations are disabled for accessibility, jump directly to scene 2 (final "Migration" view) instead of leaving scene 0 frozen.
showScene(reduceMotion ? 2 : 0, false);
if (!reduceMotion) restartTimer();
