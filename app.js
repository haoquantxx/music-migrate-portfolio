/*
 * Workspace Application Controller (Browser)
 *
 * Responsibility: Drives the interactive `/app` dashboard (`index.html`), including source/destination
 * connection status, file/QQ/NetEase imports, track match review modal, one-click bulk transfers,
 * retry/resume checkpoints, session rollback, Smart Sorting / Vibe Auditing, and 6-step navigation.
 *
 * Role in app: Runs strictly in the browser — it CANNOT read `.env`, open TCP ports, store client secrets,
 * or talk directly to commercial AI/database endpoints; all privileged calls go through `server.js` via `api()`.
 *
 * Main flow:
 *   1. Read DOM helpers, workspace state flags, and cookie-saved policy consent.
 *   2. Poll `/api/status`, `/api/ai/status`, `/api/checkpoints`, and `/api/history` on page boot.
 *   3. Load playlists from YouTube, Spotify, QQ, NetEase, or uploaded CSV/JSON files.
 *   4. Audit/sort tracks via `/api/sort/audit` & `/api/ai/suggest`, or match/transfer tracks via
 *      `/api/match` & `/api/transfer` (including `transferAllPlaylists()` bulk orchestrator).
 *   5. Handle UI navigation steps (`showAppView()`), modal dialogs, CSV downloads, and undo rollback.
 *
 * Prerequisite concepts: DOM events, Fetch API, CSRF double-submit cookies (`mm_csrf`), OAuth redirects,
 * HTTP 429 rate limiting & quota pauses, ISRC matching, Levenshtein text similarity, localStorage, MusicKit JS.
 */

// ─────────────────────────────────────────────
// DOM shortcuts, workspace state & HTTP wrapper
// ─────────────────────────────────────────────

/**
 * Selects the first element matching a CSS selector in the document.
 *
 * @param {string} selector - CSS selector string.
 * @returns {Element|null} Matching DOM element, or null if absent.
 */
const $ = (selector) => document.querySelector(selector);
const playlistsEl = $('#playlist-list');
const toast = $('#toast');
const dialog = $('#match-dialog');
let toastTimer;
let connections = { youtube: false, spotify: false, apple: false };
let destination = 'spotify';
let sourceService = 'youtube';
let appleConfigured = false;
let appleSessionToken = '';
let qqConfigured = false;
let sourcePlaylists = [];
let selectedPlaylist = null;
let matchData = null;
let aiStatus = {configured:false,provider:'AI',model:null,setupHint:'AI provider is not configured.'};
let aiPlan = null;
let aiWorking = false;
let bulkWorking = false;
let lastBulkReport = null;
const consentStorageKey = 'migrate-policy-consent-v1';
// Safari private browsing or blocked storage settings can throw on localStorage access; ignore cleanly.
try { $('#policy-consent').checked = localStorage.getItem(consentStorageKey) === 'true'; } catch {}
/**
 * Escapes HTML metacharacters so untrusted song/playlist titles cannot inject script tags (XSS protection).
 *
 * @param {string} [value=''] - Untrusted text to render safely into HTML templates.
 * @returns {string} Escaped HTML-safe string.
 */
const escapeHtml = (value='') => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
/**
 * Displays a temporary bottom toast notification, cancelling any prior hide timer (debounce-style timer reset).
 *
 * @param {string} message - Plain-text message shown inside `#toast`.
 * @param {number} [duration=4200] - Display duration in milliseconds.
 * @returns {void}
 */
function showToast(message,duration=4200){toast.textContent=message;toast.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>toast.classList.remove('show'),duration);}
/**
 * Converts a cooldown length in seconds into a readable duration plus approximate local wall-clock reset time.
 *
 * @param {number} seconds - Seconds until Spotify quota resets.
 * @returns {string} Human-readable string like `"2h 15m (around 20:02)"`.
 */
function formatWaitDuration(seconds){const s=Math.max(1,Math.round(Number(seconds)||0));const h=Math.floor(s/3600),m=Math.ceil((s%3600)/60);const resetAt=new Date(Date.now()+s*1000).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});const dur=h>0?`${h}h ${m}m`:`${Math.max(1,m)}m`;return `${dur} (around ${resetAt})`;}
/**
 * Reads a readable browser cookie by name (used here to read non-HttpOnly `mm_csrf` for CSRF protection).
 *
 * @param {string} name - Cookie key name.
 * @returns {string} Decoded cookie value, or empty string if missing.
 */
function readCookie(name){const match=document.cookie.match(new RegExp('(?:^|; )'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'=([^;]*)'));return match?decodeURIComponent(match[1]):'';}
/**
 * Pattern: Fetch wrapper with automatic CSRF header injection (`X-CSRF-Token`) and uniform API error enrichment.
 *
 * @param {string} url - Relative backend endpoint URL.
 * @param {object} [options={}] - Optional `fetch` options (`method`, `body`, `headers`).
 * @returns {Promise<object>} Parsed JSON response body.
 * Gotchas: Attaches `.status`, `.code`, `.reason`, `.retryAfter`, and `.partialTransfer` onto thrown Errors so callers can detect quota pauses vs auth errors.
 */
async function api(url,options={}){const method=(options.method||'GET').toUpperCase();const headers={...(options.body?{'Content-Type':'application/json'}:{}),...options.headers};const csrf=readCookie('mm_csrf');if(csrf&&method!=='GET'&&method!=='HEAD')headers['X-CSRF-Token']=csrf;const response=await fetch(url,{...options,headers});const data=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(data.error||`Request failed (${response.status})`);error.status=response.status;error.code=data.code||null;error.reason=data.reason||data.error?.reason||null;error.retryAfter=data.retryAfter||null;error.partialTransfer=data.partialTransfer||null;throw error;}return data;}

// ─────────────────────────────────────────────
// Connection status, source lists & Spotify BYOC
// ─────────────────────────────────────────────

/**
 * Checks whether the currently chosen source provider has the connection/API key needed to load playlists.
 *
 * @param {string} [svc=sourceService] - Source service key (`'youtube'`, `'spotify'`, `'qq'`, `'file'`, `'netease'`).
 * @returns {boolean} True when ready to load or import.
 */
function isSourceReady(svc=sourceService){return svc==='youtube'?connections.youtube:svc==='spotify'?connections.spotify:svc==='qq'?qqConfigured:true;}
/**
 * Updates connection badges, Connect/Disconnect buttons, and clears stale playlists when disconnecting the active source.
 *
 * @param {'youtube'|'spotify'|'apple'} provider - Service identifier.
 * @param {boolean} connected - Whether OAuth/user token is active on server.
 * @param {string} [name] - Account display label returned by the server.
 * @returns {void}
 */
function setConnection(provider,connected,name){connections[provider]=connected;const prefix={youtube:'google',spotify:'spotify',apple:'apple'}[provider];const label=$(`#${prefix}-account`);const link=$(`#${prefix}-connect`);label.textContent=connected?(name||'Connected'):'Not connected';const providerName={youtube:'Google account',spotify:'Spotify',apple:'Apple Music'}[provider];link.textContent=connected?'Disconnect':`Connect ${providerName} ↗`;link.classList.toggle('connected',connected);link.href=connected?'#':provider==='youtube'?'/auth/google/start':provider==='spotify'?'/auth/spotify/start':'#';$('#refresh-playlists').disabled=!((sourceService==='youtube'&&connections.youtube)||(sourceService==='spotify'&&connections.spotify));if(!connected&&sourceService===provider){sourcePlaylists=[];selectedPlaylist=null;playlistsEl.innerHTML='';}updateActionState();}
/**
 * Syncs destination-specific helper labels and bulk hints when switching between Spotify and Apple Music.
 *
 * @returns {void}
 */
function updateDestinationUI(){const label=destination==='apple'?'Apple Music':'Spotify';$('#destination-heading').textContent=label;$('#destination-hint').textContent=`Your selected tracks will be added to a private ${label} playlist.`;const bulkHint=$('#bulk-action-hint');if(bulkHint)bulkHint.textContent=`Transfer all loaded playlists into private ${label} playlists (${$('#smart-sync')?.checked?'smart sync skips duplicates':'creates new playlists'}).`;document.querySelectorAll('.ai-transfer-btn').forEach(button=>button.disabled=!connections[destination]);updateActionState();}
const customClientStorageKey='migrate-spotify-client-id-v1';
/**
 * Recomputes button enabled states, selection count labels, and step-rail progress UI whenever workspace state changes.
 *
 * @returns {void}
 */
function updateActionState(){const count=selectedPlaylist?.count||0;const targetConnected=connections[destination];const sourceReady=isSourceReady();const destName=destination==='apple'?'Apple Music':'Spotify';const selectedLabel=`${count} ${count===1?'track':'tracks'} · ${selectedPlaylist?.privacy||'private'} playlist`;$('#selection-count').textContent=selectedPlaylist?(targetConnected?selectedLabel:`${selectedLabel} · connect ${destName} to review or transfer`):sourceService==='youtube'&&!sourceReady?'Connect Google to load YouTube playlists':sourceService==='spotify'&&!sourceReady?'Connect Spotify to load Spotify playlists':sourceService==='qq'&&!sourceReady?'Add your QQ Music API key in .env':'Choose a playlist to continue';$('#review-transfer').disabled=!(sourceReady&&targetConnected&&selectedPlaylist);const exportBtn=$('#export-source-csv');if(exportBtn)exportBtn.disabled=!(sourceReady&&selectedPlaylist);const enrichBtn=$('#enrich-isrcs');if(enrichBtn)enrichBtn.disabled=!(sourceReady&&selectedPlaylist);document.querySelectorAll('.ai-transfer-btn').forEach(button=>button.disabled=!connections[destination]);updateBulkButton();updateAiState();syncSelectionChrome();syncRouteTiles();syncMoveStage();updateStepRail();}
/**
 * Updates the "Transfer all" button text and disables re-running while a run or previous report is still active.
 *
 * @returns {void}
 */
function updateBulkButton(){const button=$('#transfer-all');if(!button)return;const ready=isSourceReady()&&connections[destination]&&sourcePlaylists.length>0;const hasFailures=Boolean(lastBulkReport?.failures?.length);const hasReport=Boolean(lastBulkReport&&(lastBulkReport.playlists.length||hasFailures||lastBulkReport.missing.length||lastBulkReport.uncertain?.length));button.disabled=bulkWorking||!ready||hasReport;button.innerHTML=bulkWorking?'Transferring… <span>♫</span>':hasReport&&hasFailures?'Previous run loaded · retry failures below':hasReport?'Report loaded · clear report to run again':sourcePlaylists.length?`Transfer all ${sourcePlaylists.length} playlists <span>→</span>`:'Transfer all playlists <span>→</span>';}
/**
 * Renders clickable playlist radio cards with either album artwork or a deterministic HSL gradient fallback.
 *
 * @param {Array<object>} items - Loaded playlist metadata items.
 * @returns {void}
 */
function renderPlaylists(items){sourcePlaylists=items;selectedPlaylist=null;aiPlan=null;playlistsEl.innerHTML=items.map(p=>{const hue=Array.from(String(p.title||'m')).reduce((n,ch)=>n+ch.charCodeAt(0),0);const art=p.image?`background-image:url('${escapeHtml(p.image)}')`:`background-image:linear-gradient(155deg, hsl(${hue%360} 46% 46%), hsl(${(hue*5)%360} 42% 24%))`;return `<label class="playlist"><input class="check" type="radio" name="source-playlist" value="${escapeHtml(p.id)}"><span class="cover ${p.image?'has-image':''}" style="${art}">${p.image?'':'♫'}</span><span class="playlist-info"><b>${escapeHtml(p.title)}</b><small>${escapeHtml(p.privacy)} · ${p.count} ${p.count===1?'track':'tracks'}</small></span><span class="playlist-count">Select</span></label>`;}).join('');playlistsEl.querySelectorAll('input').forEach(input=>input.addEventListener('change',()=>{selectedPlaylist=sourcePlaylists.find(p=>p.id===input.value)||null;aiPlan=null;$('#suggestions').classList.remove('has-ai-plan');$('#suggestions').innerHTML='<div class="suggestion-empty"><span>✧</span><div><b>Smart sorting &amp; vibe audit appear here</b><small>Click Smart-sort or Audit vibes &amp; clashes to inspect this playlist.</small></div></div>';playlistsEl.querySelectorAll('.playlist').forEach(row=>{const on=row.contains(input)&&input.checked;row.classList.toggle('selected',on);const mark=row.querySelector('.playlist-count');if(mark)mark.textContent=on?'Selected':'Select';});updateActionState();}));$('#playlist-message').classList.remove('is-loading','is-error');$('#playlist-message').hidden=items.length>0;if(!items.length){$('#playlist-message').hidden=false;$('#playlist-message').textContent='No playlists were returned. Try refreshing or importing tracks.';}updateActionState();}
/**
 * Displays the active Spotify Client ID hint (`Default` vs `Custom`) and exact OAuth redirect URI needed for BYO Client IDs.
 *
 * @param {object} status - Payload from `GET /api/status`.
 * @returns {void}
 */
