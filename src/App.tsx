// App.tsx - CineStream shell: four tabs that stay mounted (state and scroll
// position are kept), title/browse pages that slide over them, a floating
// glass dock, and the player.
import React, { useState, useEffect, useLayoutEffect, useCallback, useRef, useSyncExternalStore, lazy, Suspense } from 'react';
import { Home, Search, Library, Settings } from 'lucide-react';
import { HomeScreen } from './pages/HomeScreen.tsx';
import { holdUpdateInstall } from 'streamkit/core/appUpdate.ts';
import { checkForUpdate, fetchReleaseNotes, installUpdate, type UpdateInfo } from './services/updateService.ts';
import { ErrorBoundary, ScreenBoundary } from 'streamkit/ui/ErrorBoundary.tsx';
import { Dock, type DockTab } from 'streamkit/ui/Dock.tsx';
import type { MediaItem, EpisodeItem } from './services/tmdb.ts';
import { personSource, type BrowseSource } from './services/browseSources.ts';
import { getMediaWatchHistory, getWatchHistory, isEpisodeFinished, setPlaybackActive } from './services/historyService.ts';
import { nextEpisodeAfter, tmdbEpisodes } from './services/nextEpisode.ts';
import { getSavedTheme, applyTheme, holdDarkBars } from './services/themeService.ts';
import { handleLayerBack } from 'streamkit/core/backStack.ts';
import { useTvNavigation } from './services/tvNavigationService.ts';
import { PosterFlight } from 'streamkit/ui/PosterFlight.tsx';
import { forgetSharedOrigins, returnSharedTransition, startSharedTransition } from 'streamkit/core/sharedTransition.ts';
import { rememberFocus, restoreFocus } from 'streamkit/core/pageFocus.ts';
import { closePreview, getPreview, subscribePreview } from './services/previewService.ts';
import type { DownloadRecord } from './services/downloadService.ts';
import { setStreamPlaying } from './providers/index.ts';
import { GenreOnboarding } from 'streamkit/ui/GenreOnboarding.tsx';
import { markOnboardingDone, onboardingDone, setPickedGenres } from 'streamkit/core/onboarding.ts';
import { PICKED_GENRES_KEY } from './services/suggestionPrefs.ts';
import { GENRES } from './services/categories.ts';
import { OfflineBanner } from 'streamkit/ui/OfflineBanner.tsx';
import { UndoToast } from 'streamkit/ui/UndoToast.tsx';
import { commitRemoval } from 'streamkit/core/undo.ts';
import { StorageAlert } from 'streamkit/ui/StorageAlert.tsx';
import { Widget } from './plugins/widgetPlugin.ts';
import { Capacitor } from '@capacitor/core';

// Everything except Home is loaded on demand so the first paint ships less JS;
// the player chunk also carries hls.js.
// Genres offered on first launch.
const ONBOARDING_GENRES = GENRES.filter(g => !['kids', 'reality', 'documentary', 'western', 'war', 'music', 'history'].includes(g.key)).map(g => ({ id: g.key, label: g.name }));

const SearchScreen = lazy(() => import('./pages/SearchScreen.tsx').then(m => ({ default: m.SearchScreen })));
const LibraryScreen = lazy(() => import('./pages/LibraryScreen.tsx').then(m => ({ default: m.LibraryScreen })));
const SettingsScreen = lazy(() => import('./pages/SettingsScreen.tsx').then(m => ({ default: m.SettingsScreen })));
const MediaDetailScreen = lazy(() => import('./pages/MediaDetailScreen.tsx').then(m => ({ default: m.MediaDetailScreen })));
const BrowseScreen = lazy(() => import('./pages/BrowseScreen.tsx').then(m => ({ default: m.BrowseScreen })));
const QuickPreview = lazy(() => import('./components/QuickPreview.tsx').then(m => ({ default: m.QuickPreview })));
const UpdateBanner = lazy(() => import('streamkit/ui/UpdateBanner.tsx').then(m => ({ default: m.UpdateBanner })));
const WhatsNewDialog = lazy(() => import('./components/WhatsNewDialog.tsx').then(m => ({ default: m.WhatsNewDialog })));
const VideoPlayer = lazy(() => import('./components/VideoPlayer.tsx').then(m => ({ default: m.VideoPlayer })));

