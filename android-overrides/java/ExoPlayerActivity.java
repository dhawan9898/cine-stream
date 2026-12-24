package com.cinehype.stream;

import android.content.Intent;
import android.util.Log;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.Tracks;
import androidx.media3.common.util.UnstableApi;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;

/**
 * CineStream's player: the shared PlayerScreen plus servers and their backups, a film's separate
 * language files, and pages that have to be opened to find their video.
 */
@UnstableApi
public class ExoPlayerActivity extends PlayerScreen {
    // Backups for the current title on other servers, best first, handed over with the stream. A dead
    // stream switches to the next one right here - no round trip through the app (whose WebView may be
    // throttled behind the player) and no new lookup. The app's lookup is the fallback once they run out.
    private static final class Alternate {
        final String url;
        final String headersJson;
        final String referer;
        final String serverId;

        Alternate(String url, String headersJson, String referer, String serverId) {
            this.url = url;
            this.headersJson = headersJson;
            this.referer = referer;
            this.serverId = serverId;
        }
    }
    private final java.util.List<Alternate> alternates = new java.util.ArrayList<>();

    private void parseAlternates(String json) {
        alternates.clear();
        if (json == null || json.isEmpty()) return;
        try {
            JSONArray arr = new JSONArray(json);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                String url = o.optString("url", "");
                if (url.isEmpty()) continue;
                JSONObject headers = o.optJSONObject("headers");
                String referer = headers != null ? headers.optString("Referer", headers.optString("referer", "")) : "";
                alternates.add(new Alternate(url, headers != null ? headers.toString() : null, referer,
                        o.has("serverId") ? o.optString("serverId") : null));
            }
        } catch (Exception e) {
            Log.w(TAG, "Ignoring malformed alternates", e);
        }
    }

    // Every server that returned a stream for this title (the Servers tile): what the stream offers
    // and how fast it was found. Sent by the app with each play(); the tile hides when there are none.
    private static final class ServerRow {
        final String serverId;
        final String name;
        final int audioTracks;
        final String qualities;
        final int health;
        final boolean playing;
        final boolean recommended;

        ServerRow(String serverId, String name, int audioTracks, String qualities, int health, boolean playing, boolean recommended) {
            this.serverId = serverId;
            this.name = name;
            this.audioTracks = audioTracks;
            this.qualities = qualities;
            this.health = health;
            this.playing = playing;
            this.recommended = recommended;
        }
    }
    private final java.util.List<ServerRow> serverRows = new java.util.ArrayList<>();

    private void parseServers(String json) {
        serverRows.clear();
        try {
            if (json != null && !json.isEmpty()) {
                JSONArray arr = new JSONArray(json);
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    String id = o.optString("serverId", "");
                    if (id.isEmpty()) continue;
                    JSONArray q = o.optJSONArray("qualities");
                    StringBuilder qualities = new StringBuilder();
                    for (int j = 0; q != null && j < q.length(); j++) {
                        if (qualities.length() > 0) qualities.append(" / ");
                        qualities.append(q.optString(j));
                    }
                    serverRows.add(new ServerRow(id, o.optString("serverName", id),
                            Math.max(1, o.optInt("audioTracks", 1)), qualities.toString(),
                            o.optInt("health", 50), o.optBoolean("playing", false), o.optBoolean("recommended", false)));
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Ignoring malformed servers", e);
            serverRows.clear();
        }
    }

    /** A newer server list from the app (more providers found while this stream plays). */
    void setServers(String json) {
        parseServers(json);
        menus.refresh();
    }

    private static String healthWord(int health) {
        return health >= 80 ? "Excellent" : health >= 60 ? "Good" : health >= 35 ? "Fair" : "Slow";
    }

    // Backups, servers and languages are one episode's: none of them may play under the next.
    @Override
    void onEpisodeChanged() {
        super.onEpisodeChanged();
        alternates.clear();
        serverRows.clear();
        audioVariants.clear();
    }

    @Override
    boolean canReachApp() { return ExoPlayerPlugin.isAppAlive(); }

    @Override
    boolean hasServerChoices() { return !serverRows.isEmpty(); }

    // One row per server with a stream. Picking another one asks the app for that server's stream and
    // carries on from the same position.
    @Override
    void fillServers(java.util.List<OptionSheet.Row> rows) {
        for (ServerRow row : serverRows) {
            java.util.List<String> about = new java.util.ArrayList<>();
            about.add(healthWord(row.health));
            if (!row.qualities.isEmpty()) about.add(row.qualities.replace(" / ", ", "));
            if (row.audioTracks > 1) about.add(row.audioTracks + " languages");
            rows.add(OptionSheet.Row.choice(row.name + (row.recommended && !row.playing ? ", fastest now" : ""), row.playing, () -> {
                if (!row.playing || showsProblem()) switchServer(row);
            }).detail(String.join(" · ", about)));
        }
    }

    @Override
    void tryAnotherServer() {
        if (serverRows.size() > 1) {
            menus.servers();
            return;
        }
        reloadAttemptedKey = null; // the viewer asked: the limit on automatic lookups starts over
        if (!findAnotherStream(this::showPlaybackError)) showPlaybackError();
    }

    private void switchServer(ServerRow row) {
        long resumeAt = Math.max(0L, lastKnownPositionMs);
        if (player != null) resumeAt = Math.max(resumeAt, player.getCurrentPosition());
        final String number = episodeNumber;
        final String mode = currentMode;
        final String title = animeTitle;
        final long at = resumeAt;
        // The stream on screen plays on while the app fetches the other one (see startHandover).
        if (canHandOver()) {
            if (!ExoPlayerPlugin.notifyServerSelected(title, number, mode, row.serverId, at)) {
                android.widget.Toast.makeText(this, "Could not switch server", android.widget.Toast.LENGTH_SHORT).show();
                return;
            }
            cancelHandover();
            awaitedServer = row;
            dropNextStream = false;
            switchNotice.show("Switching to " + row.name + "…");
            handler.postDelayed(awaitedServerTimeout, LOADING_WATCHDOG_MS + 5_000);
            return;
        }
        lastKnownPositionMs = at;
        pendingResumeMs = at;
        pendingResumeEpisode = number;
        // Only leave the playing stream when the app is there to answer.
        if (!ExoPlayerPlugin.notifyServerSelected(title, number, mode, row.serverId, at)) {
            android.widget.Toast.makeText(this, "Could not switch server", android.widget.Toast.LENGTH_SHORT).show();
            return;
        }
        releasePlayer();
        hideProblem();
        showLoadingState();
    }
    // The server picked in the Servers tile while the current stream plays on, until its stream arrives.
    private ServerRow awaitedServer;
    // The viewer picked a quality or language while that server was still being looked up: its stream is
    // not wanted any more when it arrives.
    private boolean dropNextStream = false;
    private final Runnable awaitedServerTimeout = () -> endAwaitedSwitch(true);

    @Override
    void endAwaitedSwitch(boolean tellViewer) {
        handler.removeCallbacks(awaitedServerTimeout);
        ServerRow row = awaitedServer;
        awaitedServer = null;
        if (row != null && tellViewer) switchNotice.showResult(row.name + " didn't answer. Staying on this server.");
    }

    /** A stream for what is already playing (another server) opens behind it. False: load it the normal way. */
    @Override
    boolean handOverTo(final Intent intent, String url) {
        if (completingHandover || !canHandOver() || intent.getBooleanExtra("offline", false) || !PlayerRules.isDirectVideoUrl(url)
                || !PlayerRules.episodeNumbersMatch(intent.getStringExtra("episode"), episodeNumber)
                || !sameOrAbsent(intent.getStringExtra("title"), animeTitle)
                || !sameOrAbsent(intent.getStringExtra("seasonPrefix"), seasonPrefix)
                || !sameOrAbsent(intent.getStringExtra("mode"), currentMode)) return false;
        if (dropNextStream) {
            dropNextStream = false;
            ExoPlayerPlugin.notifyServerSwitched(animeTitle, episodeNumber, null, currentServerId, pendingVideoUrl);
            return true;
        }
        final String name = awaitedServer != null ? awaitedServer.name : null;
        endAwaitedSwitch(false);
        final String serverId = intent.getStringExtra("serverId");
        String headers = intent.getStringExtra("headers");
        startHandover(url, intent.getStringExtra("referer"), headers != null ? headers : pendingHeadersJson,
                intent.getStringExtra("subtitles"), false, () -> {
                    Intent now = new Intent(intent);
                    // Where the viewer is by now, not where they were when they picked it.
                    now.putExtra("startPositionMs", player != null ? Math.max(0L, player.getCurrentPosition()) : lastKnownPositionMs);
                    pendingResumeMs = -1;
                    setIntent(now);
                    loadFromIntent(now);
                }, error -> {
                    switchNotice.showResult((name != null ? name : "The other stream") + " didn't start. Staying on this server.");
                    // The app already took the new server for the one playing.
                    ExoPlayerPlugin.notifyServerSwitched(animeTitle, episodeNumber, serverId, currentServerId, pendingVideoUrl);
                });
        return true;
    }

    /**
     * The stream hangs: open the first backup it came with behind it. Whichever has video first goes
     * on screen, so a dead server costs a few seconds instead of its full time-out.
     */
    @Override
    void openBackup() {
        if (player == null || offlinePlayback || activityStopped || awaitingStream || awaitedServer != null
                || handover.active() || alternates.isEmpty()) return;
        final Alternate next = alternates.get(0);
        Log.w(TAG, "Stream hangs, opening the backup on " + next.serverId);
        startHandover(next.url, next.referer, next.headersJson, pendingSubtitlesJson, true,
                this::tryNextAlternate,
                error -> {
                    alternates.remove(next);
                    if (player != null && player.getPlaybackState() == Player.STATE_BUFFERING) openBackup();
                });
    }

    /** Plays the next alternate from where playback was. False when there is none left. */
    private boolean tryNextAlternate() {
        if (offlinePlayback || alternates.isEmpty()) return false;
        Alternate next = alternates.remove(0);
        long resumeAt = lastKnownPositionMs;
        if (player != null) resumeAt = Math.max(resumeAt, player.getCurrentPosition());
        String failed = currentServerId;
        Log.w(TAG, "Switching to alternate stream on " + next.serverId + " (" + alternates.size() + " left)");
        releasePlayer();
        streamArrived();
        hideProblem();
        // Renditions and languages belonged to the stream that failed.
        qualityOptions.clear();
        currentQualityLabel = null;
        audioVariants.clear();
        streamName = null;
        streamLanguages = null;
        currentAudioUrl = next.url;
        pendingVideoUrl = next.url;
        pendingReferer = next.referer;
        pendingHeadersJson = next.headersJson;
        currentServerId = next.serverId;
        autoRetryCount = 0;
        lastKnownPositionMs = resumeAt;
        initializePlayer(next.url, next.referer, pendingSubtitlesJson, Math.max(0L, resumeAt), !activityStopped);
        ExoPlayerPlugin.notifyServerSwitched(animeTitle, episodeNumber, failed, next.serverId, next.url);
        return true;
    }

    // Another language of the same movie, supplied by the scraper as a separate
    // stream (Movierulz multi-audio releases list one link per language).
    // A language from another provider brings that provider's request headers.
    private static final class AudioVariant {
        final String label;
        final String url;
        final java.util.List<QualityOption> qualities;
        final String headersJson;
        final String referer;

        AudioVariant(String label, String url, java.util.List<QualityOption> qualities, String headersJson, String referer) {
            this.label = label;
            this.url = url;
            this.qualities = qualities;
            this.headersJson = headersJson;
            this.referer = referer;
        }
    }
    private final java.util.List<AudioVariant> audioVariants = new java.util.ArrayList<>();
    // What the source says about the stream the app opened, for sourceLanguages().
    private String startedUrl;
    private String streamName;
    private String streamLanguages;
    private String currentAudioUrl;
    // One more than the providers that can lead a lookup, so a bad run never ends in an error screen
    // while another server is still untried.
    private static final int MAX_SERVER_RELOADS = 5;

    private int reloadsFor(String key) {
        return key != null && key.equals(reloadAttemptedKey) ? reloadCount : 0;
    }

    private void noteReload(String key) {
        if (key == null) return;
        if (!key.equals(reloadAttemptedKey)) { reloadAttemptedKey = key; reloadCount = 0; }
        reloadCount++;
    }

    private WebView sniffingWebView;
    private final java.util.concurrent.atomic.AtomicBoolean isSniffing =
            new java.util.concurrent.atomic.AtomicBoolean(false);
    // Main thread only. Bumped by every sniff start.
    private int sniffSession = 0;
    // Malformed-manifest re-sniffs for the current intent (reset by loadFromIntent).
    private int malformedResniffs = 0;
    private static final int MAX_MALFORMED_RESNIFFS = 1;
    private static final long SNIFF_TIMEOUT_MS = 10_000;

    // The ad list, video-URL shapes and other pure rules live in PlayerRules (unit tested).

    private boolean isAdUrl(String url) {
        return PlayerRules.isAdRequest(url);
    }

    private void startStreamSniffer(String embedUrl, String referer, String subtitlesJson, long startPositionMs, boolean playWhenReady) {
        stopStreamSniffer();
        isSniffing.set(true);
        // This sniff's own id: the timeout below must not end a later sniff.
        final int session = ++sniffSession;
        showLoadingState();

        handler.post(() -> {
            if (session != sniffSession || !isSniffing.get()) return;
            try {
                sniffingWebView = new WebView(ExoPlayerActivity.this);
                WebSettings webSettings = sniffingWebView.getSettings();
                webSettings.setJavaScriptEnabled(true);
                webSettings.setDomStorageEnabled(true);
                webSettings.setDatabaseEnabled(true);
                webSettings.setAllowFileAccess(false); // third-party pages: no file:// access
                webSettings.setAllowContentAccess(false);
                webSettings.setMediaPlaybackRequiresUserGesture(false);
                webSettings.setUserAgentString("Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, Gecko) Chrome/124.0.0.0 Mobile Safari/537.36");

                Map<String, String> headers = new HashMap<>();
                if (referer != null && !referer.isEmpty()) {
                    headers.put("Referer", referer);
                }

                sniffingWebView.setWebViewClient(new WebViewClient() {
                    // Every WebView must handle this, or Android closes the app (see RendererRecovery).
                    @Override
                    @androidx.annotation.RequiresApi(android.os.Build.VERSION_CODES.O)
                    public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                        if (view == sniffingWebView) sniffingWebView = null;
                        view.destroy();
                        if (session == sniffSession && isSniffing.compareAndSet(true, false)) {
                            showPlaybackError();
                        }
                        return true;
                    }

                    // A link without a file ending can be the video itself. The WebView then builds a
                    // bare page around it; our player opens it instead.
                    @Override
                    public void onPageFinished(WebView view, String url) {
                        if (session != sniffSession || !isSniffing.get()) return;
                        view.evaluateJavascript("document.contentType", type -> {
                            if (type == null || !type.startsWith("\"video/")) return;
                            if (session != sniffSession || !isSniffing.compareAndSet(true, false)) return;
                            stopStreamSniffer();
                            streamArrived();
                            initializePlayer(embedUrl, referer, subtitlesJson, startPositionMs, playWhenReady);
                        });
                    }

                    @Override
                    public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                        if (request.isForMainFrame() && session == sniffSession && isSniffing.compareAndSet(true, false)) {
                            handler.post(() -> onNoStreamInPage(embedUrl));
                        }
                    }

                    @Override
                    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                        if (request != null && request.getUrl() != null) {
                            String reqUrl = request.getUrl().toString();
                            if (isAdUrl(reqUrl)) {
                                return new WebResourceResponse("text/plain", "UTF-8", new java.io.ByteArrayInputStream("".getBytes()));
                            }
                            if (isSniffing.get() && PlayerRules.isDirectVideoUrl(reqUrl) && !reqUrl.equalsIgnoreCase(embedUrl)) {
                                if (isSniffing.compareAndSet(true, false)) {
                                    Log.i(TAG, "Sniffed direct stream URL: " + reqUrl);
                                    String extractedReferer = request.getRequestHeaders() != null ? request.getRequestHeaders().get("Referer") : referer;

                                    handler.post(() -> {
                                        stopStreamSniffer();
                                        streamArrived();
                                        initializePlayer(reqUrl, extractedReferer != null ? extractedReferer : referer, subtitlesJson, startPositionMs, playWhenReady);
                                    });
                                }
                            }
                        }
                        return super.shouldInterceptRequest(view, request);
                    }
                });

                sniffingWebView.loadUrl(embedUrl, headers);

                handler.postDelayed(() -> {
                    if (session == sniffSession && isSniffing.compareAndSet(true, false)) onNoStreamInPage(embedUrl);
                }, SNIFF_TIMEOUT_MS);

            } catch (Exception e) {
                Log.e(TAG, "Error starting stream sniffer", e);
                onNoStreamInPage(embedUrl);
            }
        });
    }

    // The page held no video we can play. Another server is tried once per episode; the page itself is
    // never shown, because it brings its own controls under ours and says nothing when it fails.
    private String emptyPageKey;

    private void onNoStreamInPage(String pageUrl) {
        Log.w(TAG, "No stream found in page: " + pageUrl);
        stopStreamSniffer();
        final String key = episodeNumber + "|" + currentMode;
        boolean triedAnother = key.equals(emptyPageKey);
        emptyPageKey = key;
        if (triedAnother || !findAnotherStream(this::showPlaybackError)) showPlaybackError();
    }

    private void stopStreamSniffer() {
        isSniffing.set(false);
        if (sniffingWebView != null) {
            try {
                sniffingWebView.stopLoading();
                sniffingWebView.destroy();
            } catch (Exception ignored) {}
            sniffingWebView = null;
        }
    }

    private void switchAudioVariant(AudioVariant variant) {
        if (player == null || variant.url.equals(currentAudioUrl)) return;
        if (!completingHandover && canHandOver()) {
            setAsideAwaitedSwitch();
            switchNotice.show("Switching to " + variant.label + "…");
            startHandover(variant.url, variant.referer, variant.headersJson, pendingSubtitlesJson, false,
                    () -> switchAudioVariant(variant),
                    error -> switchNotice.showResult(variant.label + " didn't start. Audio unchanged."));
            return;
        }
        ExoPlayerPlugin.notifyTrackChoice("audio", variant.label);
        long resumePosition = Math.max(player.getCurrentPosition(), 0);
        boolean wasPlaying = player.getPlayWhenReady();
        currentAudioUrl = variant.url;
        pendingVideoUrl = variant.url;
        pendingHeadersJson = variant.headersJson;
        pendingReferer = variant.referer;
        // Qualities offered now are the ones of this language's file.
        qualityOptions.clear();
        currentQualityLabel = null;
        if (variant.qualities.size() > 1) {
            qualityOptions.addAll(variant.qualities);
            for (QualityOption option : qualityOptions) {
                if (option.url.equals(variant.url)) currentQualityLabel = option.label;
            }
            if (currentQualityLabel == null) currentQualityLabel = qualityOptions.get(0).label;
        }
        player.release();
        player = null;
        initializePlayer(variant.url, pendingReferer, pendingSubtitlesJson, resumePosition, wasPlaying);
        updateQualityButtonText();
    }

    private void parseAudioVariants(String audiosJson, String currentUrl) {
        audioVariants.clear();
        currentAudioUrl = currentUrl;
        if (audiosJson == null || audiosJson.isEmpty()) return;
        try {
            JSONArray arr = new JSONArray(audiosJson);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.getJSONObject(i);
                String url = obj.optString("url", "");
                String label = obj.optString("label", "");
                if (url.isEmpty() || label.isEmpty()) continue;
                java.util.List<QualityOption> qualities = new java.util.ArrayList<>();
                JSONArray qa = obj.optJSONArray("qualities");
                if (qa != null) {
                    for (int q = 0; q < qa.length(); q++) {
                        JSONObject qo = qa.getJSONObject(q);
                        String qu = qo.optString("url", "");
                        String ql = qo.optString("quality", "");
                        if (!qu.isEmpty() && !ql.isEmpty()) qualities.add(new QualityOption(ql, qu));
                    }
                }
                // Without its own headers a language plays with the stream's.
                String headersJson = pendingHeadersJson;
                String referer = pendingReferer;
                JSONObject own = obj.optJSONObject("headers");
                if (own != null && own.length() > 0) {
                    headersJson = own.toString();
                    referer = own.optString("Referer", own.optString("referer", ""));
                }
                audioVariants.add(new AudioVariant(label, url, qualities, headersJson, referer));
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed to parse audios JSON", e);
        }
    }

    // Gives up on the current server and has the app look the episode up again on another one (the
    // app skips servers that failed). False when the reload budget for this episode is used up, so the
    // caller shows the error instead. `giveUp` runs when neither the native lookup nor the app can help.
    @Override
    boolean findAnotherStream(final Runnable giveUp) {
        // A backup handed over with the stream comes first: it is ready now.
        if (tryNextAlternate()) return true;
        final String key = episodeNumber + "|" + currentMode;
        if (offlinePlayback || reloadsFor(key) >= MAX_SERVER_RELOADS) return false;
        Log.w(TAG, "Re-resolving episode " + key + " on another server (" + (reloadsFor(key) + 1) + "/" + MAX_SERVER_RELOADS + ")");
        final long resumeAt = lastKnownPositionMs;
        final String number = episodeNumber;
        final String mode = currentMode;
        final String title = animeTitle;
        releasePlayer();
        hideProblem();
        showLoadingState();
        lastKnownPositionMs = resumeAt;
        pendingResumeMs = resumeAt;
        pendingResumeEpisode = number;
        resolveNatively(number, mode, resumeAt, true, false, () -> {
            // Native lookup failed: ask the app once; if it is not there either, give up.
            if (ExoPlayerPlugin.notifyReloadRequested(title, seasonPrefix, number, mode, resumeAt)) {
                noteReload(number + "|" + mode);
            } else {
                giveUp.run();
            }
        });
        return true;
    }

    // ---- What CineStream adds to the shared player ----------------------------------------------

    @Override
    String appName() { return "CineStream"; }

    @Override
    boolean drawnPicture() { return false; }

    @Override
    void onNewStream(Intent intent, String videoUrl) {
        malformedResniffs = 0;
        parseAlternates(intent.getStringExtra("alternates"));
        parseServers(intent.getStringExtra("servers"));
        startedUrl = videoUrl;
        streamName = intent.getStringExtra("streamName");
        streamLanguages = intent.getStringExtra("streamLanguages");
        // Languages without headers of their own take this stream's, which are set by now.
        parseAudioVariants(intent.getStringExtra("audios"), videoUrl);
    }

    @Override
    void openStream(String videoUrl, String referer, String subtitlesJson, long startPositionMs) {
        if (PlayerRules.isDirectVideoUrl(videoUrl)) {
            super.openStream(videoUrl, referer, subtitlesJson, startPositionMs);
        } else {
            startStreamSniffer(videoUrl, referer, subtitlesJson, startPositionMs, true);
        }
    }

    @Override
    void onStreamReleased() {
        dropNextStream = false;
        stopStreamSniffer();
    }

    @Override
    void onSubtitlePicked(String label) {
        ExoPlayerPlugin.notifyTrackChoice("subtitle", label);
    }

    @Override
    boolean awaitingSwitch() { return awaitedServer != null; }

    @Override
    void setAsideAwaitedSwitch() {
        if (awaitedServer != null) dropNextStream = true;
        cancelHandover();
    }

    @Override
    void onSwitchFailed() {
        dropNextStream = false;
        endAwaitedSwitch(true);
    }

    @Override
    boolean recoverFromError(androidx.media3.common.PlaybackException error) {
        String errMessage = error != null ? error.getMessage() : "";
        if (errMessage != null && (errMessage.contains("EXTM3U") || errMessage.contains("ParserException") || errMessage.contains("containsMalformed"))) {
            Log.w(TAG, "Malformed HLS manifest or HTML response, re-resolving episode...");
            // Re-sniffing only helps when what we were given is an embed page (it may
            // yield a different, working manifest) - once per stream. A direct
            // manifest that is malformed goes to another server instead.
            if (!isSniffing.get() && pendingVideoUrl != null && !PlayerRules.isDirectVideoUrl(pendingVideoUrl)
                    && malformedResniffs < MAX_MALFORMED_RESNIFFS) {
                malformedResniffs++;
                releasePlayer();
                startStreamSniffer(pendingVideoUrl, pendingReferer, pendingSubtitlesJson, Math.max(0L, lastKnownPositionMs), true);
                return true;
            }
            final long resumeAt = lastKnownPositionMs;
            final String number = episodeNumber;
            final String mode = currentMode;
            final String title = animeTitle;
            final String reloadKey = number + "|" + mode;
            if (tryNextAlternate()) return true;
            if (reloadsFor(reloadKey) < MAX_SERVER_RELOADS) {
                releasePlayer();
                hideProblem();
                showLoadingState();
                if (ExoPlayerPlugin.notifyReloadRequested(title, seasonPrefix, number, mode, resumeAt)) {
                    noteReload(reloadKey);
                    return true;
                }
            }
        }
        return false;
    }

    // The source's own name for the stream comes first ("720p | Telugu"): the languages the app passes
    // along can be read from the same tags in the file that this is compared with.
    @Override
    java.util.List<String> sourceLanguages() {
        java.util.List<String> said = super.sourceLanguages();
        boolean started = currentAudioUrl == null || currentAudioUrl.equals(startedUrl);
        if (said.isEmpty() && started) said = PlayerRules.languagesNamed(streamName);
        if (!said.isEmpty()) return said;
        for (AudioVariant variant : audioVariants) {
            if (variant.url.equals(currentAudioUrl)) return PlayerRules.languagesNamed(variant.label);
        }
        return started ? PlayerRules.languagesNamed(streamLanguages) : said;
    }

    @Override
    java.util.List<OptionSheet.Row> audioChoices() {
        java.util.List<OptionSheet.Row> audioRows = new java.util.ArrayList<>();
        if (player != null) {
            int audioIndex = 0;
            java.util.List<String[]> names = audioTrackNames(player.getCurrentTracks());
            for (Tracks.Group group : player.getCurrentTracks().getGroups()) {
                if (group.getType() != C.TRACK_TYPE_AUDIO || group.length == 0) continue;
                final Tracks.Group audioGroup = group;
                Format format = group.getTrackFormat(0);
                final String choice = names.get(audioIndex)[0];
                final String note = names.get(audioIndex)[1];
                String label = choice;
                audioIndex++;
                if (format.channelCount > 2) label += " (5.1)";
                audioRows.add(OptionSheet.Row.choice(label, group.isSelected(), () -> {
                    if (player == null) return;
                    player.setTrackSelectionParameters(player.getTrackSelectionParameters()
                            .buildUpon()
                            .setOverrideForType(new TrackSelectionOverride(audioGroup.getMediaTrackGroup(), 0))
                            .build());
                    ExoPlayerPlugin.notifyTrackChoice("audio", choice);
                }).detail(note));
            }
        }
        if (audioRows.size() > 1) {
            // The file carries several languages: also list other releases' languages it lacks (e.g. a
            // Telugu release from another source next to an English + Hindi file).
            java.util.List<String> trackLabels = new java.util.ArrayList<>();
            for (OptionSheet.Row row : audioRows) trackLabels.add(row.label);
            for (AudioVariant variant : audioVariants) {
                if (variant.url.equals(currentAudioUrl) || PlayerRules.languageCovered(variant.label, trackLabels)) continue;
                audioRows.add(OptionSheet.Row.choice(variant.label, false, () -> {
                    switchAudioVariant(variant);
                }));
            }
        } else if (audioVariants.size() > 1) {
            audioRows.clear();
            for (AudioVariant variant : audioVariants) {
                audioRows.add(OptionSheet.Row.choice(variant.label, variant.url.equals(currentAudioUrl), () -> {
                    // Different file: rebuild the player at the same position.
                    switchAudioVariant(variant);
                }));
            }
        }
        // Always shown: with one language it is listed on its own, so it is clear what is playing.
        if (audioRows.isEmpty()) {
            String only = "Default";
            for (AudioVariant variant : audioVariants) {
                if (variant.url.equals(currentAudioUrl)) only = variant.label;
            }
            audioRows.add(OptionSheet.Row.choice(only, true, () -> { }));
        }
        return audioRows;
    }
}