function renderSpotifyByoc(status){const redirectEl=$('#spotify-redirect-hint');if(redirectEl)redirectEl.textContent=`${location.origin}/auth/spotify/callback`;const badge=$('#spotify-client-badge');if(badge){badge.textContent=status.spotifyCustomClientId?`(Custom · ${status.spotifyClientIdHint})`:status.spotifyConfigured?`(Default · ${status.spotifyClientIdHint})`:'(Not set)';}const input=$('#spotify-client-id-input');if(input&&status.spotifyCustomClientId&&!input.value){try{const saved=localStorage.getItem(customClientStorageKey)||'';if(saved)input.value=saved;}catch{}}}
/**
 * Fetches `/api/status`, restores any saved custom Spotify Client ID into the session, syncs account preferences panel, and updates connection/quota UI.
 *
 * @returns {Promise<void>}
 * Gotchas: FIXME: Silently swallows errors when auto-applying a stale `localStorage` custom Client ID instead of notifying the user.
 */
async function loadStatus(){try{let status=await api('/api/status');try{const savedId=localStorage.getItem(customClientStorageKey)||'';if(savedId&&!status.spotifyCustomClientId&&!status.spotify){await api('/api/spotify/client-id',{method:'POST',body:JSON.stringify({clientId:savedId})});status=await api('/api/status');}}catch{}const dbNote=$('#db-status-note');if(dbNote)dbNote.textContent=status.database?.configured?`Database: Supabase Postgres (${status.database.host})`:'Database: Local cache only';appleConfigured=Boolean(status.appleConfigured);appleSessionToken=status.appleSessionToken||'';qqConfigured=Boolean(status.qqConfigured);$('#destination-service').querySelector('option[value="apple"]').disabled=!appleConfigured&&!status.apple;setConnection('youtube',status.youtube,status.accounts?.youtube);setConnection('spotify',status.spotify,status.accounts?.spotify);renderSpotifyByoc(status);if(status.spotifyQuotaRetryAfter>0){$('#spotify-account').textContent=`${status.spotify?'Connected · ':''}Quota resets in ${formatWaitDuration(status.spotifyQuotaRetryAfter)} · or use your own Client ID`;if(!status.spotifyCustomClientId)$('#spotify-byoc-panel')?.setAttribute('open','');}setConnection('apple',status.apple,status.accounts?.apple);$('#qq-account').textContent=qqConfigured?'Official personal API key configured':'Set QQMUSIC_API_KEY in .env';if(!appleConfigured&&!status.apple)$('#apple-account').textContent='Set up Apple developer credentials to connect';await syncAccountPreferencesUI(status);await updateSourceUI();}catch(error){showToast(error.message);}}
/**
 * Switches visible import panels (`file`, `qq`, `netease`) vs OAuth refresh controls when the source service changes.
 *
 * @returns {Promise<void>}
 */
async function updateSourceUI(){sourceService=$('#source-service').value;sourcePlaylists=[];selectedPlaylist=null;aiPlan=null;playlistsEl.innerHTML='';$('#suggestions').classList.remove('has-ai-plan');const supportsRefresh=sourceService==='youtube'||sourceService==='spotify';$('#refresh-playlists').hidden=!supportsRefresh;$('#refresh-playlists').disabled=!((sourceService==='youtube'&&connections.youtube)||(sourceService==='spotify'&&connections.spotify));$('#file-import').hidden=sourceService!=='file';$('#qq-import').hidden=sourceService!=='qq';$('#netease-import').hidden=sourceService!=='netease';$('#playlist-message').classList.remove('is-loading','is-error');$('#playlist-message').hidden=true;const headings={youtube:'Your YouTube playlists',spotify:'Your Spotify playlists',file:'Imported CSV / JSON playlists',qq:'Load a QQ Music playlist',netease:'Import a NetEase track list'};$('#source-playlist-heading').textContent=headings[sourceService]||'Your playlists';if(sourceService==='youtube'){if(connections.youtube)await loadPlaylists();else{$('#playlist-message').hidden=false;$('#playlist-message').textContent='Connect Google to see playlists from your YouTube channel.';}}else if(sourceService==='spotify'){if(connections.spotify)await loadPlaylists();else{$('#playlist-message').hidden=false;$('#playlist-message').textContent='Connect Spotify to see your Spotify playlists.';}}else if(sourceService==='file'){$('#playlist-message').hidden=false;$('#playlist-message').textContent='Select one or more CSV, JSON, or text playlist files above to load them.';}else if(sourceService==='qq'){if(!qqConfigured){$('#playlist-message').hidden=false;$('#playlist-message').textContent='QQ Music is read-only in this prototype and needs a personal Tencent Music API key in .env.';}$('#load-qq-playlist').disabled=!qqConfigured;}updateActionState();}
/**
 * Fetches playlists from `/api/youtube/playlists` or `/api/spotify/playlists` and renders them into `#playlist-list`.
 *
 * @returns {Promise<void>}
 */
async function loadPlaylists(){if(!((sourceService==='youtube'&&connections.youtube)||(sourceService==='spotify'&&connections.spotify)))return;const label=sourceService==='spotify'?'Spotify':'YouTube';$('#playlist-message').hidden=false;$('#playlist-message').classList.remove('is-error');$('#playlist-message').classList.add('is-loading');$('#playlist-message').textContent=`Loading your ${label} playlists…`;$('#refresh-playlists').disabled=true;try{const endpoint=sourceService==='spotify'?'/api/spotify/playlists':'/api/youtube/playlists';const data=await api(endpoint);renderPlaylists((data.playlists||[]).map(playlist=>({...playlist,source:sourceService})));}catch(error){$('#playlist-message').classList.remove('is-loading');$('#playlist-message').classList.add('is-error');$('#playlist-message').textContent=error.message;showToast(error.message);}finally{$('#refresh-playlists').disabled=!((sourceService==='youtube'&&connections.youtube)||(sourceService==='spotify'&&connections.spotify));}}
$('#refresh-playlists').addEventListener('click',loadPlaylists);

// ─────────────────────────────────────────────
// Client-side text similarity, ranking & CSV report helpers
// ─────────────────────────────────────────────

/**
 * Normalizes a song/artist title in the browser (browser counterpart to `normalize()` in catalog-utils.js).
 *
 * @param {string} [value=''] - Raw track title or artist name.
 * @returns {string} Accent-free, tag-free lowercase tokens.
 */
function normalizeMusicText(value=''){return String(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s*-\s*topic$/i,'').replace(/(?:\s|-)*vevo$/i,'').replace(/(?:\s*[\(\[](?:official(?:\s+(?:music\s+)?video|\s+audio|\s+lyric\s+video|\s+mv)?|lyrics?(?:\s+video)?|audio|mv|pv|live(?:\s+at[^)\]]*)?|hd|4k|hq|topic|explicit|clean|remaster(?:ed)?(?:\s+\d{4})?)[\)\]]|\s*【[^】]*】)/gi,' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();}
/**
 * Computes `[0, 1]` similarity using Levenshtein edit distance (character edits between strings) and Dice word overlap.
 *
 * @param {string} left - Normalized first string.
 * @param {string} right - Normalized second string.
 * @returns {number} Similarity score between `0` and `1`.
 */
function textSimilarity(left,right){if(!left||!right)return 0;if(left===right)return 1;const a=Array.from(left),b=Array.from(right);if(!a.length||!b.length)return 0;let previous=Array.from({length:b.length+1},(_,index)=>index);for(let i=1;i<=a.length;i++){const current=[i];for(let j=1;j<=b.length;j++)current[j]=Math.min(current[j-1]+1,previous[j]+1,previous[j-1]+(a[i-1]===b[j-1]?0:1));previous=current;}const edit=1-previous[b.length]/Math.max(a.length,b.length);const aTokens=new Set(left.split(' ').filter(Boolean)),bTokens=new Set(right.split(' ').filter(Boolean));const overlap=aTokens.size&&bTokens.size?2*[...aTokens].filter(token=>bTokens.has(token)).length/(aTokens.size+bTokens.size):0;return Math.max(edit,overlap);}
/**
 * Computes artist match score in `[0, 1]` against comma/semicolon-separated collaborator lists.
 *
 * @param {string} sourceArtist - Source track artist.
 * @param {string} targetArtists - Target catalog artist list.
 * @returns {number} Match ratio from `0` to `1`.
 */
function artistSimilarity(sourceArtist,targetArtists){const source=normalizeMusicText(sourceArtist);if(!source)return 0;const artists=String(targetArtists||'').split(/[,;&]/).map(normalizeMusicText).filter(Boolean);if(artists.some(artist=>artist===source||artist.includes(source)||source.includes(artist)))return 1;return Math.max(0,...artists.map(artist=>textSimilarity(source,artist)));}
/**
 * Converts a server-scored catalog candidate (`0..100`) to normalized client metrics (`0..1`), with fallback client scoring if unranked.
 *
 * @param {object} source - Source track metadata.
 * @param {object} candidate - Destination candidate returned by `/api/match`.
 * @returns {object} Ranked candidate `{ candidate, title, artist, score, isrcMatch, durationDiffMs, matchQuality }`.
 * Gotchas: FIXME: Fallback branch (when `candidate.score` is missing) uses `0.78 / 0.22` weights instead of `catalog-utils.js`'s `0.76 / 0.24` + duration adjustments.
 */
function rankSpotifyCandidate(source,candidate){if(typeof candidate.score==='number'){return {candidate,title:candidate.titleScore??0,artist:candidate.artistScore??0,score:candidate.score/100,isrcMatch:Boolean(candidate.isrcMatch),durationDiffMs:candidate.durationDiffMs??null,matchQuality:candidate.matchQuality||(candidate.score>=82?'confident':candidate.score>=60?'uncertain':'missing')};}const title=textSimilarity(normalizeMusicText(source.title),normalizeMusicText(candidate.title));const sourceArtist=normalizeMusicText(source.artist);const artist=sourceArtist?artistSimilarity(source.artist,candidate.artist):0;return {candidate,title,artist,score:sourceArtist&&normalizeMusicText(candidate.artist)?title*.78+artist*.22:title,isrcMatch:false,durationDiffMs:null};}
/**
 * Determines whether a ranked candidate is an exact recording/metadata match (`ISRC` equality or 100% text + duration match).
 *
 * @param {object} source - Source track object.
 * @param {object} ranked - Ranked candidate output from `rankSpotifyCandidate()`.
 * @returns {boolean} True when considered exact.
 */
function isExactSpotifyMatch(source,ranked){if(ranked.matchQuality==='exact'||ranked.isrcMatch)return true;const sourceArtist=normalizeMusicText(source.artist);return ranked.title===1&&(!sourceArtist||ranked.artist===1)&&(ranked.durationDiffMs===null||ranked.durationDiffMs<=5000);}
/**
 * Promise wrapper around `setTimeout` for client pacing between bulk playlist requests.
 *
 * @param {number} ms - Wait time in milliseconds.
 * @returns {Promise<void>}
 */
function delay(ms){return new Promise(resolve=>setTimeout(resolve,ms));}
/**
 * Updates the visible bulk transfer progress bar and percentage width.
 *
 * @param {number} done - Completed playlists count.
 * @param {number} total - Total playlists count.
 * @param {string} label - Current status description shown above the progress bar.
 * @returns {void}
 */
function updateBulkProgress(done,total,label){const progress=$('#bulk-progress');progress.hidden=false;$('#bulk-progress-label').textContent=label;$('#bulk-progress-fill').style.width=`${total?Math.round(done/total*100):0}%`;syncMoveStage();}
/**
 * Parses a downloaded transfer report CSV in the browser using a quoted-cell state machine.
 *
 * @param {string} text - Raw CSV file contents.
 * @returns {Array<Array<string>>} Rows of decoded field strings.
 */
function parseCsv(text){const rows=[];let row=[],cell='',quoted=false;for(let i=0;i<text.length;i++){const char=text[i];if(char==='"'&&quoted&&text[i+1]==='"'){cell+='"';i++;}else if(char==='"')quoted=!quoted;else if(char===','&&!quoted){row.push(cell);cell='';}else if((char==='\n'||char==='\r')&&!quoted){if(char==='\r'&&text[i+1]==='\n')i++;row.push(cell);if(row.some(value=>value!==''))rows.push(row);row=[];cell='';}else cell+=char;}if(cell||row.length){row.push(cell);rows.push(row);}return rows;}
/**
 * Reads a previously downloaded CSV report file so the user can inspect results and retry failed playlists later.
 *
 * @param {Event} event - `<input type="file">` change event.
 * @returns {void}
 */
