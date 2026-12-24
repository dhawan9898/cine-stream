# Provider architecture

How CineStream turns "play this title" into a stream. This describes the code as it is; the history of
how it got here is in `git log -- src/providers`.

## Layers

```
src/providers/
  index.ts      the only entry point for the rest of the app
  service/      what the app asks for: resolve, prefetch, forget; saved links; background work
  engine/       one lookup: plan who runs when, run the race, sniff embeds, elect the stream
  sources/      one file per site: how to get a stream for a title there
  core/         shared by all: types, manifests, HTTP + per-host limits, stream facts, language/print rules
```

Dependencies point down only: `service → engine → sources → core`. Nothing outside `src/providers`
imports a file inside it except `index.ts`; nothing in `core` knows a provider by name. The TMDB
catalog is not a stream provider and lives in `src/services/tmdb.ts` (it used to sit here as `cineHypeCore.ts`).

| Layer | File | Job |
|---|---|---|
| service | `resolver.ts` | Public API. Serves saved links (checked when old), coalesces concurrent asks, runs a lookup otherwise, saves what it found |
| | `lookupCache.ts` | One running lookup per key, shared by every caller; cancelled when the last caller with a signal leaves |
| | `streamStore.ts` | One record per title/episode: the played stream + every other link found, each with its own check state (IndexedDB) |
| | `scheduler.ts`, `priorityQueue.ts` | Background lookups in priority order; they yield while the user waits on one |
| | `speculation.ts` | Whether a background lookup may use the WebView sniffer (data saver, battery, visibility) |
| | `revalidator.ts` | While the app is idle, re-checks saved links; a dead one is queued for a fresh lookup |
| | `serverOptions.ts` | **Pure.** The player's Servers tile: one row per provider with a playable stream (audio tracks, qualities, health index from how fast its stream was found and the provider's learned success rate) |
| | `healthCheck.ts` | Settings > Sources > Provider Health Check: asks every provider for one title on the phone (nothing raced, nothing recorded into learned health) and reports per stream its qualities, audio languages, subtitles, server response time and download speed against the video's bitrate |
| | `serverPicks.ts` | The server the viewer picked by hand for a show: asked first for its next episodes, dropped when that server's stream fails |
| | `subtitles.ts`, `timings.ts` | External subtitles (OpenSubtitles), per-phase timings for Settings |
| engine | `registry.ts` | The provider list (`sources/catalog.ts` + remote config), learned health, last-good provider; plans, runs, checks and elects |
| | `planner.ts` | **Pure.** Who starts at once, who after a head start, who is waited for, which pages are blocked |
| | `race.ts` | Runs a plan; ends on a good-enough stream, on everyone done, or on the deadline; cancels the rest |
| | `sniffQueue.ts` | Hedged WebView queue: favourite first, then expected time; 2 at once, a 3rd after the hedge delay |
| | `election.ts` | **Pure.** Which stream plays first (theatre prints are dropped before it, see printClassifier.ts): print > the title's language > playback record > resolution > fixed provider order |
| | `webSniffer.ts` | Bridge to the native pooled WebView sniffer |
| sources | `vidlink.ts`, `vidrock.ts`, `rivestream.ts`, `movy.ts`, `vidbolt.ts`, `filesun.ts` | Direct JSON APIs (TMDB id, ~1 s; FileSuN by title and year) |
| | `movierulz.ts` | Indian-language catalog (title search; per-language releases; Movierulz theatre-print releases skipped) |
| | `netmirror.ts`, `netmirrorSession.ts` | Netflix / Prime Video / Hotstar mirror (title search; one stream per catalog, Hotstar first for Indian titles; per-language titles become audio choices). Plays only for a session that passed the site's "are you human" page: the viewer passes it in Settings > Sources > NetMirror (native `SiteSessionPlugin` shows the page and hands back the `t_hash_t` cookie, kept 12 h). Without one, the TV-app API is asked; its verification wall and teaser stand-in count as no stream, and a teaser on the mobile site forgets the session |
| | `moviezwap.ts` | Telugu / Tamil films as MP4 (title search by one word; one release per language, the others as audio choices; theatre prints skipped) |
| | `moviesdrive.ts`, `hubcloud.ts` | OTT web releases (Hindi and multi-audio) as files on HubCloud: matched by the IMDb id in the site's search answer; HubCloud page, then its PixelServer (pixeldrain) file |
| | `allmovieland.ts` | Per-language HLS streams from its player (matched by the page's IMDb id; the player answers only in some regions), plus its second player as an embed for the sniffer |
| | `moviebox.ts` | aoneroom's web API: each dub is its own title, served as MP4 (empty catalog in some regions) |
| | `flixeo.ts`, `flixhq.ts` | Player-page scraping; FlixHQ's embeds are always sniffed (no decrypt service) |
| | `publicDomain.ts` | Public domain films on the Internet Archive, from a list checked in advance (`publicDomainFilms.json`, rebuilt by hand with `scripts/public-domain-films.ts`, which holds the rules for what may be on it) |
| | `catalog.ts` | **The one list of built-in sources**, read by the registry and the benchmark |
| | `stremioAddon.ts` | A Stremio add-on the viewer added in Settings > Sources (`service/userAddons.ts` keeps them on the device, `service/addonManifest.ts` checks the address). None come with the app, and the remote config cannot add one |
| | `jellyfin.ts`, `apiProvider.ts` | The viewer's own server; JSON APIs described by remote config |
| | `base.ts` | What every source extends: HTTP helpers (`httpGetJson` names the host when a site answers with a block page instead of JSON), the playability probe, the page walker, `embed()` |
| | `common.ts` | Shared helpers: `titlePath` (movie/tv paths), `byQualityDesc`, `isPreviewClip`, `formatOf`, `toSubtitles`, `distinctRenditions`, lane walks (`hedgedWalk`, `firstSuccess`), `setBounded` for session caches, `unlessAborted` for work shared by several lookups |
| | `idMapper.ts` | TMDB→site id mapping for search-based sources |
| core | `http.ts` | The only network path: one transport per platform, per-host budget, timeouts, cancellation, short GET memo |
| | `hostLimiter.ts` | Token bucket per host; a 429 closes the host for its Retry-After (every provider at once) |
| | `providerStats.ts` | Learned speed / success rate per provider, and the circuit breaker |
| | `streamCheck.ts` | Reads a playlist: length (wrong-film check), real resolution class, declared audio languages |
| | `manifest.ts`, `types.ts` | What a provider declares about itself (cost, id kind, strengths, trust) |
| | `language.ts`, `printClassifier.ts` | Language names and release-title languages; theatrical vs original print |
| | `playbackRecord.ts` | What the player saw of each provider's streams (played a few minutes / given up on). A provider whose streams fail more often than they play (4+ outcomes) is demoted in the election |
| | `providerConfig.ts`, `ttlStore.ts` | Remote kill switch / hosts / API providers; small persistent caches |

## A lookup, start to finish

1. **`resolveStream(params)`**. If the title's record has a live link for this request (the played one,
   or the picked server's), it is returned at once. If the link is older than its lifetime (short-lived
   tokens: 2 min; others: 15 min) it is checked first, capped at 0.6 s. A dead one falls over to the next
   saved link (checked side by side, 1.5 s cap) without asking any provider.