type Tab = 'home' | 'search' | 'library' | 'settings';

const TABS: DockTab<Tab>[] = [
  { id: 'home', label: 'Home', icon: Home },
  { id: 'search', label: 'Search', icon: Search },
  { id: 'library', label: 'Library', icon: Library },
  { id: 'settings', label: 'Settings', icon: Settings }
];

type NewLayer =
  | { kind: 'detail'; media: MediaItem }
  | { kind: 'browse'; source: BrowseSource };
// `shared`: opened by flying a poster to it (the page then only fades in; see stage.css).
// `flownBack`: closing while its poster flies home to the card (the page then only fades out).
type Layer = NewLayer & { id: string; shared?: boolean; flownBack?: boolean };

interface ActivePlayerState {
  media: MediaItem;
  season?: number;
  episode?: number;
  episodeList?: EpisodeItem[];
}

// Matches --dur-leave in stage.css.
const LEAVE_MS = 240;
// Matches --dur-enter in stage.css, plus a moment.
const ENTER_FOCUS_MS = 500;
// How long playing a finished episode waits to learn which one follows it.
const NEXT_EPISODE_WAIT_MS = 2500;
let layerSeq = 0;

export const App: React.FC = () => {
  const [tab, setTab] = useState<Tab>('home');
  const [tabDir, setTabDir] = useState(0);
  const [mounted, setMounted] = useState<Record<Tab, boolean>>({ home: true, search: false, library: false, settings: false });
  const [layers, setLayers] = useState<Layer[]>([]);
  const [closing, setClosing] = useState<Layer[]>([]);
  const [activePlayer, setActivePlayer] = useState<ActivePlayerState | null>(null);
  const preview = useSyncExternalStore(subscribePreview, getPreview, getPreview);
  // While the player is open, progress saves don't re-render the screens beneath it.
  const playerOpen = activePlayer !== null;
  useEffect(() => { setPlaybackActive(playerOpen); setStreamPlaying(playerOpen); }, [playerOpen]);
  // A downloaded app update waits for the video to close.
  useEffect(() => (playerOpen ? holdUpdateInstall() : undefined), [playerOpen]);
  // The player is black: light status bar icons over it, whatever the theme.
  useEffect(() => (playerOpen ? holdDarkBars() : undefined), [playerOpen]);
  // Closing the player puts focus back on what started it (the screens under it are inert meanwhile).
  const wasPlayingRef = useRef(false);
  useEffect(() => {
    if (wasPlayingRef.current && !playerOpen) restoreFocus('player');
    wasPlayingRef.current = playerOpen;
  }, [playerOpen]);

  // Launch update check & What's new modal
  const [availableUpdate, setAvailableUpdate] = useState<UpdateInfo | null>(null);
  const [showUpdateBanner, setShowUpdateBanner] = useState(true);
  // Counts requests to open Library on its Downloads section.
  const [showDownloads, setShowDownloads] = useState(0);
  // A Continue watching widget row: open that title's page.
  const openDetailsRef = useRef<(m: MediaItem) => void>(() => undefined);
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const open = (t: { id?: number; type?: 'movie' | 'tv'; title?: string; poster?: string }) => {
      if (!t.id || (t.type !== 'movie' && t.type !== 'tv')) return;
      openDetailsRef.current({ id: t.id, mediaType: t.type, title: t.title || '', poster: t.poster || '', backdrop: '', overview: '', releaseDate: '', voteAverage: 0 } as MediaItem);
    };
    Widget.takeLaunchTitle().then(open).catch(() => undefined);
    const handle = Widget.addListener('launchTitle', open);
    return () => { void handle.then(h => h.remove()).catch(() => undefined); };
  }, []);

  // First launch with no history: ask which genres the viewer likes (skippable, asked once).
  const [askGenres, setAskGenres] = useState(() => {
    if (onboardingDone(PICKED_GENRES_KEY)) return false;
    if (getWatchHistory().length > 0) { markOnboardingDone(PICKED_GENRES_KEY); return false; }
    return true;
  });
  const currentVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '2.0.1';
  // Shown once after an update: the last version this device saw differs from this one.
  const [showWhatsNew, setShowWhatsNew] = useState(() => {
    const lastVersion = localStorage.getItem('cinestream_last_seen_version');
    return lastVersion !== null && lastVersion !== currentVersion;
  });
  const [whatsNewNotes, setWhatsNewNotes] = useState<string | null>(null);

  useEffect(() => {
    // Quiet launch update check
    checkForUpdate('dhawan9898/cine-stream').then(info => {
      if (info) setAvailableUpdate(info);
    }).catch(() => {});

    // First launch: remember this version. After an update: fetch the notes for the dialog.
    const lastVersion = localStorage.getItem('cinestream_last_seen_version');
    if (!lastVersion) {
      localStorage.setItem('cinestream_last_seen_version', currentVersion);
    } else if (lastVersion !== currentVersion) {
      fetchReleaseNotes(currentVersion).then(setWhatsNewNotes);
    }
  }, [currentVersion]);

  const dismissWhatsNew = () => {
    localStorage.setItem('cinestream_last_seen_version', currentVersion);
    setShowWhatsNew(false);
  };

  // Load saved downloads so a downloaded episode is found the moment it is played.
  // Loaded as its own chunk, so the first screen does not wait for it. Also carries on a queue left from last time.
  useEffect(() => { void import('./services/downloadService.ts').then(m => m.initDownloads()).catch(() => undefined); }, []);

  // Enable Android TV & Keyboard Remote D-Pad spatial navigation
  useTvNavigation(true);

  useEffect(() => {
    applyTheme(getSavedTheme());
  }, []);

  // History is the single source of truth for back: every in-app "back" calls
  // history.back() and popstate decides what stays on screen.
  // Mirrors of state for event handlers (popstate, Android back), updated after each render and
  // before the browser can deliver any event.
  const layersRef = useRef<Layer[]>([]);
  const tabRef = useRef(tab);
  useLayoutEffect(() => {
    layersRef.current = layers;
    tabRef.current = tab;
  });

  const dropLayers = useCallback((keep: number) => {
    const removed = layersRef.current.slice(keep);
    if (removed.length === 0) return;
    // One page closing: its poster flies back to where it was tapped.
    const top = removed[0];
    if (removed.length === 1 && top.shared && returnSharedTransition(top.id)) removed[0] = { ...top, flownBack: true };
    if (keep === 0 && removed.length > 1) forgetSharedOrigins();
    restoreFocus(top.id);
    setLayers(layersRef.current.slice(0, keep));
    setClosing(prev => [...prev, ...removed]);
    window.setTimeout(() => {
      setClosing(prev => prev.filter(l => !removed.includes(l)));
    }, LEAVE_MS);
  }, []);

  useEffect(() => {
    const onPopState = () => {
      const state = window.history.state as { screen?: string; depth?: number } | null;
      if (state?.screen === 'player') return;
      setActivePlayer(null);
      if (state?.screen === 'layer') {
        const depth = state.depth ?? 0;
        if (depth > layersRef.current.length) {
          window.history.back(); // stale entry left over from a tab switch
          return;
        }
        dropLayers(depth);
        return;
      }
      // Back from the first page on top of a tab returns to that tab (Search keeps its results).
      // Going from a tab to Home is Android back's job (backStepRef), which needs no history entry.
      dropLayers(0);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [dropLayers]);

  // Bumped by everything the viewer opens: a Play still working out its episode then gives way.
  const resumeRef = useRef(0);

  const pushLayer = useCallback((layer: NewLayer, rect?: DOMRect) => {
    resumeRef.current++;
    const next: Layer = { ...layer, id: `layer-${++layerSeq}`, shared: !!rect };
    if (rect && layer.kind === 'detail') startSharedTransition(rect, { poster: layer.media.poster, banner: layer.media.backdrop }, next.id);
    rememberFocus(next.id);
    // `inert` only takes focus away at the next frame: a second Enter in between would open the page twice.
    (document.activeElement as HTMLElement | null)?.blur();
    const stack = [...layersRef.current, next];
    setLayers(stack);
    window.history.pushState({ screen: 'layer', depth: stack.length }, '');
  }, []);

  const openDetails = useCallback((media: MediaItem, rect?: DOMRect) => {
    pushLayer({ kind: 'detail', media }, rect);
  }, [pushLayer]);
  useEffect(() => { openDetailsRef.current = openDetails; });

  const openSource = useCallback((source: BrowseSource) => {
    const currentStack = layersRef.current;
    const top = currentStack[currentStack.length - 1];
    // If already viewing a BrowseScreen layer, replace it in place rather than stacking duplicate browse layers.
    if (top && top.kind === 'browse') {
      const next: Layer = { kind: 'browse', source, id: `layer-${++layerSeq}` };
      const updated = [...currentStack.slice(0, -1), next];
      setLayers(updated);
      window.history.replaceState({ screen: 'layer', depth: updated.length }, '');
      return;
    }
    pushLayer({ kind: 'browse', source });
  }, [pushLayer]);

  // A person's titles. From a title page it stacks on top, so Back returns to the title.
  const openPerson = useCallback((person: { id: number; name: string }) => openSource(personSource(person)), [openSource]);

  const closeTopLayer = useCallback(() => {
    if (window.history.state?.screen === 'layer') window.history.back();
    else dropLayers(layersRef.current.length - 1);
  }, [dropLayers]);

  const switchTab = useCallback((next: Tab) => {
    resumeRef.current++;
    const open = layersRef.current.length;
    dropLayers(0);
    // The pages that just closed leave no history behind: a leftover entry swallowed the next Back.
    if (open > 0 && window.history.state?.screen === 'layer') window.history.go(-window.history.state.depth);
    // The new screen comes in from the side its tab is on.
    setTabDir(Math.sign(TABS.findIndex(t => t.id === next) - TABS.findIndex(t => t.id === tabRef.current)));
    setMounted(prev => (prev[next] ? prev : { ...prev, [next]: true }));
    setTab(next);
  }, [dropLayers]);

  const handlePlayMedia = useCallback((
    media: MediaItem,
    season?: number,
    episode?: number,
    episodeList: EpisodeItem[] = []
  ) => {
    resumeRef.current++;
    commitRemoval();
    let resolvedSeason = season ?? 1;
    let resolvedEpisode = episode ?? 1;
    if (media.mediaType === 'tv' && season === undefined && episode === undefined) {
      const saved = getMediaWatchHistory(media.id, 'tv');
      if (saved?.season && saved?.episode) {
        resolvedSeason = saved.season;
        resolvedEpisode = saved.episode;
      }
    }
    rememberFocus('player');
    setActivePlayer({ media, season: resolvedSeason, episode: resolvedEpisode, episodeList });
    window.history.pushState({ screen: 'player', id: media.id }, '');
  }, []);

  // Play from a list (Library, a preview, the big card on Home): carry on where the viewer was. After a
  // finished episode that is the next one; the same one plays again only when nothing follows it.
  const handleResumeMedia = useCallback(async (media: MediaItem, season?: number, episode?: number) => {
    const request = ++resumeRef.current;
    const saved = media.mediaType === 'tv' ? getMediaWatchHistory(media.id, 'tv') : undefined;
    const s = season ?? saved?.season ?? 1;
    const e = episode ?? saved?.episode ?? 1;
    if (saved && (saved.season ?? 1) === s && (saved.episode ?? 1) === e && isEpisodeFinished(saved)) {
      const next = await Promise.race([
        nextEpisodeAfter(tmdbEpisodes(media.id), s, e).catch(() => null),
        new Promise<null>(resolve => { window.setTimeout(() => resolve(null), NEXT_EPISODE_WAIT_MS); })
      ]);
      if (request !== resumeRef.current) return; // something else was opened meanwhile
      if (next) { handlePlayMedia(media, next.season, next.episode, next.episodes); return; }
    }
    handlePlayMedia(media, season, episode);
  }, [handlePlayMedia]);

  // Library > Downloads: play the saved copy (VideoPlayer finds it by title/season/episode).
  const handlePlayDownload = useCallback((rec: DownloadRecord) => {
    const media: MediaItem = {
      id: rec.media.id, title: rec.media.title, mediaType: rec.media.mediaType, poster: rec.media.poster, backdrop: rec.media.backdrop,
      overview: rec.media.overview, releaseDate: rec.media.releaseDate, voteAverage: rec.media.voteAverage, language: rec.media.language
    };
    handlePlayMedia(media, rec.season, rec.episode, []);
  }, [handlePlayMedia]);

  const handleClosePlayer = useCallback(() => {
    if (window.history.state?.screen === 'player') window.history.back();
    else setActivePlayer(null);
  }, []);

  // Library on its Downloads list: what still plays without a connection. From the player it opens once
  // the player has closed, so the history entries come off in order.
  const openDownloads = useCallback(() => { switchTab('library'); setShowDownloads(n => n + 1); }, [switchTab]);
  const toDownloadsRef = useRef(false);
  useEffect(() => {
    if (activePlayer || !toDownloadsRef.current) return;
    toDownloadsRef.current = false;
    openDownloads();
  }, [activePlayer, openDownloads]);

  const handleSelectEpisodeInPlayer = useCallback((ep: EpisodeItem) => {
    setActivePlayer(prev => prev ? { ...prev, episode: ep.episodeNumber, season: ep.seasonNumber ?? prev.season } : null);
  }, []);

  // Android back. The native shell asks us what "back" means by calling
  // window.__cinestreamBack(): it closes the top-most thing (a panel, the
  // player, a title/browse page, or a tab -> Home) and returns true. Only on
  // Home (nothing left to close) does the app go to the background.
  const backStepRef = useRef<() => boolean>(() => false);
  useLayoutEffect(() => {
    backStepRef.current = () => {
      if (handleLayerBack()) return true;
      if (activePlayer) { handleClosePlayer(); return true; }
      if (layersRef.current.length > 0) { closeTopLayer(); return true; }
      if (tab !== 'home') { switchTab('home'); return true; }
      return false;
    };
  });
  useEffect(() => {
    const w = window as unknown as { __cinestreamBack?: () => boolean };
    w.__cinestreamBack = () => backStepRef.current();
    return () => { delete w.__cinestreamBack; };
  }, []);

  // Screens underneath a covering layer (or the player) stop animating.
  const covered = layers.length > 0 || activePlayer !== null;
  const dockHidden = activePlayer !== null || layers.some(l => l.kind === 'detail');

  // Focus moves into a newly opened page, so a remote or screen reader is not left on the screen under
  // it. Only once the page has settled: a second Enter meant for the poster must not press its Play.
  const topId = layers[layers.length - 1]?.id;
  const enteredRef = useRef(0);
  useEffect(() => {
    const seq = Number(topId?.split('-')[1] ?? 0);
    if (seq <= enteredRef.current) return; // no page, or one that is showing again after Back
    enteredRef.current = seq;
    let tries = 0;
    let timer = window.setTimeout(function enter() {
      const page = document.querySelector<HTMLElement>(`[data-layer="${topId}"]`);
      if (!page || page.contains(document.activeElement) || page.inert) return;
      // A dialog opened meanwhile keeps the focus.
      if (document.activeElement?.closest('[data-modal-root="true"]')) return;
      const target = page.querySelector<HTMLElement>('.detail-play:not([disabled])') ?? page.querySelector<HTMLElement>('button:not([disabled])');
      if (target) target.focus({ preventScroll: true });
      else if (++tries < 30) timer = window.setTimeout(enter, 100); // still loading
    }, ENTER_FOCUS_MS);
    return () => window.clearTimeout(timer);
  }, [topId]);

  const renderLayer = (layer: Layer, leaving: boolean) => (
    <div key={layer.id} data-layer={layer.id} inert={leaving || playerOpen || layer.id !== topId} className={`overlay${leaving ? ' leaving' : ''}${layer.shared ? ' shared-open' : ''}${layer.flownBack ? ' shared-back' : ''}`}>
      <ScreenBoundary onBack={leaving ? undefined : closeTopLayer}>
      {layer.kind === 'detail' ? (
        <MediaDetailScreen
          media={layer.media}
          onBack={leaving ? () => undefined : closeTopLayer}
          onPlay={leaving ? () => undefined : handlePlayMedia}
          onSelectMedia={leaving ? () => undefined : openDetails}
          onOpenPerson={leaving ? () => undefined : openPerson}
        />
      ) : (
        <BrowseScreen
          source={layer.source}
          onBack={leaving ? () => undefined : closeTopLayer}
          onOpenSource={leaving ? () => undefined : openSource}
          onSelectMedia={leaving ? () => undefined : openDetails}
        />
      )}
      </ScreenBoundary>
    </div>
  );

  const pane = (id: Tab, node: React.ReactNode) => (
    mounted[id] ? (
      <div key={id} className="tab-pane" data-active={tab === id} inert={tab !== id || covered}>
        <ScreenBoundary><Suspense fallback={<div className="skeleton" style={{ flex: 1, borderRadius: 0 }} />}>{node}</Suspense></ScreenBoundary>
      </div>
    ) : null
  );

  return (
    <ErrorBoundary appName="CineStream">
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', backgroundColor: 'var(--bg-main)', overflow: 'hidden', position: 'relative' }}>
        {/* No connection: say so, and point at what still works. */}
        {!playerOpen && <OfflineBanner onOpenDownloads={openDownloads} />}
        {/* The phone is full: downloads are what takes the room. */}
        {!playerOpen && <StorageAlert onFreeSpace={openDownloads} />}

        <GenreOnboarding
          open={askGenres}
          appName="CineStream"
          genres={ONBOARDING_GENRES}
          onDone={picked => {
            if (picked.length > 0) setPickedGenres(PICKED_GENRES_KEY, picked);
            markOnboardingDone(PICKED_GENRES_KEY);
            setAskGenres(false);
          }}
        />

        {/* Update available: a slim card above the dock on Home only, as in AniStream. It used to float
            over the top of every screen, covering the Home bar and the back button of title pages. */}
        {availableUpdate && showUpdateBanner && tab === 'home' && !covered && (
          <Suspense fallback={null}>
            <UpdateBanner
              update={availableUpdate}
              install={installUpdate}
              onDetails={() => switchTab('settings')}
              onDismiss={() => setShowUpdateBanner(false)}
            />
          </Suspense>
        )}

        <main data-covered={layers.length > 0} style={{ flex: 1, position: 'relative', minHeight: 0, '--tab-dir': tabDir } as React.CSSProperties}>
          {pane('home', (
            <HomeScreen
              onSelectMedia={openDetails}
              onPlayMedia={handleResumeMedia}
              onOpenSource={openSource}
              paused={covered || tab !== 'home'}
            />
          ))}
          {pane('search', (
            <SearchScreen
              active={tab === 'search' && !covered}
              onBack={() => switchTab('home')}
              onSelectMedia={openDetails}
              onOpenPerson={openPerson}
            />
          ))}
          {pane('library', <LibraryScreen showDownloads={showDownloads} onPlayMedia={handleResumeMedia} onSelectMedia={openDetails} onPlayDownload={handlePlayDownload} onBrowse={() => switchTab('home')} />)}
          {pane('settings', <SettingsScreen />)}

          <Suspense fallback={null}>
            {/* One list: a page keeps its state (scroll, tab, images) while it closes. */}
            {[...layers.map(l => renderLayer(l, false)), ...closing.map(l => renderLayer(l, true))]}
          </Suspense>
          <PosterFlight />
          {preview && (
            <Suspense fallback={null}>
            <QuickPreview media={preview} onClose={closePreview} onPlay={m => void handleResumeMedia(m)} onOpenDetails={m => openDetails(m)} />
            </Suspense>
          )}
        </main>

        {/* Floating glass dock: slides away over a title page or the player. */}
        <Dock
          tabs={TABS}
          currentTab={tab}
          hidden={dockHidden}
          hasOverlay={layers.length > 0}
          onSelect={switchTab}
          bottom="calc(16px + var(--safe-bottom))"
        />

        {activePlayer && (
          <ScreenBoundary fullScreen onBack={handleClosePlayer} resetKey={`${activePlayer.media.id}:${activePlayer.season}:${activePlayer.episode}`}>
          <Suspense fallback={<div className="player-state" />}>
            <VideoPlayer
              media={activePlayer.media}
              season={activePlayer.season}
              episode={activePlayer.episode}
              episodeList={activePlayer.episodeList}
              onBack={handleClosePlayer}
              onSelectEpisode={handleSelectEpisodeInPlayer}
              onOpenDownloads={() => { toDownloadsRef.current = true; }}
            />
          </Suspense>
          </ScreenBoundary>
        )}

        {!playerOpen && <UndoToast />}

        {/* What's new: once after an update. */}
        {showWhatsNew && <Suspense fallback={null}><WhatsNewDialog open={showWhatsNew} version={currentVersion} notes={whatsNewNotes} onClose={dismissWhatsNew} /></Suspense>}
      </div>
    </ErrorBoundary>
  );
};