function importBulkReport(event){const file=event.target.files?.[0];if(!file)return;file.text().then(text=>{const rows=parseCsv(text);if(!rows.length)throw new Error('The CSV report is empty.');const report={playlists:[],exact:[],replacements:[],uncertain:[],missing:[],failures:[],skipped:[]};const playlistMap=new Map();for(const row of rows.slice(1)){const [playlist,sourceTitle,sourceArtist,addedTitle,addedArtist,result,playlistUrl]=row;if(!playlist||!result)continue;if(result==='Exact match'||result.startsWith('Similar replacement')){const item={playlist,sourceTitle,sourceArtist,addedTitle,addedArtist,playlistUrl,url:playlistUrl,score:Number(result.match(/(\d+)%/)?.[1]||100)/100};if(result==='Exact match')report.exact.push(item);else report.replacements.push(item);if(playlistUrl){const group=playlistMap.get(playlist)||{name:playlist,url:playlistUrl,added:0};group.added++;playlistMap.set(playlist,group);}}else if(result.startsWith('Low-confidence alternative'))report.uncertain.push({playlist,sourceTitle,sourceArtist,addedTitle,addedArtist,score:Number(result.match(/(\d+)%/)?.[1]||0)/100});else if(result==='No Spotify catalog result'||result==='No catalog result')report.missing.push({playlist,sourceTitle,sourceArtist});else if(result.startsWith('Playlist failed:'))report.failures.push({playlist,error:result.slice('Playlist failed:'.length).trim()});}report.playlists=[...playlistMap.values()];renderBulkReport(report);showToast(`Loaded report for ${report.playlists.length} transferred playlists and ${report.failures.length} failures.`);}).catch(error=>showToast(error.message)).finally(()=>{event.target.value='';});}
$('#resume-report-file').addEventListener('change',importBulkReport);
/**
 * Renders the 3-bucket bulk transfer results dashboard (Matched, Needs review, Unmatched, Failures) inside `#bulk-report`.
 *
 * @param {object} report - Accumulated report object from `transferAllPlaylists()` or `importBulkReport()`.
 * @returns {void}
 */
function renderBulkReport(report){lastBulkReport=report;const panel=$('#bulk-report');const added=report.exact.length+report.replacements.length;const links=report.playlists.filter(item=>item.url||item.skippedExisting).map(item=>`<li>${item.url?`<a href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">${escapeHtml(item.name)}</a>`:`<b>${escapeHtml(item.name)}</b>`} · ${item.added} added${item.skippedExisting?` · ${item.skippedExisting} already present`:''}</li>`).join('');const replacements=report.replacements.length?`<details open class="result-group is-matched"><summary>${report.replacements.length} similar replacements added</summary><ul>${report.replacements.map(item=>`<li><b>${escapeHtml(item.sourceTitle)}</b>${item.sourceArtist?` · ${escapeHtml(item.sourceArtist)}`:''} → <b>${escapeHtml(item.addedTitle)}</b> · ${escapeHtml(item.addedArtist)} <small>(${Math.round(item.score*100)}% match, ${escapeHtml(item.playlist)})</small></li>`).join('')}</ul></details>`:'';const uncertain=report.uncertain?.length?`<details open class="result-group is-review"><summary>${report.uncertain.length} low-confidence alternatives found but not added</summary><ul>${report.uncertain.map(item=>`<li><b>${escapeHtml(item.sourceTitle)}</b>${item.sourceArtist?` · ${escapeHtml(item.sourceArtist)}`:''} → <b>${escapeHtml(item.addedTitle)}</b> · ${escapeHtml(item.addedArtist)} <small>(${Math.round(item.score*100)}% match, ${escapeHtml(item.playlist)})</small></li>`).join('')}</ul></details>`:'';const missing=report.missing.length?`<details open class="result-group is-missing"><summary>${report.missing.length} songs had no catalog result</summary><ul>${report.missing.map(item=>`<li><b>${escapeHtml(item.sourceTitle)}</b>${item.sourceArtist?` · ${escapeHtml(item.sourceArtist)}`:''} <small>(${escapeHtml(item.playlist)})</small></li>`).join('')}</ul></details>`:'';const failures=report.failures.length?`<details open class="result-group"><summary>${report.failures.length} playlists need another attempt</summary><ul>${report.failures.map(item=>`<li><b>${escapeHtml(item.playlist)}</b>: ${escapeHtml(item.error)}</li>`).join('')}</ul></details>`:'';const skipped=report.skipped.length?`<p class="bulk-note">${report.skipped.map(escapeHtml).join('<br>')}</p>`:'';const retry=report.failures.length?`<button class="primary-btn" id="retry-bulk-failures">Retry ${report.failures.length} failed playlists</button>`:'';panel.innerHTML=`<div class="results-board"><div class="result-stats"><div class="result-stat is-matched"><b>${added}</b><span>Matched</span></div><div class="result-stat is-review"><b>${report.uncertain?.length||0}</b><span>Needs review</span></div><div class="result-stat is-missing"><b>${report.missing.length}</b><span>Unmatched</span></div></div><div class="bulk-report-heading"><b>Transfer results</b><span>${report.playlists.length} playlists processed · ${added} songs added</span></div><p>${report.exact.length} exact matches · ${report.replacements.length} similar replacements · ${report.uncertain?.length||0} uncertain alternatives held · ${report.missing.length} not found${report.failures.length?` · ${report.failures.length} playlists failed`:''}</p>${links?`<details><summary>Open transferred playlists</summary><ul>${links}</ul></details>`:''}${replacements}${uncertain}${missing}${failures}${skipped}</div>${retry}<button class="text-button" id="download-bulk-report">Download song report (CSV)</button><button class="text-button" id="clear-bulk-report">Clear report</button>`;panel.hidden=false;syncMoveStage();$('#download-bulk-report').addEventListener('click',downloadBulkReport);$('#clear-bulk-report').addEventListener('click',clearBulkReport);$('#retry-bulk-failures')?.addEventListener('click',retryFailedPlaylists);updateBulkButton();}
/**
 * Resets the displayed bulk report so another full run can begin cleanly.
 *
 * @returns {void}
 */
function clearBulkReport(){if(bulkWorking)return;lastBulkReport=null;$('#bulk-report').hidden=true;$('#bulk-report').innerHTML='';$('#bulk-progress').hidden=true;syncMoveStage();updateBulkButton();}
/**
 * Builds an RFC-4180 CSV Blob from `lastBulkReport` and downloads it via a temporary object URL (`Blob URL`).
 *
 * @returns {void}
 */
function downloadBulkReport(){if(!lastBulkReport)return;const targetLabel=destination==='apple'?'Apple Music':'Spotify';const rows=[['Playlist','Source song','Source artist',`${targetLabel} song added`,`${targetLabel} artist`,'Result',`${targetLabel} playlist URL`]];for(const item of lastBulkReport.exact)rows.push([item.playlist,item.sourceTitle,item.sourceArtist,item.addedTitle,item.addedArtist,'Exact match',item.playlistUrl||item.url||'']);for(const item of lastBulkReport.replacements)rows.push([item.playlist,item.sourceTitle,item.sourceArtist,item.addedTitle,item.addedArtist,`Similar replacement (${Math.round(item.score*100)}%)`,item.playlistUrl||item.url||'']);for(const item of lastBulkReport.uncertain||[])rows.push([item.playlist,item.sourceTitle,item.sourceArtist,item.addedTitle,item.addedArtist,`Low-confidence alternative not added (${Math.round(item.score*100)}%)`,'']);for(const item of lastBulkReport.missing)rows.push([item.playlist,item.sourceTitle,item.sourceArtist,'','','No catalog result','']);for(const item of lastBulkReport.failures)rows.push([item.playlist,'','','','','Playlist failed: '+item.error,'']);const csv=rows.map(row=>row.map(value=>`"${String(value??'').replace(/"/g,'""')}"`).join(',')).join('\r\n');const link=document.createElement('a');link.href=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));link.download=`${sourceService}-to-${destination}-transfer-report.csv`;link.click();URL.revokeObjectURL(link.href);}

// ─────────────────────────────────────────────
// Bulk transfer orchestrator, quota pauses & retry
// ─────────────────────────────────────────────

/**
 * Checks whether an error signals a long Spotify Development Mode quota exhaustion block (`QUOTA_EXCEEDED`).
 *
 * @param {*} error - Caught API error.
 * @returns {boolean} True when Spotify hit its rolling Dev Mode quota wall.
 */
function isSpotifyQuotaExceeded(error){return error?.reason==='QUOTA_EXCEEDED';}
/**
 * Checks whether an endpoint rejected a guest caller because an account login is required (`AUTH_REQUIRED`).
 *
 * @param {*} error - Caught API error.
 * @returns {boolean} True when user account sign-in is required.
 */
function isAccountRequired(error){return error?.code==='AUTH_REQUIRED';}
/**
 * Checks whether an error reflects an expired YouTube/Spotify/Apple music-service token (`401` or `invalid_grant`).
 *
 * @param {*} error - Caught API error.
 * @returns {boolean} True when the user should reconnect their streaming account.
 */
function isTransferAuthorizationError(error){return !isAccountRequired(error)&&(error?.status===401||/connect (youtube|spotify|apple music) to continue|invalid_grant/i.test(error?.message||''));}
/**
 * Checks whether an error should pause an entire multi-playlist run rather than skipping just one playlist.
 *
 * @param {*} error - Caught API error.
 * @returns {boolean} True on Spotify quota blocks or expired provider tokens.
 */
function isTransferPaused(error){return isSpotifyQuotaExceeded(error)||isTransferAuthorizationError(error);}
/**
 * Formats user-facing instructions explaining quota resets, re-authentication, or generic transfer failures.
 *
 * @param {*} error - Caught API error.
 * @returns {string} Plain-language status message.
 */
function transferErrorMessage(error){if(isAccountRequired(error))return error.message||'Sign up or sign in to save playlists and migrate them.';if(isSpotifyQuotaExceeded(error)){const wait=error?.retryAfter?` Resets in ${formatWaitDuration(error.retryAfter)}.`:'';return `Spotify Development Mode quota exceeded.${wait} Switch to your own Spotify Client ID under Connect Spotify, or retry after reset (cached matches are preserved).`;}if(isTransferAuthorizationError(error))return /spotify/i.test(error?.message||'')?'Spotify needs you to reconnect. Reconnect Spotify, then retry the remaining playlists.':/apple/i.test(error?.message||'')?'Apple Music needs you to reconnect. Reconnect Apple Music, then retry.':'YouTube needs a fresh offline connection. Reconnect Google, then retry the remaining playlists.';return error.message||'Unexpected transfer error.';}
/**
 * Returns the concise progress-bar message shown when a bulk transfer run pauses mid-way.
 *
 * @param {*} error - Caught pause error.
 * @returns {string} Progress bar pause summary.
 */
function transferPauseMessage(error){return isSpotifyQuotaExceeded(error)?'Paused on Spotify quota — paste your own Client ID above to continue now, or resume after reset.':isTransferAuthorizationError(error)?'Paused for account reconnection. Reconnect the account above, then retry the remaining playlists.':'Transfer paused.';}
const MATCH_CHUNK_SIZE=20;
/**
 * Fetches catalog matches for a playlist in small `20`-track HTTP chunks with automatic 429 countdown retries
 * so huge playlists never trigger Node/browser HTTP timeouts or lose already-matched chunks.
 */
async function matchPlaylistChunked(payload,onProgress){
  const mergedTracks=[];
  let offset=0,lastRes=null;
  while(true){
    let chunkRes=null;
    for(let attempt=0;attempt<5;attempt++){
      try{
        chunkRes=await api('/api/match',{method:'POST',body:JSON.stringify({...payload,offset,limit:MATCH_CHUNK_SIZE})});
        break;
      }catch(error){
        const isRateLimited=error?.status===429||/too many requests|rate limit/i.test(error.message);
        if(isSpotifyQuotaExceeded(error)||!isRateLimited||attempt===4)throw error;
        const waitSec=Math.max(15,Math.min(120,Number(error.retryAfter)||60));
        for(let second=waitSec;second>0;second-=10){
          if(typeof onProgress==='function')onProgress({phase:'cooldown',second,matchedSoFar:mergedTracks.length,total:lastRes?.totalSourceTracks||0});
          await delay(Math.min(10,second)*1000);
        }
      }
    }
    if(!chunkRes)throw new Error('Catalog rate-limit retry limit reached.');
    lastRes=chunkRes;
    if(Array.isArray(chunkRes.tracks))mergedTracks.push(...chunkRes.tracks);
    if(typeof onProgress==='function')onProgress({phase:'chunk',matchedSoFar:mergedTracks.length,total:chunkRes.totalSourceTracks||mergedTracks.length});
    if(chunkRes.partial){
      return {...chunkRes,tracks:mergedTracks,matched:mergedTracks.filter(t=>t.match).length,unmatched:mergedTracks.filter(t=>!t.match).length,partial:true};
    }
    if(!chunkRes.hasMore||!(chunkRes.tracks||[]).length){
      return {...chunkRes,tracks:mergedTracks,matched:mergedTracks.filter(t=>t.match).length,unmatched:mergedTracks.filter(t=>!t.match).length,partial:false};
    }
    offset=chunkRes.nextOffset??(offset+chunkRes.tracks.length);
    await delay(800);
  }
}
/**
 * Pattern: Chunked matching + countdown retry — matches one playlist `20` tracks at a time to avoid HTTP timeouts and 429 bursts.
 *
 * @param {object} playlist - Playlist metadata object `{ id, title, source }`.
 * @param {number} index - Zero-based index inside the bulk run.
 * @param {number} total - Total playlists in the bulk run.
 * @param {string} [targetDest=destination] - `'spotify'` or `'apple'`.
 * @returns {Promise<object>} Match response `{ tracks, matched, unmatched, partial, totalSourceTracks }`.
 */