2. Otherwise one lookup runs per (title, picked server); anyone else asking for it joins that lookup.
3. **Plan** (`planner.ts`). Providers are ranked by expected time (learned, or the manifest's prior), with a
   head start for those that suit the title. Then the first rule that applies:
   - a picked server → everyone at once, that one first;
   - cheap ones (APIs) → they run alone for 1.5× the second-fastest's usual time (0.8–3.5 s);
   - otherwise everyone at once.

   Providers strong for the title's language always start at once.
   Excluded providers and open breakers sit out, unless nobody would be left.
4. **Race** (`race.ts`). A direct stream is checked (`streamCheck.ts`: right length for the film, real
   height, declared languages) and collected. An embed page goes to the sniff queue. The race ends 250 ms
   after a stream nothing can beat (original print, 1080p+, with the title's language or not known to lack it),
   2 s after any other stream, when everyone is done, or at 14 s.
5. **Elect** (`election.ts`). Theatrical prints are dropped when an original exists. The stream that starts
   is the best by print, then the title's language, then resolution, then a fixed provider order (the four
   unverified providers last). It only decides what starts: every server that has the title is listed in the
   player's Servers tile with its own audio tracks and qualities, and the viewer switches there. Language
   labels come only from the playlist or a site's per-language release, never from a guess.
   Once playback has started, `discoverMoreServers` asks the providers that have not shown a stream yet and
   adds what they find to the title's saved links (the tile updates live).
6. **Save**. One record per title: the played stream, every other direct link (the player's alternates;
   a server switch or failover starts here), the embed pages found, and the external subtitles.

## Decisions worth knowing

- **One HTTP client, with a short memo.** A provider probes a stream's playlist and the registry then reads
  the same playlist for its facts. The 20 s memo makes that one fetch. Concurrent reads share one request,
  and a caller that gives up does not cancel it for the others.
- **Checks read a limited amount.** A link check asks for the first bytes only, but a server may ignore
  Range and send the whole film. On Android such reads go through `LimitedHttp`, which hangs up at the limit
  (`readLimit` in `http.ts`), because CapacitorHttp holds whole answers in memory.
- **One failure guard per kind of failure.** Host-level rate limits live in `hostLimiter`, and a 429 closes
  the host for every provider. Provider-level unreliability lives in the circuit breaker. There are no
  per-provider cooldowns.
- **The election uses no learned speed.** Speed decides who runs first, never what plays, so the same
  streams always elect the same winner. The one learned input is the playback record, which changes
  only after a whole play or failure in the player: a provider whose streams pass every lookup check
  but keep failing once playing ranks after the others of the same print and language. A stream from
  a demoted provider also does not end the race early.
- **A hand-picked server sticks to the show.** Picking a server in the player's Servers tile (native or
  web) is remembered per show for 60 days and asked first next time; the player forgets it when that
  server's stream fails.
