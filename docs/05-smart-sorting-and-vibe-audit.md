# Smart Music Sorting & Vibe-Clash Auditing

By the end of this guide, you will understand how `migrate` sorts messy playlists into cohesive listening experiences **even with zero AI API keys configured**, how it prevents mixed catch-all playlists (`Afrobeats + Bossa Nova + Reggae`, `Electro-Swing + Film Scores`, `Hardstyle inside Techno`), and how those safeguards apply equally when an external LLM is connected.

---

## 1. Why Mixed Catch-All Playlists Happen

Many music sorters optimize for "leave zero songs behind," which tempts them into grouping leftover songs into broad catch-all buckets such as *"afrobeats, brazil & global groove"* or *"electro_swing_scores"*:

- Mixing **Burna Boy / Rema (`Afrobeats`)** with **Tom Jobim / Caetano Veloso (`Bossa Nova` / `MPB`)**, **Brushy One String (`Reggae`)**, and **Sampaguita (`Rock`)** produces jarring vibe shifts even if all of them feel vaguely "global".
- Mixing **Caravan Palace (`Electro-Swing`)** with **Ramin Djawadi (`Instrumental Score`)** and **Apashe (`Trap`)** breaks listening flow.
- Treating artist nationality as vocal language drops English songs into `Germany`, `France`, `Spain`, or `Russia` playlists.

Our design in [smart-sorter.js](../smart-sorter.js) and [taxonomy.json](../taxonomy.json) enforces clean boundaries structurally instead of leaving them to guesswork.

---

## 2. Architecture: Universal Taxonomy + Hybrid AI Guardrails

```mermaid
flowchart LR
  Input["Any Playlist (YouTube / Spotify / CSV / QQ / NetEase)"] --> Audit["auditPlaylist() · Check vibe families, scripts, mixes, dups"]
  Input --> Mode{"LLM key in .env?"}
  Mode -->|"No (0 API cost)"| Rules["buildSmartPlaylistPlan() · Built-in Smart Engine"]
  Mode -->|"Yes"| LLM["ai-provider.js · Batched LLM + validateAndEnrichPlan()"]
  Rules --> Clean["Reviewed Cohesive Groups"]
  LLM --> Clean
  Clean -->|"POST /api/sort/apply"| Workspace["Save clean playlists to workspace -> Export CSV or Transfer to Spotify / Apple"]
```

---

## 3. Five Core Rules Inside `smart-sorter.js`

### A. Canonical Genre Anti-Decoration (`normalizeGenre`)

Strips decorative country, language, or mood prefixes from broad genres while preserving real musical subgenres:

- `Brazilian Phunk`, `Drift Phonk` -> `Phonk`
- `Hard Techno`, `Hardtechno`, `Hardtekk` -> `Techno`
- `Russian Pop`, `Sad Pop`, `Classic Pop` -> `Pop`
- `Big Room EDM` -> `Big Room` (reserving `EDM` for generic festival/club tracks)
- Keeps real subgenres distinct: `Afrobeats`, `Bossa Nova`, `MPB`, `Reggae`, `Electro-Swing`, `Instrumental Score`, `Hardstyle`, `Hardbass`, `Tropical House`, `Post-Punk`, `Hyperpop`.

### B. Incompatible Sonic Vibe Families (`genre_families`)

[taxonomy.json](../taxonomy.json) maps each canonical style into a coarse vibe family (`afro_groove`, `brazil_acoustic`, `reggae_dub`, `swing_retro`, `cinematic_classical`, `electronic_hard`, `electronic_festival`, `electronic_groove`, `metal`, `rock`, `post_punk_dark`, `comedy_novelty`, etc.).

When `auditPlaylist()` scans a non-regional vibe playlist containing multiple incompatible families:
1. It flags every clashing track in `vibeClashes` with its target suggestion (`move to Bossa Nova & MPB`).
2. It emits `recommendedSplits` so one click splits a multi-vibe dump into clean playlists instead of keeping clashes hidden.
3. Isolated singletons (for example, one solitary song with no matching peers) stay flagged in `reviewNotes` rather than forced into the wrong playlist.

### C. Script Detection, Vocal Language & Artist Country Rules (`detectScriptLanguage`)

`classifyTrack()` keeps **artist country** (`Country`) and **vocal language** (`Language`) strictly separate:
- **Never guesses `Country` from `Language`:** Unknown artist origins stay `Unknown` (and language/region strings such as `"Chinese"`, `"Latin America"`, `"Arab World"`, or `"International"` are rejected by `isBroadCountry()`).
- **Script priority:** Checks Korean (`Hangul`) and Japanese (`Hiragana`/`Katakana`, even with Kanji) **before** Chinese (`Han`), and checks Kazakh (`әөүұқғһң`) before Ukrainian (`єіїґ`) before Russian Cyrillic.
- **No false `Pop` / `English` dump:** Untagged tracks whose genre or vocal language cannot be determined stay `Unknown` instead of polluting `Pop & Ballads` or claiming `English`.
- **Country playlists vs. Language playlists:** A country playlist (`Germany`, `France`, etc.) checks artist `country` (`countryMismatches`), so a German artist singing in English (`Modern Talking`) stays valid in `Germany`. A vocal-language playlist (`German Mix`, `Spanish Songs`, `Hebrew`, etc.) checks sung `language` (`languageMismatches`, allowing `Instrumental`).

### D. Non-Song & Mix Quarantine (`detectNonSong`)

Automatically isolates YouTube items that are not single studio tracks:
- Videos longer than 20 minutes (`1200s`), or >12 minutes (`720s`) ending in a bare festival year (`2022`, `2016`), plus mix keywords (`Boiler Room`, `1 Hour`, `DJ Set`, `Live @`, `Liveset`, `Tutorial`, `Behind The Scenes`).

### E. Web App Workflow (`/api/sort/audit` & `/api/sort/apply`)

1. Load any playlist from YouTube, Spotify, QQ Music, NetEase, or CSV/JSON files (note: `parseImportedFiles` also preserves existing `Country`, `Genre`, `Emotion`, `Language` tags and excludes `duplicate:` rows cleanly).
2. Click **◈ Audit vibes & clashes** (`POST /api/sort/audit`) to inspect health score, vibe clashes, language mismatches, non-songs, and duplicates — then either **Keep only clean tracks** or **Save split playlists to workspace**.
3. Click **✧ Smart-sort / split playlist** (`POST /api/ai/suggest`) to generate cohesive playlists out of the box (Built-in Smart Engine) or with an optional LLM validated by `validateAndEnrichPlan()`.
4. Click **Save sorted playlists to workspace** (`POST /api/sort/apply`), then immediately **Transfer all playlists** (with Smart Sync + ISRC matching + Rollback) or **↓ Backup CSV**.

---

## Check Your Understanding

1. Why does `detectScriptLanguage()` check `әөүұқғһң` (Kazakh-specific letters) *before* checking Ukrainian `і`?
2. What does `validateAndEnrichPlan()` do if an external AI model still mixes `Afrobeats` and `Bossa Nova` inside one suggested playlist?
3. Why does leaving an isolated singleton unassigned protect playlist quality better than creating a `misc / global groove` catch-all playlist?