async function matchPlaylistWithRetry(playlist,index,total,targetDest=destination){
  const quotaSaver=$('#quota-saver')?.checked!==false;
  const smartSync=Boolean($('#smart-sync')?.checked);
  return matchPlaylistChunked(
    {playlistId:playlist.id,title:playlist.title,destination:targetDest,source:playlist.source||sourceService,quotaSaver,smartSync},
    (prog)=>{
      if(prog.phase==='cooldown')updateBulkProgress(index,total,`Rate-limiting active. Resuming ${playlist.title} in ${prog.second}s…`);
      else updateBulkProgress(index,total,`Searching ${index+1} of ${total}: ${playlist.title} (${prog.matchedSoFar}/${prog.total})…`);
    }
  );
}
/**
 * Removes prior report rows belonging to `playlistTitle` before retrying that playlist cleanly.
 *
 * @param {object} report - Mutable `lastBulkReport` object.
 * @param {string} playlistTitle - Playlist title to scrub before retry.
 * @returns {void}
 */
function clearPlaylistReportEntries(report,playlistTitle){for(const key of['exact','replacements','uncertain','missing'])report[key]=(report[key]||[]).filter(item=>item.playlist!==playlistTitle);report.skipped=(report.skipped||[]).filter(msg=>!msg.startsWith(`${playlistTitle}:`));}
// Must stay aligned with `AUTO_MATCH_MIN_SCORE = 82` in catalog-utils.js (checked by server.test.js).
const AUTO_MATCH_THRESHOLD=0.82;
/**
 * Matches and transfers one playlist automatically, holding candidates below `0.82` for review instead of writing guesses.
 *
 * @param {object} playlist - Source playlist descriptor.
 * @param {object} report - Accumulated bulk run report mutated in place.
 * @param {number} index - Current playlist index in bulk run.
 * @param {number} total - Total playlist count in bulk run.
 * @param {string} [targetDest=destination] - `'spotify'` or `'apple'`.
 * @returns {Promise<void>}
 * Gotchas: If `/api/match` returned partial matches due to quota, transfers what matched so far, then re-throws `QUOTA_EXCEEDED` so subsequent playlists pause cleanly.
 */
async function transferOnePlaylist(playlist,report,index,total,targetDest=destination){clearPlaylistReportEntries(report,playlist.title);const matches=await matchPlaylistWithRetry(playlist,index,total,targetDest);const selected=[];report.uncertain||=[];for(const track of matches.tracks||[]){const ranked=(track.candidates||[]).map(candidate=>rankSpotifyCandidate(track,candidate)).sort((a,b)=>b.score-a.score);if(!ranked.length){report.missing.push({playlist:playlist.title,sourceTitle:track.title,sourceArtist:track.artist||''});continue;}const best=ranked[0];const exact=isExactSpotifyMatch(track,best);const item={playlist:playlist.title,sourceTitle:track.title,sourceArtist:track.artist||'',addedTitle:best.candidate.title,addedArtist:best.candidate.artist||'',uri:best.candidate.uri,url:best.candidate.url||'',score:best.score,kind:exact?'exact':'replacement'};if(!exact&&(best.matchQuality==='missing'||best.score<0.6)){report.missing.push({playlist:playlist.title,sourceTitle:track.title,sourceArtist:track.artist||''});continue;}if(!exact&&best.score<AUTO_MATCH_THRESHOLD){report.uncertain.push(item);continue;}selected.push(item);}if(matches.partial){report.skipped.push(`${playlist.title}: Matched ${matches.tracks.length} of ${matches.totalSourceTracks} before Spotify quota paused — transferring these matches now; matched tracks stay cached for resume.`);}else if(playlist.count>(matches.tracks||[]).length){report.skipped.push(`${playlist.title}: Source reported ${playlist.count} tracks; returned ${(matches.tracks||[]).length}.`);}if(!selected.length){if(matches.partial){const err=new Error(matches.warning||'Spotify Development Mode quota exceeded.');err.status=429;err.reason='QUOTA_EXCEEDED';err.retryAfter=matches.retryAfter;throw err;}report.skipped.push(`${playlist.title}: no credible catalog matches, so no empty playlist was created.`);return;}const smartSync=Boolean($('#smart-sync')?.checked);let created;try{created=await api('/api/transfer',{method:'POST',body:JSON.stringify({name:playlist.title,uris:selected.map(item=>item.uri),destination:targetDest,smartSync})});}catch(error){error.phase=isTransferAuthorizationError(error)?'auth':'transfer';error.selectedItems=selected;throw error;}const playlistUrl=created.url||'';report.playlists.push({name:created.name||playlist.title,url:playlistUrl,added:created.count||0,skippedExisting:created.skippedExisting||0});if(created.action==='skipped_existing'){report.skipped.push(`${playlist.title}: Smart sync skipped all ${created.skippedExisting} tracks because they are already in "${created.name||playlist.title}".`);}else{if(created.skippedExisting>0){report.skipped.push(`${playlist.title}: Smart sync skipped ${created.skippedExisting} duplicate track(s).`);}let remaining=Math.min(Number(created.count)||0,selected.length);for(const item of selected){if(remaining<=0)break;remaining--;item.playlistUrl=playlistUrl;if(item.kind==='exact')report.exact.push(item);else report.replacements.push(item);}if(remaining===0&&(created.count+(created.skippedExisting||0))<selected.length)report.skipped.push(`${playlist.title}: Destination confirmed ${created.count} added tracks from ${selected.length} matched entries.`);}if(matches.partial){const err=new Error(matches.warning||'Spotify Development Mode quota paused mid-playlist.');err.status=429;err.reason='QUOTA_EXCEEDED';err.retryAfter=matches.retryAfter;throw err;}}
/**
 * Sequentially migrates every loaded playlist in `sourcePlaylists` with 1-second inter-playlist spacing.
 *
 * @returns {Promise<void>}
 * Gotchas: TODO: Loops sequentially inside the active browser tab; refreshing or closing the tab aborts in-flight playlists (use PR #4 server jobs for unattended multi-playlist runs).
 */
async function transferAllPlaylists(){if(bulkWorking||!sourcePlaylists.length||lastBulkReport)return;bulkWorking=true;const targetDest=destination;const report={playlists:[],exact:[],replacements:[],uncertain:[],missing:[],failures:[],skipped:[]};const button=$('#transfer-all');$('#bulk-report').hidden=true;const total=sourcePlaylists.length;let quotaPaused=false,authPaused=false,pauseError=null;updateBulkProgress(0,total,`Starting transfer of ${total} playlists…`);updateActionState();try{for(let index=0;index<total;index++){const playlist=sourcePlaylists[index];updateBulkProgress(index,total,`Searching ${index+1} of ${total}: ${playlist.title}`);try{await transferOnePlaylist(playlist,report,index,total,targetDest);}catch(error){const message=transferErrorMessage(error);report.failures.push({playlist:playlist.title,playlistId:playlist.id,phase:error.phase||'match',partialTransfer:error.partialTransfer||null,selectedItems:error.selectedItems||null,error:message});if(isTransferPaused(error)){for(const pending of sourcePlaylists.slice(index+1))report.failures.push({playlist:pending.title,playlistId:pending.id,phase:isSpotifyQuotaExceeded(error)?'quota':'auth',error:message});quotaPaused=isSpotifyQuotaExceeded(error);authPaused=isTransferAuthorizationError(error);pauseError=error;}}updateBulkProgress(index+1,total,(quotaPaused||authPaused)?transferPauseMessage(pauseError):`Finished ${index+1} of ${total}: ${playlist.title}`);if(quotaPaused||authPaused)break;await delay(2500);}}finally{bulkWorking=false;updateActionState();updateBulkProgress(quotaPaused||authPaused?report.playlists.length:total,total,(quotaPaused||authPaused)?transferPauseMessage(pauseError):'Transfer run finished. Review the report below.');renderBulkReport(report);loadTransferHistory();loadStatus();button.blur();}}
/**
 * Retries only failed playlists from `lastBulkReport.failures`, resuming mid-write `partialTransfer` batches where possible.
 *
 * @returns {Promise<void>}
 */
async function retryFailedPlaylists(){if(bulkWorking||!lastBulkReport?.failures.length)return;const targetDest=destination;if(!isSourceReady()||!connections[targetDest]||!sourcePlaylists.length){showToast('Connect your source/destination accounts and load playlists first.');return;}bulkWorking=true;const report=lastBulkReport;const pending=report.failures.splice(0);const total=pending.length;let quotaPaused=false,authPaused=false,pauseError=null,processed=0;updateActionState();try{for(let index=0;index<total;index++){const failure=pending[index];const playlist=sourcePlaylists.find(item=>item.id===failure.playlistId)||sourcePlaylists.find(item=>item.title===failure.playlist);if(!playlist){report.failures.push(failure);processed=index+1;continue;}updateBulkProgress(index,total,`Retrying ${index+1} of ${total}: ${playlist.title}`);try{if(failure.partialTransfer?.playlistId&&failure.partialTransfer.remainingUris?.length){const pt=failure.partialTransfer;const created=await api('/api/transfer',{method:'POST',body:JSON.stringify({existingPlaylistId:pt.playlistId,name:playlist.title,uris:pt.remainingUris,destination:targetDest,smartSync:Boolean($('#smart-sync')?.checked)})});const playlistUrl=created.url||pt.playlistUrl||'';const totalAdded=(pt.addedCount||0)+(created.count||0);report.playlists.push({name:created.name||playlist.title,url:playlistUrl,added:totalAdded,skippedExisting:created.skippedExisting||0});for(const item of (failure.selectedItems||[]).slice(0,totalAdded)){item.playlistUrl=playlistUrl;if(item.kind==='exact')report.exact.push(item);else report.replacements.push(item);}}else{await transferOnePlaylist(playlist,report,index,total,targetDest);}}catch(error){const mergedPt=error.partialTransfer&&failure.partialTransfer&&error.partialTransfer.playlistId===failure.partialTransfer.playlistId?{...error.partialTransfer,addedCount:(failure.partialTransfer.addedCount||0)+(error.partialTransfer.addedCount||0)}:error.partialTransfer||failure.partialTransfer||null;report.failures.push({playlist:playlist.title,playlistId:playlist.id,phase:error.phase||'match',partialTransfer:mergedPt,selectedItems:error.selectedItems||failure.selectedItems||null,error:transferErrorMessage(error)});if(isTransferPaused(error)){for(const later of pending.slice(index+1))report.failures.push({...later,phase:isSpotifyQuotaExceeded(error)?'quota':later.phase||'auth',error:transferErrorMessage(error)});quotaPaused=isSpotifyQuotaExceeded(error);authPaused=isTransferAuthorizationError(error);pauseError=error;}}processed=index+1;updateBulkProgress(processed,total,(quotaPaused||authPaused)?transferPauseMessage(pauseError):`Finished retry ${processed} of ${total}: ${playlist.title}`);if(quotaPaused||authPaused)break;await delay(2500);}}finally{bulkWorking=false;updateBulkButton();updateBulkProgress(processed,total,(quotaPaused||authPaused)?transferPauseMessage(pauseError):'Retry run finished. Review the updated report below.');renderBulkReport(report);loadTransferHistory();loadStatus();}}
$('#transfer-all').addEventListener('click',transferAllPlaylists);
$('#source-service').addEventListener('change',updateSourceUI);
$('#smart-sync')?.addEventListener('change',updateDestinationUI);
$('#save-spotify-client-id')?.addEventListener('click',async()=>{const raw=$('#spotify-client-id-input')?.value.trim()||'';const button=$('#save-spotify-client-id');button.disabled=true;try{const res=await api('/api/spotify/client-id',{method:'POST',body:JSON.stringify({clientId:raw})});try{if(raw)localStorage.setItem(customClientStorageKey,raw);else localStorage.removeItem(customClientStorageKey);}catch{}await loadStatus();showToast(raw?'Custom Spotify Client ID saved for this session. Connect Spotify now.':'Reverted to server default Spotify Client ID.');}catch(error){showToast(error.message);}finally{button.disabled=false;}});
$('#reset-spotify-client-id')?.addEventListener('click',()=>{$('#spotify-client-id-input').value='';$('#save-spotify-client-id').click();});
$('#enrich-isrcs')?.addEventListener('click',async()=>{if(!selectedPlaylist)return;const button=$('#enrich-isrcs');button.disabled=true;button.textContent='Resolving ISRCs…';try{const data=await api('/api/source/enrich',{method:'POST',body:JSON.stringify({source:selectedPlaylist.source||sourceService,playlistId:selectedPlaylist.id,title:selectedPlaylist.title})});showToast(`Pre-tagged ${data.enrichedCount} new ISRC(s) across ${data.count} tracks (0 Spotify quota spent).`);}catch(error){showToast(error.message);}finally{button.textContent='Pre-tag ISRCs';updateActionState();}});