- **The record key identifies content only** (type, id, season, episode, language mode, language). It does
  not include the title's text or the picked server, so the same title asked from two screens is one
  record.
- **A provider past its time is cancelled.** Each provider in a race gets its own signal, aborted when
  the race ends or when the provider runs over its timeout (6 s, 9 s for multi-hop). Before, a late
  provider was only no longer waited for and kept walking lanes and pages, spending host budget.
- **One browser identity.** `BROWSER_UA` in `core/http.ts` is the only User-Agent; sources import it
  instead of keeping their own.
- **Session caches are bounded.** Per-title caches kept in memory (VidLink's encrypted ids, Movy's
  seeds, Movierulz's listing and release pages) drop their oldest entries past a fixed size.
- **What is reported.** A provider that throws is sent to the error report unless the failure is
  expected (`race.ts#isExpectedProviderError`): a cancellation, a rate limit, or the site's firewall
  refusing this network.
- **Cancellations are not failures.** A lookup or sniff cut short because the user left, or because the race
  already ended, is never recorded against a provider, its breaker or the negative cache.

## Adding a source

Write `sources/<site>.ts`: a class with `id`, `name`, `mainUrl`, a `manifest` (`idKind`, `costHint`,
`priorMs`, `trust`, and optionally `strongFor`, `languagesOnly`, `linkTtlMs`, `deepProbe`, `partialCatalog`) and
`extract(params: ExtractParams)` (or `extractAll()` for several servers). Extend `BaseExtractor` for `httpGet` / `httpGetJson` /
`probe` / `resolveFromPage` / `embed()`, then add it to `sources/catalog.ts`, and run the benchmark (`bench/`) on it. The planner, race, election, saving and
failover need no changes. Use `languages` only for what the site states per release, and `releaseName`
for the site's own release title (it is how a theatrical print is told).

## Not a provider: films on YouTube

Official channels' full films are offered on the title page beside Play, not in the race: YouTube's terms
allow its films only in its own player, so there is no stream to hand to ours (no downloads, server switching
or audio menu either). `services/youtubeFilms.ts` looks a film up with the viewer's own API key (one of the key's 100 daily searches),
`services/youtubeKey.ts` holds the key, `services/youtubeMatch.ts` decides which film an upload is, `streamkit/src/ui/YouTubePlayer.tsx` plays it.

## Testing

- Unit tests sit next to the code (`*.test.ts`). The planner, election, sniff queue, HTTP client and store
  are tested on their own; the race through `engine/registry.test.ts`; the resolver end to end through
  `service/resolver.test.ts` and `sources/fourProviders.test.ts`, with stubbed providers.
- Live: `scripts/health-check.ts` (daily, a few titles per provider; every public source in
  `catalog.ts`, unverified ones reported without failing the run) and the provider benchmark in `bench/`
  (every provider against 400+ titles in `bench/titles/`, Indian regional and world; see `bench/README.md`).
- On the phone: Settings > Sources > Provider Health Check (`service/healthCheck.ts`) runs every provider
  for a title the viewer picks, on the phone's own network, with the WebView sniffer for player pages.

## Open questions

- **Device codec support** (HEVC/AV1) could feed the election; today a stream the device cannot decode
  fails over in the player.

## Why a provider found nothing (4.2.0)

Providers swallow their own failures (a 429, a payload that will not decrypt, a dead CDN) and answer
null. `core/trace.ts` lets them name the reason; nobody listens in the app, the benchmark puts it in its
failure list. A host resting after a 429 says how long, and the benchmark waits that out (up to 90 s)
instead of counting every title in the meantime as missing. `maxConcurrent` in a manifest paces the
benchmark for APIs that throttle bursts.

## FlixHQ restored (4.2.0)

Back as `flixhq2` (the old `flixhq` id stays switched off in provider-config.json for pre-4.0 apps).
Embeds only, sniffed in the WebView: no decrypt service sees the viewer's links or IP. Search cards
badged as theatre prints (CAM, TS, ...) are never matched.

## Removed sources (December 2026)

HDHub4U, Isaimini, DesiCinemas and FlixHQ (with its decrypt-API resolver) were removed: they served
theatre prints (CAM/TS/PreDVD) too often. provider-config.json switches them off for installed older
versions. Theatre prints from the remaining sources are never played, even when nothing else is found.

MoanaTV (added in 4.2.0) was removed because it answers outside apps with a working stream of its own
"watch this on moanatv" page, which no link check can tell from the film. It is also switched off in
provider-config.json. Saved links, embeds and hand-picked servers of a provider that is removed or
switched off are dropped when the app opens and whenever a new config arrives.
