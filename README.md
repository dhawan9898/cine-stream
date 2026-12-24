# CineStream 🎬🍿

**CineStream** is a streaming application built with **React 19**, **TypeScript**, **Vite**, and **Capacitor 8**, featuring a custom **Jetpack Media3 (ExoPlayer)** native Android player and an **hls.js** web player.

Inspired by the native architecture and fluid UI of [Anistream](../Anistream), CineStream brings the same level of visual aesthetics, WebView-optimized performance, and multi-extractor playback to **Hollywood Movies, International Cinema, and TV Series**.

---

## 🌟 Key Features

### 1. 📡 Multi-Extractor Streaming Engine & TMDB Catalog
- **Direct TMDB v3 Integration**: High-speed catalog fetching of trending titles, popular releases, critically acclaimed movies, and TV shows on the air, backed by in-flight request deduplication and exponential-backoff retries.
- **Concurrent Stream Discovery Engine**: only a direct stream (HLS / DASH / MP4) ever reaches the player. Providers come in two tiers, and the fallback between them is automatic:
  - **Tier 1, direct-API providers** (ported from [Kunai](https://github.com/KitsuneKode/kunai), MIT): **VidRock**, **Rivestream**, **VidLink**, **Movy**, since 4.2.0 **VidBolt** and **FileSuN**, and since 4.3.0 **NetMirror** (Netflix, Prime Video and Hotstar web releases, many with Telugu, Tamil, Malayalam, Kannada and Hindi audio), answer from JSON APIs in roughly 0.3 to 1.5 s, with no embed page and no WebView. They run together. Every candidate stream is probed (its playlist must really load) before it can win, so a dead CDN is skipped, and a provider that answers 429 or whose helper service is down steps aside for a while instead of slowing every title.
  - **Indian-language sources** (since 4.3.0): **Moviezwap** (Telugu and Tamil MP4s), **MoviesDrive** (OTT web releases with Hindi and multi-audio tracks, files via HubCloud), **Allmovieland** (one HLS stream per language) and **MovieBox** (each dub its own title). They search by title, so they take a few seconds; each language they find becomes an audio choice.
  - **Tier 2, catalog and embed providers**: **Movierulz** (Telugu, Hindi, Tamil, Malayalam, Kannada releases) **Flixeo** (`vixsrc.to`), and since 4.2.0 **FlixHQ** (the site [lobster](https://github.com/justchokingaround/lobster) uses; embeds only, no decrypt service, theatre-print titles skipped). They start only if tier 1 found nothing, or after 3.5 s of tier 1 still searching, and are sniffed in the native WebView.
  - **While playing**, a server that fails (HTTP error, a codec or container the device cannot handle, or no start within 20 s) is skipped automatically and the title is looked up again on the next one, up to 5 times, resuming where it stopped. Nothing is asked of the user. Picking a server by hand still works.
- **Fast start (target: under 5 s for a title nobody prepared)**: providers whose player page is known up front are sniffed from the first moment, two side by side, while their static attempt runs. The native sniffer injects its Play nudge into every frame at document start (players sit in nested cross-origin iframes and wait for a tap), answers ad loaders and trackers empty by URL shape (their domains rotate), and never accepts an ad's video as the stream. The provider that worked last time gets a 1.2 s head start instead of an exclusive turn. Opening a title page prepares the stream in the background ("Faster Start"); tapping Play joins that sniff instead of restarting it.

### 2. 🎨 Cinema-Grade Aesthetics & WebView Performance
- **Compositor-First Rendering**: Only `transform` and `opacity` are animated; scrolling surfaces use flat opaque cards while `backdrop-filter` is reserved for small fixed chrome (floating dock, popovers, modals).
- **Multiple Color Themes**:
  - **Dark** (Default Netflix/CineStream dark mode)
  - **OLED** (Pure black `#000000` for OLED displays)
  - **Slate** (Deep slate navy with cyan accents)
  - **Light** (Frosted glass light mode)
- **Android TV & D-Pad Navigation**: Spatial keyboard/D-Pad focus management scoped to the active screen or modal layer.

### 3. 📺 Full TV Series & Movie Playback
- **Dual Native & Web Players**:
  - **Android Native Player (`PlayerScreen.java`, shared with AniStream)**: Built on Jetpack Media3 (`1.11.2`) with live keyframe scrubbing, WebVTT sprite sheet thumbnail previews (`ThumbnailSprites.java`), adaptive rendition selection, subtitle auto-recovery, and WebView stream sniffing.
  - **Browser Web Player (`WebPlayer.tsx`)**: Built on `hls.js` with Screen Wake Lock, automatic MSE/audio-codec recovery, double-tap seek, right-half vertical volume swipe, playback speed control, screen lock, and Netflix-style post-play countdown.
- **Interactive Season & Episode Navigator**: Browse all seasons and episodes with thumbnails, runtimes, and plot synopses, or switch episodes directly inside the player.
- **Free films on YouTube**: Title pages offer the full film when a studio, archive or other official channel has it, played full screen in YouTube's own player with its ads. A list that comes with the app needs no key (`scripts/youtube-films.ts` builds it); with the viewer's own YouTube API key (Settings > Sources > YouTube Films) Goldmines, Shemaroo and others are searched too, and series get a YouTube button on each episode their rights holder has uploaded (`services/youtubeSeries.ts`).
- **Public domain films**: Classics that are free to show in India and the US play straight from the Internet Archive (`scripts/public-domain-films.ts` builds the list).
- **Stremio add-ons**: Settings > Sources plays films and series from an add-on the viewer adds by its address (direct https videos, no torrents). None come with the app.
- **Official YouTube Trailers**: Watch trailers in a popup modal (`TrailerModal.tsx`).

### 4. 📥 Offline Downloads & Offline Browsing (Android)
- **Downloads**: save a movie or an episode from its title page (button on each episode row, or under Play for movies). They appear in **Library > Downloads** with progress, size, retry and delete, and play offline in the native player with their subtitles. Download quality (1080p / 720p / 480p) is set in Settings. Only direct HLS / DASH / MP4 streams can be saved, not provider embed pages.
- **Pause and resume**: downloads pause when the connection drops and carry on from what is already saved when it returns; retrying a failed download reuses its saved link instead of starting over.
- **Offline browsing**: every TMDB response (lists, title details, season episode lists) is kept in IndexedDB for 30 days, so titles you have already viewed open without a connection.

### 5. 💾 Local Persistence & Hybrid Caching
- **Continue Watching & Exact Resume**: Persists last watched season, episode, percentage, and playback timestamp (`positionMs`) to resume where you left off.
- **My List (Bookmarks)**: Save titles to your personal watchlist.
- **Hybrid `localStorage` + `IndexedDB` Cache**: TTL-based caching (`persistentCache.ts`) with automatic `IndexedDB` fallback when `localStorage` is full or evicted.

---

## 🏗️ Project Architecture

Both apps (CineStream and [Anistream](../Anistream)) share one architecture. Everything that is
not a content provider lives in the vendored `streamkit/` package (UI shell, dock, hero carousel,
category picker, player panels, HTTP layer, tiered cache, theme store, history helpers, provider
health/hedging, base stylesheets). Only the `providers/` folder differs.

```
CineStream/
├── streamkit/                    # Shared package (sync: node scripts/sync-streamkit.mjs ../streamkit)
├── android-overrides/            # Native Android Jetpack Media3 overrides (copied in CI)
├── scripts/                      # patch-android.mjs (+test), sync-streamkit.mjs, CLI stream tests
└── src/
    ├── main.tsx, App.tsx         # Bootstrap; kept-alive tab shell, overlay stack & back bridge
    ├── index.css                 # App design tokens + app-specific rules (base rules: streamkit)
    ├── providers/                # <- the only provider-specific code (see docs/provider-architecture.md)
    │   ├── index.ts              # The only entry point for the rest of the app
    │   ├── service/              # resolveStream / prefetch, saved links, scheduler, revalidation, subtitles
    │   ├── engine/               # registry, lookup planner + race, sniff queue, stream election
    │   ├── sources/              # one file per site (Kunai-style JSON APIs, Indian catalogs, Jellyfin)
    │   └── core/                 # types, HTTP client + per-host limits, stream facts, language/print rules
    ├── services/                 # tmdb.ts (TMDB catalog client & data models), historyService, themeService, persistentCache config, nativePlayer, ...
    ├── components/               # Adapters over streamkit (HeroCarousel, GenrePicker) + app widgets
    ├── pages/                    # Home, Browse, Search, MediaDetail, Library, Settings
    └── plugins/                  # Capacitor bridge to the native player
```

---

## 🚀 Running Locally

```bash
# 1. Install dependencies
npm install

# 2. Configure your TMDB API key (required) in .env
cp .env.example .env   # then set VITE_TMDB_API_KEY

# 3. Start development server on http://localhost:3001
npm run dev
```

> **TMDB key:** the key is no longer hardcoded. Locally it comes from `.env`; in CI it comes from the
> `TMDB_API_KEY` repository secret (the workflow fails fast if it is missing). Note that any key bundled
> into a client app can be extracted from the APK, so use a key you can rotate, or put a proxy in front of TMDB.
> The CLI scripts in `scripts/` read `TMDB_API_KEY` / `VITE_TMDB_API_KEY` from the environment.

### Release signing

CI signs every release (`.github/scripts/sign-apk.sh`) from repository secrets only: `KEYSTORE_BASE64`,
`KEYSTORE_PASSWORD`, `KEY_ALIAS` (the current key), `OLD_KEYSTORE_BASE64`, `OLD_KEYSTORE_PASSWORD`,
`OLD_KEY_ALIAS` and `LINEAGE_BASE64` (the old key and the signed old-to-new chain); the build fails if one is
missing. The first key was committed early on and is public, so it was rotated: the old key stays in the chain
only so existing installs keep updating (Android 12 and older cannot see the new key); on Android 13+ the
chain forbids going back to it. See `SECURITY.md`. Keep your own copy of the keystore - a secret cannot be read back.

### Checking providers

The provider benchmark asks every provider for every title in `bench/titles/` (about 200 Indian regional and 200
world movies and series) and reports how often each one has the title, how fast, and what its streams carry. Run it
from the Actions tab (**Provider benchmark**), add the `run-benchmark` label to a pull request, or locally with
`TMDB_API_KEY=... npx tsx bench/run.ts --limit 20`. See [`bench/README.md`](bench/README.md).

### Quality checks

```bash
npm run lint        # oxlint
npm test            # unit tests (TMDB client, error helpers, Android patch script)
npm run typecheck   # tsc -b
```

CI runs lint and tests before building. The Android project is generated in CI and customised by
`scripts/patch-android.mjs`, which fails the build if any patch step no longer applies.

## 📱 Building Android APK

```powershell
# Run the automated build script on Windows
.\build-apk.ps1
```
Or build manually with Capacitor and Android Studio:
```bash
npm run build
npx cap add android
npx cap sync android
npx cap open android
```