// ─────────────────────────────────────────────
// File / QQ / NetEase imports & provider auth triggers
// ─────────────────────────────────────────────

/**
 * Reads selected local CSV, JSON, or text files via FileReader (`file.text()`) and imports them into the session.
 *
 * @returns {Promise<void>}
 */
async function handleLocalFilesImport(){const input=$('#local-files-input');const files=[...(input?.files||[])];if(!files.length){showToast('Choose one or more CSV, JSON, or text playlist files first.');return;}const button=$('#load-local-files');button.disabled=true;button.textContent='Parsing files…';try{const payload=await Promise.all(files.map(async file=>({name:file.name,content:await file.text()})));const result=await api('/api/import/files',{method:'POST',body:JSON.stringify({files:payload})});renderPlaylists(result.playlists||[]);if((result.playlists||[]).length===1){const first=$('#playlist-list input');if(first)first.click();}const totalTracks=(result.playlists||[]).reduce((sum,p)=>sum+(p.count||0),0);showToast(`Imported ${result.playlists.length} playlist(s) (${totalTracks} tracks).`);}catch(error){showToast(error.message);$('#playlist-message').hidden=false;$('#playlist-message').classList.remove('is-loading');$('#playlist-message').classList.add('is-error');$('#playlist-message').textContent=error.message;}finally{button.disabled=false;button.innerHTML='Load files <span>→</span>';}}
$('#load-local-files')?.addEventListener('click',handleLocalFilesImport);
$('#local-files-input')?.addEventListener('change',()=>{if($('#local-files-input').files?.length)handleLocalFilesImport();});
$('#export-source-csv')?.addEventListener('click',async()=>{if(!selectedPlaylist)return;const button=$('#export-source-csv');button.disabled=true;try{const data=await api('/api/source/export',{method:'POST',body:JSON.stringify({source:selectedPlaylist.source||sourceService,playlistId:selectedPlaylist.id,title:selectedPlaylist.title})});const link=document.createElement('a');link.href=URL.createObjectURL(new Blob([data.csv],{type:'text/csv;charset=utf-8'}));const safe=(selectedPlaylist.title||'playlist').toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-|-$/g,'')||'playlist';link.download=`${safe}.csv`;link.click();URL.revokeObjectURL(link.href);showToast(`Exported ${data.count} tracks to CSV.`);}catch(error){showToast(error.message);}finally{updateActionState();}});
$('#load-qq-playlist').addEventListener('click',async()=>{const button=$('#load-qq-playlist');button.disabled=true;button.textContent='Loading…';try{const result=await api('/api/qq/playlist',{method:'POST',body:JSON.stringify({url:$('#qq-playlist-url').value.trim()})});renderPlaylists([result.playlist]);const first=$('#playlist-list input');if(first)first.click();}catch(error){showToast(error.message);$('#playlist-message').hidden=false;$('#playlist-message').classList.remove('is-loading');$('#playlist-message').classList.add('is-error');$('#playlist-message').textContent=error.message;}finally{button.disabled=!qqConfigured;button.innerHTML='Load playlist <span>→</span>';}});
$('#load-netease-list').addEventListener('click',async()=>{const button=$('#load-netease-list');button.disabled=true;try{const result=await api('/api/import/netease',{method:'POST',body:JSON.stringify({title:$('#netease-playlist-name').value.trim(),tracks:$('#netease-track-list').value})});renderPlaylists([result.playlist]);const first=$('#playlist-list input');if(first)first.click();}catch(error){showToast(error.message);$('#playlist-message').hidden=false;$('#playlist-message').classList.remove('is-loading');$('#playlist-message').classList.add('is-error');$('#playlist-message').textContent=error.message;}finally{button.disabled=false;}});
$('#google-connect').addEventListener('click',async event=>{if(connections.youtube){event.preventDefault();if(!(await confirmDestructive('Disconnect YouTube Music from this session?','Disconnect')))return;api('/auth/logout',{method:'POST',body:JSON.stringify({provider:'youtube'})}).then(()=>{setConnection('youtube',false);if(sourceService==='youtube')updateSourceUI();}).catch(e=>showToast(e.message));}});
$('#spotify-connect').addEventListener('click',async event=>{if(connections.spotify){event.preventDefault();if(!(await confirmDestructive('Disconnect Spotify from this session?','Disconnect')))return;api('/auth/logout',{method:'POST',body:JSON.stringify({provider:'spotify'})}).then(()=>{setConnection('spotify',false);if(sourceService==='spotify')updateSourceUI();}).catch(e=>showToast(e.message));}});
// Apple MusicKit flow: fetch short-lived developer JWT (server-signed, consent-gated) -> configure MusicKit -> request Apple user token -> send user token to server.
$('#apple-connect').addEventListener('click',async event=>{event.preventDefault();if(connections.apple){if(!(await confirmDestructive('Disconnect Apple Music from this session?','Disconnect')))return;try{await api('/auth/logout',{method:'POST',body:JSON.stringify({provider:'apple'})});setConnection('apple',false);}catch(error){showToast(error.message);}return;}if(!$('#policy-consent').checked){showToast('Please agree to the Terms and review the Privacy Policy before connecting.');return;}try{if(!appleSessionToken)await loadStatus();const config=await api('/api/apple/developer-token',{method:'POST',body:JSON.stringify({token:appleSessionToken,consent:Boolean($('#policy-consent').checked)})});if(!window.MusicKit)throw new Error('Apple Music sign-in could not load. Check your internet connection and try again.');await window.MusicKit.configure({developerToken:config.developerToken,app:{name:'migrate',build:'0.1.0'}});const musicUserToken=await window.MusicKit.getInstance().authorize();const connected=await api('/auth/apple/connect',{method:'POST',body:JSON.stringify({musicUserToken})});setConnection('apple',true,connected.account);showToast('Apple Music connected.');}catch(error){showToast(error.message);}});
$('#policy-consent').addEventListener('change',event=>{try{if(event.target.checked)localStorage.setItem(consentStorageKey,'true');else localStorage.removeItem(consentStorageKey);}catch{}$$('.provider-connect').forEach(link=>link.classList.toggle('needs-consent',!event.target.checked));});
$$('.provider-connect').forEach(link=>link.addEventListener('click',event=>{const provider=link.dataset.provider;if(provider!=='apple'&&!connections[provider]&&!$('#policy-consent').checked){event.preventDefault();showToast('Please agree to the Terms and review the Privacy Policy before connecting.');}}));
$('#destination-service').addEventListener('change',event=>{destination=event.target.value==='apple'?'apple':'spotify';updateDestinationUI();});

// ─────────────────────────────────────────────
// Single-playlist match review modal, checkpoints & history rollback
// ─────────────────────────────────────────────

/**
 * Formats a plain-English confidence badge label and warning CSS class for one candidate match row.
 *
 * @param {object|null} candidate - Selected or top candidate returned by `/api/match`.
 * @param {string} selectedUri - Chosen track URI if above threshold, else empty string.
 * @returns {{text: string, cls: string}} Human label and CSS class (`match-confidence ...`).
 */
function describeMatchConfidence(candidate,selectedUri){if(!candidate)return {text:'Possible match · review before selecting',cls:'match-confidence warn'};const parts=[];if(candidate.isrcMatch)parts.push('Exact ISRC match');else if(candidate.matchQuality==='exact')parts.push('Exact match');else if(selectedUri)parts.push(`High-confidence suggestion (${candidate.score}%)`);else parts.push(`Possible match (${candidate.score ?? '?'}%) · review before selecting`);if(candidate.durationDiffMs>45000)parts.push(`⚠ Length differs by ${Math.round(candidate.durationDiffMs/1000)}s`);else if(candidate.durationDiffMs!==null&&candidate.durationDiffMs<=5000&&!candidate.isrcMatch)parts.push('Duration match');const cls=candidate.durationDiffMs>45000||!selectedUri?'match-confidence warn':candidate.isrcMatch||candidate.matchQuality==='exact'?'match-confidence exact':'match-confidence';return {text:parts.join(' · '),cls};}
/**
 * Renders the per-track match table (`Exact`, `Needs review`, `Unmatched`) inside `#match-dialog` for human inspection.
 *
 * @returns {void}
 */
function renderMatches(){const source=matchData.tracks||[];const target=matchData.destination==='apple'?'Apple Music':'Spotify';$('#match-title').textContent=matchData.title||'Track matches';$('#match-summary').textContent=matchData.partial?`Matched ${source.length} of ${matchData.totalSourceTracks||source.length} tracks before Spotify quota paused (${matchData.matched} high-confidence). Matched tracks stay cached on disk — you can transfer what matched now or switch to your own Client ID.`:`${matchData.matched} high-confidence ${matchData.matched===1?'match':'matches'} · ${matchData.unmatched} ${matchData.unmatched===1?'needs':'need'} review. You choose what goes into ${target}.`;$('#target-name').value=matchData.title||'';const tally=$('#match-tally');if(tally){const exactN=source.filter(t=>t.match?.uri&&(t.candidates||[]).some(c=>c.uri===t.match.uri&&(c.isrcMatch||c.matchQuality==='exact'))).length;const missingN=source.filter(t=>!(t.candidates||[]).length).length;const reviewN=Math.max(0,source.length-exactN-missingN);tally.hidden=!source.length;tally.innerHTML=`<div class="result-stat is-matched"><b>${exactN}</b><span>Matched</span></div><div class="result-stat is-review"><b>${reviewN}</b><span>Needs review</span></div><div class="result-stat is-missing"><b>${missingN}</b><span>Unmatched</span></div>`;}$('#match-list').innerHTML=source.length?source.map((track,index)=>{const candidates=track.candidates||[];const selected=track.match?.uri||'';const topCand=candidates.find(c=>c.uri===selected)||candidates[0];const meta=describeMatchConfidence(topCand,selected);const srcMeta=[track.artist||'Source track',track.duration||'',track.isrc?`ISRC ${track.isrc}`:''].filter(Boolean).join(' · ');const bucket=!candidates.length?'is-missing':meta.cls.includes('exact')?'is-exact':meta.cls.includes('warn')||!selected?'is-review':'is-matched';return `<div class="match-row ${bucket}"><input class="check match-check" type="checkbox" data-track="${index}" ${selected?'checked':''}><div class="match-source"><b>${escapeHtml(track.title)}</b><small>${escapeHtml(srcMeta)}</small></div><span class="match-arrow">→</span><div class="match-target">${candidates.length?`<select aria-label="${target} match for ${escapeHtml(track.title)}" data-match="${index}">${candidates.map(item=>`<option value="${escapeHtml(item.uri)}" ${item.uri===selected?'selected':''}>${escapeHtml(item.title)} · ${escapeHtml(item.artist)}${item.duration?` (${escapeHtml(item.duration)})`:''}</option>`).join('')}</select><small class="${meta.cls}">${escapeHtml(meta.text)}</small>`:`<span class="no-match">No ${target} match found</span>`}</div></div>`;}).join(''):'<div class="empty-state">This playlist has no transferable tracks.</div>';$('#match-list').querySelectorAll('.match-check').forEach(input=>input.addEventListener('change',updateMatchCount));$('#match-list').querySelectorAll('select[data-match]').forEach(select=>select.addEventListener('change',()=>{const idx=Number(select.dataset.match);const checkbox=$(`.match-check[data-track="${idx}"]`);checkbox.checked=true;const chosen=(matchData.tracks[idx]?.candidates||[]).find(c=>c.uri===select.value);const labelEl=select.closest('.match-target').querySelector('.match-confidence');const warn=chosen?.durationDiffMs>45000?` · ⚠ Length differs by ${Math.round(chosen.durationDiffMs/1000)}s`:'';labelEl.className=warn?'match-confidence warn':'match-confidence';labelEl.textContent=`Your selected match${warn}`;updateMatchCount();}));$('#create-playlist').textContent=`${$('#smart-sync')?.checked?'Sync':'Create private'} ${target} playlist →`;updateMatchCount();$('#match-summary').hidden=!source.length;$('#create-playlist').hidden=!source.length;$('#transfer-success').hidden=true;}
/**
 * Updates the checked-track counter label inside the review modal and disables submit when 0 songs are selected.
 *
 * @returns {void}
 */
function updateMatchCount(){const count=$$('.match-check').filter(x=>x.checked).length;$('#match-count').textContent=`${count} ${count===1?'track':'tracks'} selected`;$('#create-playlist').disabled=count===0;}
/**
 * Selects all matching DOM elements as an Array (`[...document.querySelectorAll(...)]`).
 *
 * @param {string} selector - CSS selector string.
 * @returns {Array<Element>} Array of matching elements.
 */
function $$(selector){return [...document.querySelectorAll(selector)];}
/**
 * Confirms with the user before asking `/api/transfer/rollback` to undo a Spotify playlist transfer.
 *
 * @param {string} txId - Session transfer transaction ID.
 * @param {HTMLButtonElement|null} button - Trigger button to disable while rolling back.
 * @returns {Promise<boolean>} True if rollback succeeded, false if cancelled or failed.
 */
async function rollbackTransaction(txId,button){if(!txId)return;if(!(await confirmDestructive('Undo this transfer? Spotify will unfollow a playlist this session created, or remove only the tracks this transfer added.','Undo transfer')))return false;if(button){button.disabled=true;button.textContent='Undoing…';}try{await api('/api/transfer/rollback',{method:'POST',body:JSON.stringify({txId})});showToast('Playlist change rolled back.');await loadTransferHistory();if(sourceService==='spotify'&&connections.spotify)loadPlaylists();return true;}catch(error){showToast(transferErrorMessage(error));if(button){button.disabled=false;button.textContent='Undo';}return false;}}
/**
 * Loads saved mid-playlist match checkpoints from `/api/checkpoints` so users can resume or dismiss them.
 *
 * @returns {Promise<void>}
 */
async function loadCheckpoints(){const host=$('#saved-checkpoints');if(!host)return;try{const data=await api('/api/checkpoints');const list=data.checkpoints||[];if(!list.length){host.hidden=true;host.innerHTML='';return;}host.hidden=false;host.innerHTML=`<div class="transfer-history-head"><b>Saved partial checkpoints</b><small>${list.length} resumable ${list.length===1?'playlist':'playlists'}</small></div><div class="history-list">${list.map((ck,idx)=>{const target=ck.destination==='apple'?'Apple Music':'Spotify';const summary=`${ck.source} → ${target} · ${(ck.tracks||[]).length}/${ck.totalSourceTracks||ck.tracks?.length||0} tracks matched`;return `<div class="history-row"><div><b>${escapeHtml(ck.title||'Saved playlist')}</b><small>${escapeHtml(summary)}</small></div><div class="checkpoint-actions"><button class="rollback-btn resume-cp-btn" data-cp-idx="${idx}">Review saved (${ck.matched||0}) →</button><button class="text-button dismiss-cp-btn" data-cp-key="${escapeHtml(ck.checkpointKey)}">Dismiss</button></div></div>`;}).join('')}</div>`;host.querySelectorAll('.resume-cp-btn').forEach(btn=>btn.addEventListener('click',()=>{const ck=list[Number(btn.dataset.cpIdx)];if(!ck)return;matchData=ck;renderMatches();dialog.showModal();}));host.querySelectorAll('.dismiss-cp-btn').forEach(btn=>btn.addEventListener('click',async()=>{if(!(await confirmDestructive('Dismiss this saved checkpoint? You can match the playlist again later, but this partial progress will be removed from the session.','Dismiss checkpoint')))return;await api('/api/checkpoints/delete',{method:'POST',body:JSON.stringify({checkpointKey:btn.dataset.cpKey})}).catch(()=>{});loadCheckpoints();}));}catch{}}
/**
 * Fetches `/api/history` and renders transfer records with one-click Undo buttons (Spotify only).
 *
 * @returns {Promise<void>}
 */
async function loadTransferHistory(){const host=$('#transfer-history');if(!host)return;try{const data=await api('/api/history');const history=data.history||[];if(!history.length){host.hidden=true;host.innerHTML='';return;}host.hidden=false;host.innerHTML=`<div class="transfer-history-head"><b>Session transfer history &amp; rollback</b><small>${history.length} recent ${history.length===1?'action':'actions'}</small></div><div class="history-list">${history.map(tx=>{const target=tx.destination==='apple'?'Apple Music':'Spotify';const when=tx.timestamp?new Date(tx.timestamp).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'';const summary=`${target} · ${tx.action} · +${tx.addedCount}${tx.skippedExisting?` (${tx.skippedExisting} skipped)`:''}${when?` · ${when}`:''}`;const ctrl=tx.rolledBack?'<span class="rolled-back-badge">Rolled back</span>':tx.destination==='spotify'?`<button class="rollback-btn" data-tx-id="${escapeHtml(tx.txId)}">Undo</button>`:'<span class="rolled-back-badge">Apple Music undo unavailable</span>';return `<div class="history-row"><div>${tx.url?`<a href="${escapeHtml(tx.url)}" target="_blank" rel="noreferrer">${escapeHtml(tx.playlistName)}</a>`:`<b>${escapeHtml(tx.playlistName)}</b>`}<small>${escapeHtml(summary)}</small></div>${ctrl}</div>`;}).join('')}</div>`;host.querySelectorAll('.rollback-btn').forEach(btn=>btn.addEventListener('click',()=>rollbackTransaction(btn.dataset.txId,btn)));}catch{}}
$('#create-playlist').addEventListener('click',async()=>{const chosen=$$('.match-check').filter(x=>x.checked).map(input=>{const index=Number(input.dataset.track);const source=matchData.tracks[index];const select=$(`select[data-match="${index}"]`);return select?.value||source.match?.uri;}).filter(Boolean);const name=$('#target-name').value.trim();const target=matchData.destination==='apple'?'Apple Music':'Spotify';const smartSync=Boolean($('#smart-sync')?.checked);if(!name){showToast('Add a name for the new playlist.');return;}const button=$('#create-playlist');button.disabled=true;button.textContent=smartSync?'Syncing playlist…':'Creating playlist…';try{const result=await api('/api/transfer',{method:'POST',body:JSON.stringify({name,uris:chosen,destination:matchData.destination||'spotify',smartSync})});$('#match-list').hidden=true;$('.name-label').hidden=true;$('#target-name').hidden=true;$('.match-actions').hidden=true;$('#match-summary').hidden=true;const success=$('#transfer-success');success.hidden=false;const heading=result.action==='skipped_existing'?'Already up to date':result.action==='updated'?'Playlist updated':'Playlist created';const detail=result.action==='skipped_existing'?`All ${result.skippedExisting} selected track(s) are already in <b>${escapeHtml(result.name)}</b> on ${target}.`:result.action==='updated'?`Added ${result.count} new ${result.count===1?'track':'tracks'} to <b>${escapeHtml(result.name)}</b> in ${target}${result.skippedExisting?` (${result.skippedExisting} duplicate(s) skipped)`:''}.`:`<b>${escapeHtml(result.name)}</b> is now in ${target} with ${result.count} selected ${result.count===1?'track':'tracks'}${result.skippedExisting?` (${result.skippedExisting} duplicate(s) skipped)`:''}.`;const undoHtml=result.txId&&matchData.destination==='spotify'?`<button class="rollback-btn undo-inline" id="undo-last-transfer" data-tx-id="${escapeHtml(result.txId)}">Undo this transfer</button>`:'';success.innerHTML=`<span class="success-mark">✓</span><h3>${heading}</h3><p>${detail}</p>${result.url?`<a href="${escapeHtml(result.url)}" target="_blank" rel="noreferrer">Open in ${target} ↗</a>`:''}${undoHtml}<button class="primary-btn success-done">Done <span>→</span></button>`;$('#undo-last-transfer')?.addEventListener('click',async e=>{const ok=await rollbackTransaction(result.txId,e.target);if(ok)e.target.textContent='Undone ✓';});$('.success-done').addEventListener('click',()=>{dialog.close();resetDialog();});loadTransferHistory();}catch(error){const msg=transferErrorMessage(error);showToast(msg,isSpotifyQuotaExceeded(error)?7000:4200);if(isSpotifyQuotaExceeded(error))loadStatus();button.disabled=false;button.textContent=`${smartSync?'Sync':'Create private'} ${target} playlist →`;}});
/**
 * Clears modal state and restores hidden review controls before reusing `#match-dialog`.
 *
 * @returns {void}
 */
function resetDialog(){matchData=null;$('#match-list').hidden=false;$('.name-label').hidden=false;$('#target-name').hidden=false;$('.match-actions').hidden=false;$('#match-summary').hidden=false;$('#create-playlist').hidden=false;$('#transfer-success').hidden=true;}
$('.dialog-close').addEventListener('click',()=>{dialog.close();resetDialog();});dialog.addEventListener('close',resetDialog);

// ─────────────────────────────────────────────
// Smart sorting, vibe-clash auditor & match modal launcher
// ─────────────────────────────────────────────

/**
 * Populates `#saved-preferences` from `GET /api/preferences` for signed-in users or shows the guest notice cleanly.
 *
 * @param {object} status - Payload from `GET /api/status`.
 * @returns {Promise<void>}
 */
async function syncAccountPreferencesUI(status){
  const signedInEl=$('#saved-prefs-signed-in');const guestEl=$('#saved-prefs-guest');
  const badge=$('#saved-prefs-badge');const userEl=$('#saved-prefs-user');
  const textarea=$('#saved-preferences');const note=$('#saved-prefs-status');
  if(!signedInEl||!guestEl)return;
  if(!status?.user){
    signedInEl.hidden=true;guestEl.hidden=false;
    if(badge)badge.textContent='Guest';
    if(textarea)textarea.value='';
    return;
  }
  signedInEl.hidden=false;guestEl.hidden=true;
  if(userEl)userEl.textContent=status.user.email||'your account';
  if(badge)badge.textContent='Account';
  try{
    const data=await api('/api/preferences');
    const text=String(data.preferences||'');
    if(textarea)textarea.value=text;
    if(badge)badge.textContent=text.trim()?'Saved in DB':'Not set';
    if(note)note.textContent=text.trim()?'Loaded from database — respected on every sort and audit.':'No saved rules yet. Add rules below and click Save.';
  }catch(error){
    if(note)note.textContent=error.message||'Could not load saved preferences.';
  }
}
$('#save-preferences')?.addEventListener('click',async()=>{
  const textarea=$('#saved-preferences');const btn=$('#save-preferences');
  const badge=$('#saved-prefs-badge');const note=$('#saved-prefs-status');
  if(!textarea||!btn)return;
  btn.disabled=true;
  try{
    const result=await api('/api/preferences',{method:'PUT',body:JSON.stringify({preferences:textarea.value})});
    const text=String(result.preferences||'');
    textarea.value=text;
    if(badge)badge.textContent=text.trim()?'Saved in DB':'Cleared';
    if(note)note.textContent=text.trim()?'Saved to your account database and active for future sorts.':'Saved preferences cleared.';
    await loadAiStatus();
    showToast(text.trim()?'Sorting preferences saved to your account.':'Saved preferences cleared.');
  }catch(error){showToast(error.message);}
  finally{btn.disabled=false;}
});
/**
 * Formats an optional pill summarizing saved DB preference rules honored during sorting or auditing.
 *
 * @param {object} meta - `appliedPreferences` descriptor returned by `/api/sort/audit` or `/api/ai/suggest`.
 * @returns {string} HTML pill markup or empty string.
 */
function renderAppliedPrefsNote(meta){
  if(!meta)return '';
  const rules=Array.isArray(meta.rules)?meta.rules:[];
  if(!meta.hasSavedPreferences&&!rules.length)return '';
  const summary=rules.length?rules.join(' · '):'Saved account preferences applied';
  return `<div class="audit-pill-row"><span class="audit-pill">Preferences: ${escapeHtml(summary)}</span></div>`;
}
/**
 * Updates Smart-sort / Audit buttons and displays whether built-in Smart Rules or Hybrid LLM mode is active.
 *
 * @returns {void}
 */
function updateAiState(){const suggestBtn=$('#generate-suggestions');const auditBtn=$('#audit-playlist');const src=selectedPlaylist?.source||sourceService;const canRun=!aiWorking&&isSourceReady(src)&&Boolean(selectedPlaylist);if(suggestBtn)suggestBtn.disabled=!canRun;if(auditBtn)auditBtn.disabled=!canRun;const status=$('#ai-provider-status');if(!status)return;const prefTag=aiStatus.personalPreferencesLoaded?' · saved preferences loaded':'';if(aiStatus.llmConfigured){status.textContent=`Hybrid mode: ${aiStatus.provider} · ${aiStatus.model} + Vibe Guardrails${prefTag}`;}else{status.textContent=`Built-in Smart Engine · ${aiStatus.model||'taxonomy-v1'} ready (0 API key needed · optional LLM in .env)${prefTag}`;}}
/**
 * Queries `/api/ai/status` to discover configured AI provider capabilities, falling back gracefully on error.
 *
 * @returns {Promise<void>}
 */
async function loadAiStatus(){try{aiStatus=await api('/api/ai/status');}catch(error){aiStatus={configured:true,builtInReady:true,llmConfigured:false,provider:'Built-in Smart Engine',model:'taxonomy-v1',setupHint:error.message};}updateAiState();}
/**
 * Saves approved audit splits or smart-sorted groups into workspace playlists via `/api/sort/apply` and opens Libraries.
 *
 * @param {Array<object>} groups - Proposed split playlist objects `{ name, trackIds }`.
 * @param {object} sourceMeta - Metadata carrying the originating `{ source }` service.
 * @returns {Promise<void>}
 */
async function applySortedGroupsToWorkspace(groups,sourceMeta){
  if(!selectedPlaylist||!groups?.length)return;
  try{
    const result=await api('/api/sort/apply',{method:'POST',body:JSON.stringify({source:sourceMeta.source||selectedPlaylist.source||sourceService,playlistId:selectedPlaylist.id,playlists:groups,replaceSource:(sourceMeta.source||selectedPlaylist.source||sourceService)==='file'})});
    sourceService='file';$('#source-service').value='file';
    $('#refresh-playlists').hidden=true;$('#file-import').hidden=false;$('#qq-import').hidden=true;$('#netease-import').hidden=true;
    $('#source-playlist-heading').textContent='Sorted & imported playlists';
    renderPlaylists(result.playlists||[]);
    showAppView('library');
    const firstNew=$('#playlist-list input');if(firstNew)firstNew.click();
    showToast(`Created ${result.created.length} clean workspace playlist(s) ready to export or transfer.`);
  }catch(error){showToast(error.message);}
}
/**
 * Renders health score, flagged vibe/country/language clashes, duplicates, non-songs, and split buttons into `#suggestions`.
 *
 * @param {object} audit - Response from `POST /api/sort/audit`.
 * @returns {void}
 */
function renderAuditReport(audit){
  const host=$('#suggestions');host.classList.add('has-ai-plan');
  const sum=audit.summary||{};
  const tracksById=new Map((audit.tracks||[]).map(t=>[t.videoId,t]));
  const sourceById=new Map((audit.sourceTracks||[]).map(t=>[t.videoId,t]));
  const healthCls=audit.healthScore>=85?'audit-health':'audit-health warn';
  /** Formats one collapsible issue list if `items` is non-empty. @param {string} title @param {Array} items @param {Function} fmt @returns {string} */
  const issueSection=(title,items,fmt)=>items?.length?`<details open class="ai-review-notes"><summary>${title} (${items.length})</summary><ul>${items.map(fmt).join('')}</ul></details>`:'';
  const splits=audit.recommendedSplits||[];
  const target=destination==='apple'?'Apple Music':'Spotify';
  const cleanIds=(audit.sourceTracks||[]).filter(t=>{const id=t.videoId;return !audit.nonSongs.some(x=>x.videoId===id)&&!audit.duplicates.some(x=>x.videoId===id)&&!audit.vibeClashes.some(x=>x.videoId===id)&&!audit.languageMismatches.some(x=>x.videoId===id)&&!(audit.countryMismatches||[]).some(x=>x.videoId===id);}).map(t=>t.videoId);
  const splitCards=splits.map((group,index)=>`<article class="ai-group-card"><div class="ai-group-top"><span class="ai-category">${escapeHtml(group.category||'vibe')}</span><span class="ai-confidence high">cohesive cluster</span></div><h3>${escapeHtml(group.name)}</h3><p>${escapeHtml(group.description||'')}</p><small class="ai-rationale">${escapeHtml(group.reason||'')}</small><div class="ai-group-count">${group.trackIds.length} ${group.trackIds.length===1?'track':'tracks'}</div><button class="ai-transfer-btn" data-audit-group="${index}" ${connections[destination]?'':'disabled'}>Review matches for ${target} <span>→</span></button></article>`).join('');
  const applyBtns=`<div class="apply-sort-row">${splits.length>1?`<button class="apply-sort-btn" id="apply-audit-splits">Save ${splits.length} split playlists to workspace →</button>`:''}${cleanIds.length&&sum.needsClean?`<button class="rollback-btn" id="apply-audit-clean">Keep only ${cleanIds.length} clean tracks →</button>`:''}</div>`;
  host.innerHTML=`<div class="ai-plan-heading"><span class="${healthCls}">Health score: ${audit.healthScore}/100</span><b>Audit for "${escapeHtml(audit.sourcePlaylist||audit.title)}"</b><small>${sum.totalTracks} tracks · ${sum.cleanTracks} clean · ${sum.distinctVibeFamilies} vibe ${sum.distinctVibeFamilies===1?'family':'families'}</small>${renderAppliedPrefsNote(audit.appliedPreferences)}<div class="audit-pill-row"><span class="audit-pill ${sum.vibeClashesCount?'warn':''}">${sum.vibeClashesCount} vibe clashes</span><span class="audit-pill ${sum.countryMismatchesCount?'warn':''}">${sum.countryMismatchesCount||0} country mismatches</span><span class="audit-pill ${sum.languageMismatchesCount?'warn':''}">${sum.languageMismatchesCount} language mismatches</span><span class="audit-pill ${sum.nonSongsCount?'warn':''}">${sum.nonSongsCount} non-songs/mixes</span><span class="audit-pill ${sum.duplicatesCount?'warn':''}">${sum.duplicatesCount} duplicates</span></div>${applyBtns}</div>${splitCards}${issueSection('Vibe / genre-family clashes',audit.vibeClashes,x=>`<li><b>${escapeHtml(x.title)}</b> — ${escapeHtml(x.artist||'Unknown')} -> <code>${escapeHtml(x.genre)}</code> (move to <b>${escapeHtml(x.suggestedPlaylist)}</b>)</li>`)}${issueSection('Artist country mismatches',audit.countryMismatches,x=>`<li><b>${escapeHtml(x.title)}</b> — country=<code>${escapeHtml(x.actualCountry)}</code> (expected ${escapeHtml((x.expectedCountries||[]).join('/'))})</li>`)}${issueSection('Vocal language mismatches',audit.languageMismatches,x=>`<li><b>${escapeHtml(x.title)}</b> — language=<code>${escapeHtml(x.actualLanguage)}</code> (expected ${escapeHtml((x.expectedLanguages||[]).join('/'))})</li>`)}${issueSection('Non-song mixes / clips',audit.nonSongs,x=>`<li><b>${escapeHtml(x.title)}</b> — ${escapeHtml(x.issue)}</li>`)}${issueSection('Duplicate songs',audit.duplicates,x=>`<li><b>${escapeHtml(x.title)}</b> — ${escapeHtml(x.artist||'')} (duplicate)</li>`)}`;
  host.querySelectorAll('[data-audit-group]').forEach(btn=>btn.addEventListener('click',()=>{const grp=splits[Number(btn.dataset.auditGroup)];if(grp&&selectedPlaylist)openMatchReview(selectedPlaylist.id,grp.name,grp.trackIds,btn);}));
  $('#apply-audit-splits')?.addEventListener('click',()=>applySortedGroupsToWorkspace(splits,audit));
  $('#apply-audit-clean')?.addEventListener('click',async()=>{if(!(await confirmDestructive(`Save a cleaned copy with ${cleanIds.length} tracks and leave the flagged songs out of that workspace playlist?`,'Save cleaned playlist')))return;applySortedGroupsToWorkspace([{name:`${audit.sourcePlaylist||audit.title} (Clean)`,trackIds:cleanIds}],audit);});
}
/**
 * Renders Smart-sort / Hybrid LLM proposed playlists, unassigned singletons, and quarantined review notes.
 *
 * @param {object} plan - Response from `POST /api/ai/suggest`.
 * @returns {void}
 */
function renderAiPlan(plan){
  const host=$('#suggestions');
  host.classList.add('has-ai-plan');
  const groups=plan.playlists||[];
  const tracksById=new Map((plan.tracks||[]).map(track=>[track.videoId,track]));
  const sourceById=new Map((plan.sourceTracks||[]).map(track=>[track.videoId,track]));
  const groupedIds=new Set(groups.flatMap(group=>group.trackIds||[]));
  /** Builds HTML list rows showing track genre/emotion/language tags. @param {Array} items @returns {string} */
  const trackRows=items=>items.map(item=>{const tag=tracksById.get(item.videoId)||{};return `<div class="ai-track-row"><b>${escapeHtml(item.title||item.videoId)}</b><small>${escapeHtml(item.artist||'Unknown artist')} · ${escapeHtml(tag.genre||'Unknown genre')} · ${escapeHtml(tag.emotion||'Unknown emotion')} · ${escapeHtml(tag.language||'Unknown language')} · ${escapeHtml(tag.confidence||'low')} confidence</small><small>${escapeHtml(tag.reason||'')}</small></div>`;}).join('');
  const target=destination==='apple'?'Apple Music':'Spotify';
  const cards=groups.map((group,index)=>{
    const items=(group.trackIds||[]).map(id=>sourceById.get(id)).filter(Boolean);
    return `<article class="ai-group-card"><div class="ai-group-top"><span class="ai-category">${escapeHtml(group.category||'playlist')}</span><span class="ai-confidence ${escapeHtml(group.confidence||'low')}">${escapeHtml(group.confidence||'low')} confidence</span></div><h3>${escapeHtml(group.name)}</h3><p>${escapeHtml(group.description||'')}</p><small class="ai-rationale">${escapeHtml(group.reason||'')}</small><div class="ai-group-count">${items.length} ${items.length===1?'track':'tracks'}</div><details><summary>Review these tracks and their tags</summary><div class="ai-track-list">${trackRows(items)}</div></details><button class="ai-transfer-btn" data-ai-group="${index}" ${connections[destination]?'':'disabled'}>Review matches for ${target} <span>→</span></button></article>`;
  }).join('');
  const notes=(plan.reviewNotes||[]).map(note=>{const track=sourceById.get(note.videoId);return `<li><b>${escapeHtml(track?.title||note.videoId)}</b> — ${escapeHtml(note.reason)}</li>`;}).join('');
  const ungrouped=(plan.tracks||[]).filter(track=>!groupedIds.has(track.videoId)).map(track=>sourceById.get(track.videoId)||track);
  const unassigned=ungrouped.length?`<details class="ai-unassigned"><summary>${ungrouped.length} track${ungrouped.length===1?'':'s'} not assigned to a suggested playlist</summary><div class="ai-track-list">${trackRows(ungrouped)}</div></details>`:'';
  const lowConfidence=(plan.tracks||[]).filter(track=>track.confidence==='low').length;
  const applyRow=groups.length?`<div class="apply-sort-row"><button class="apply-sort-btn" id="apply-sort-plan">Save ${groups.length} sorted ${groups.length===1?'playlist':'playlists'} to workspace →</button></div>`:'';
  host.innerHTML=`<div class="ai-plan-heading"><b>${escapeHtml(plan.summary||'Playlist plan ready to review.')}</b><small>${plan.analyzed} tracks · ${lowConfidence} low-confidence tags · ${escapeHtml(plan.provider)} / ${escapeHtml(plan.model)}</small>${renderAppliedPrefsNote(plan.appliedPreferences)}${applyRow}</div>${cards||'<p class="ai-no-groups">No coherent multi-track clusters met the minimum size. Singletons are listed below so nothing is force-dumped.</p>'}${unassigned}${notes?`<details class="ai-review-notes"><summary>${plan.reviewNotes.length} item${plan.reviewNotes.length===1?'':'s'} quarantined / flagged for review</summary><ul>${notes}</ul></details>`:''}<div class="ai-plan-footer">Sorted playlists are validated against vibe-family, vocal-language, duplicate, and non-song rules before anything is transferred. ${connections[destination]?`Review matches or save to workspace to bulk-transfer to ${target}.`:`Save to workspace or connect ${target} to transfer.`}</div>`;
  host.querySelectorAll('[data-ai-group]').forEach(button=>button.addEventListener('click',()=>{const group=groups[Number(button.dataset.aiGroup)];if(group&&selectedPlaylist)openMatchReview(selectedPlaylist.id,group.name,group.trackIds,button);}));
  $('#apply-sort-plan')?.addEventListener('click',()=>applySortedGroupsToWorkspace(groups,plan));
}
/**
 * Calls `/api/match` for either a full playlist or one suggested subgroup and opens `#match-dialog` for confirmation.
 *
 * @param {string} playlistId - Source playlist ID.
 * @param {string} title - Playlist or group title.
 * @param {Array<string>|null} trackIds - Optional subset of `videoId`s when matching a single AI/audit group.
 * @param {HTMLButtonElement} button - Trigger button disabled while matching.
 * @returns {Promise<void>}
 */
async function openMatchReview(playlistId,title,trackIds,button){if(!selectedPlaylist)return;button.disabled=true;const oldText=button.innerHTML;const destLabel=destination==='apple'?'Apple Music':'Spotify';button.textContent=`Finding ${destLabel} matches…`;try{const quotaSaver=$('#quota-saver')?.checked!==false;const smartSync=Boolean($('#smart-sync')?.checked);matchData=await matchPlaylistChunked({playlistId,title,trackIds,destination,source:selectedPlaylist.source||'youtube',quotaSaver,smartSync},(prog)=>{button.textContent=prog.phase==='cooldown'?`Paused (${prog.second}s)…`:`Finding ${destLabel} (${prog.matchedSoFar}/${prog.total})…`;});renderMatches();dialog.showModal();if(matchData.partial){loadStatus();loadCheckpoints();showToast('Spotify quota paused mid-playlist — partial matches loaded cleanly.',6000);}}catch(error){const msg=transferErrorMessage(error);showToast(msg,isSpotifyQuotaExceeded(error)?7000:4200);if(isSpotifyQuotaExceeded(error))loadStatus();}finally{button.innerHTML=oldText;button.disabled=!connections[destination];}}
$('#review-transfer').addEventListener('click',()=>{if(selectedPlaylist)openMatchReview(selectedPlaylist.id,selectedPlaylist.title,null,$('#review-transfer'));});
$('#generate-suggestions').addEventListener('click',async()=>{if(!selectedPlaylist)return;aiWorking=true;updateAiState();const button=$('#generate-suggestions');const oldText=button.innerHTML;button.textContent='Sorting playlist…';const host=$('#suggestions');host.classList.remove('has-ai-plan');host.innerHTML='<div class="suggestion-empty"><span>✧</span><div><b>Analyzing tracks &amp; checking vibe coherence…</b><small>Checking genres, vocal scripts, non-songs, and duplicates.</small></div></div>';try{const plan=await api('/api/ai/suggest',{method:'POST',body:JSON.stringify({playlistId:selectedPlaylist.id,title:selectedPlaylist.title,request:$('#ai-request').value.trim(),source:selectedPlaylist.source||'youtube'})});aiPlan=plan;renderAiPlan(plan);}catch(error){host.classList.add('has-ai-plan');host.innerHTML=`<div class="ai-plan-heading"><b>Could not sort playlist</b><small>${escapeHtml(error.message)}</small></div>`;showToast(error.message);}finally{aiWorking=false;button.innerHTML=oldText;updateAiState();}});
$('#audit-playlist')?.addEventListener('click',async()=>{if(!selectedPlaylist)return;aiWorking=true;updateAiState();const button=$('#audit-playlist');const oldText=button.textContent;button.textContent='Auditing…';const host=$('#suggestions');host.classList.remove('has-ai-plan');host.innerHTML='<div class="suggestion-empty"><span>◈</span><div><b>Auditing playlist vibes &amp; language coherence…</b><small>Detecting mixed genres, language outliers, mixes, and duplicates.</small></div></div>';try{const audit=await api('/api/sort/audit',{method:'POST',body:JSON.stringify({playlistId:selectedPlaylist.id,title:selectedPlaylist.title,request:$('#ai-request').value.trim(),source:selectedPlaylist.source||'youtube'})});renderAuditReport(audit);}catch(error){host.classList.add('has-ai-plan');host.innerHTML=`<div class="ai-plan-heading"><b>Could not audit playlist</b><small>${escapeHtml(error.message)}</small></div>`;showToast(error.message);}finally{aiWorking=false;button.textContent=oldText;updateAiState();}});
const params=new URLSearchParams(location.search);if(params.has('connected')){history.replaceState({},'',location.pathname);showToast(`${params.get('connected')==='google'?'YouTube':'Spotify'} account connected.`);}else if(params.has('auth')){history.replaceState({},'',location.pathname);showToast('Sign-in was cancelled.');}
loadStatus();loadAiStatus();loadCheckpoints();loadTransferHistory();


// ─────────────────────────────────────────────
// Workspace navigation shell, confirmation modal & step rail
// ─────────────────────────────────────────────

/**
 * Opens an accessible modal confirmation prompt before destructive actions (disconnect, undo, dismiss checkpoint).
 *
 * @param {string} message - Confirmation prompt shown to the user.
 * @param {string} [acceptLabel] - Label for the confirm button.
 * @returns {Promise<boolean>} Resolves true if confirmed, false if cancelled.
 */
function confirmDestructive(message, acceptLabel){
  const dlg = document.getElementById('confirm-dialog');
  if(!dlg) return Promise.resolve(false);
  return new Promise(resolve => {
    const messageEl = document.getElementById('confirm-message');
    const accept = document.getElementById('confirm-accept');
    if(messageEl) messageEl.textContent = message;
    if(accept) accept.textContent = acceptLabel || 'Continue';
    const finish = () => {
      dlg.removeEventListener('close', finish);
      resolve(dlg.returnValue === 'confirm');
    };
    dlg.addEventListener('close', finish);
    if(!dlg.open) dlg.showModal();
    // Focus cancel by default so an accidental Enter press never triggers a destructive action.
    dlg.querySelector('[value="cancel"]')?.focus();
  });
}

/**
 * Highlights active source/destination service tiles on the Start view and updates the `From -> To` pill text.
 *
 * @returns {void}
 */
function syncRouteTiles(){
  const source = $('#source-service')?.value || 'youtube';
  const dest = $('#destination-service')?.value || 'spotify';
  const names = {youtube:'YouTube Music', spotify:'Spotify', file:'CSV or JSON', qq:'QQ Music', netease:'NetEase', apple:'Apple Music'};
  document.querySelectorAll('[data-pick-source]').forEach(btn => btn.classList.toggle('is-selected', btn.dataset.pickSource === source));
  document.querySelectorAll('[data-pick-destination]').forEach(btn => btn.classList.toggle('is-selected', btn.dataset.pickDestination === dest));
  const pair = document.getElementById('route-pair-label');
  if(pair) pair.textContent = (names[source] || source) + ' → ' + (names[dest] || dest);
}
/**
 * Hides the Move view's idle empty state once bulk progress or a completed report is visible.
 *
 * @returns {void}
 */
function syncMoveStage(){
  const idle = document.getElementById('move-idle');
  if(!idle) return;
  const moving = $('#bulk-progress') && !$('#bulk-progress').hidden;
  const done = $('#bulk-report') && !$('#bulk-report').hidden && $('#bulk-report').innerHTML.trim();
  idle.hidden = Boolean(moving || done);
}
/**
 * Syncs the selected playlist title and track count across all workspace chrome labels (`[data-selected-name]`).
 *
 * @returns {void}
 */
function syncSelectionChrome(){
  const name = selectedPlaylist?.title || 'No playlist selected';
  const meta = selectedPlaylist ? `${selectedPlaylist.count} ${selectedPlaylist.count===1?'track':'tracks'} · ${selectedPlaylist.privacy||'private'}` : 'Select a playlist in Library';
  document.querySelectorAll('[data-selected-name]').forEach(el => { el.textContent = name; });
  document.querySelectorAll('[data-selected-meta]').forEach(el => { el.textContent = meta; });
}
/**
 * Hides the History view's empty-state placeholder whenever either transfer history or saved checkpoints exist.
 *
 * @returns {void}
 */
function syncHistoryEmpty(){
  const hist = document.getElementById('transfer-history');
  const cps = document.getElementById('saved-checkpoints');
  const empty = document.getElementById('history-empty');
  if(!empty) return;
  const hasHist = hist && !hist.hidden && hist.textContent.trim();
  const hasCp = cps && !cps.hidden && cps.textContent.trim();
  empty.hidden = Boolean(hasHist || hasCp);
}
/**
 * Highlights the current workflow stage (`1 Source` .. `6 Undo`) in the top progress bar and mobile step strip.
 *
 * @returns {void}
 */
function updateStepRail(){
  const ready = typeof isSourceReady === 'function' && isSourceReady();
  const hasLists = Array.isArray(sourcePlaylists) && sourcePlaylists.length > 0;
  const view = document.querySelector('[data-view]:not([hidden])')?.dataset.view || 'library';
  let current = 1;
  if(view === 'home') current = 1;
  else if(view === 'history') current = 6;
  else if(view === 'migrate') current = selectedPlaylist ? 5 : 4;
  else if(view === 'sort') current = 3;
  else current = 2;
  document.querySelectorAll('[data-step]').forEach(el => {
    const n = Number(el.dataset.step);
    el.classList.toggle('is-current', n === current);
    el.classList.toggle('is-done', n < current);
  });
  const mobileSteps = document.querySelector('.mobile-steps');
  if (mobileSteps && getComputedStyle(mobileSteps).display !== 'none') {
    mobileSteps.querySelector('.is-current')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }
}
const viewTitles = {
  home: 'Start',
  library: 'Playlists',
  sort: 'Sort & Audit',
  migrate: 'Move',
  history: 'History'
};
// Maps legacy URL hash names (e.g. `#connections`, `#organizer`, `#transfer`) onto the 5 current view IDs.
const hashToView = {home:'home', library:'library', sources:'library', connections:'library', sort:'sort', organizer:'sort', migrate:'migrate', transfer:'migrate', history:'history'};
/**
 * Switches between the 5 workspace panels (`Start`, `Playlists`, `Sort & Audit`, `Move`, `History`), updates ARIA/hash state, and moves keyboard focus on keyboard navigation.
 *
 * @param {string} id - Route name or legacy alias in `hashToView`.
 * @param {object} [options={}] - Pass `{ focus: true }` when activated via keyboard (`event.detail === 0`).
 * @returns {void}
 */
function showAppView(id, options={}){
  const view = hashToView[id] || 'library';
  document.querySelectorAll('[data-view]').forEach(section => { section.hidden = section.dataset.view !== view; });
  document.querySelectorAll('.nav-item[data-nav]').forEach(btn => {
    const on = btn.dataset.nav === view;
    btn.classList.toggle('active', on);
    if(on) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  const title = viewTitles[view] || 'Library';
  const crumb = document.getElementById('crumb-view');
  if(crumb) crumb.textContent = title;
  document.title = title + ' — migrate';
  if(location.hash !== '#' + view) history.replaceState({}, '', location.pathname + location.search + '#' + view);
  const scroller = document.getElementById('main');
  if(scroller) scroller.scrollTop = 0;
  syncHistoryEmpty();
  syncRouteTiles();
  syncMoveStage();
  updateStepRail();
  if(options.focus){
    const heading = document.querySelector('[data-view="' + view + '"] h1');
    if(heading){ heading.setAttribute('tabindex', '-1'); heading.focus(); }
  }
}
/**
 * Attaches sidebar/button navigation, hash listeners, DOM MutationObservers for history empty-state toggles, and Start-screen tile pickers.
 *
 * @returns {void}
 */
function initWorkspace(){
  document.querySelectorAll('[data-nav]').forEach(btn => btn.addEventListener('click', event => {
    if(btn.tagName === 'A') event.preventDefault();
    showAppView(btn.dataset.nav, {focus: event.detail === 0});
  }));
  document.querySelectorAll('[data-go]').forEach(btn => btn.addEventListener('click', event => showAppView(btn.dataset.go, {focus: event.detail === 0})));
  window.addEventListener('hashchange', () => {
    const key = (location.hash || '').replace('#', '');
    if(hashToView[key]) showAppView(key);
  });
  const hist = document.getElementById('transfer-history');
  const cps = document.getElementById('saved-checkpoints');
  // Observe asynchronous content changes in history/checkpoints to automatically toggle `#history-empty`.
  if(hist) new MutationObserver(syncHistoryEmpty).observe(hist, {attributes:true, childList:true, subtree:true});
  if(cps) new MutationObserver(syncHistoryEmpty).observe(cps, {attributes:true, childList:true, subtree:true});
  document.querySelectorAll('[data-pick-source]').forEach(btn => btn.addEventListener('click', () => {
    const select = $('#source-service');
    select.value = btn.dataset.pickSource;
    select.dispatchEvent(new Event('change'));
    syncRouteTiles();
  }));
  document.querySelectorAll('[data-pick-destination]').forEach(btn => btn.addEventListener('click', () => {
    const select = $('#destination-service');
    select.value = btn.dataset.pickDestination;
    select.dispatchEvent(new Event('change'));
    syncRouteTiles();
  }));
  const initial = hashToView[(location.hash || '').replace('#', '')] || 'home';
  showAppView(initial);
  document.querySelectorAll('.provider-connect').forEach(link => link.classList.toggle('needs-consent', !$('#policy-consent').checked));
}
initWorkspace();
