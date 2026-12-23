package com.cinehype.stream;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JsResult;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeWebViewClient;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

public class MainActivity extends BridgeActivity {
    // Sites the app's own screens link to: Where to watch, and the YouTube key's help and terms in Settings.
    // YouTube also requires the links inside its player to work.
    private static final Set<String> LINKED_SITES = new HashSet<>(Arrays.asList(
            "www.themoviedb.org", "console.cloud.google.com", "policies.google.com", "www.youtube.com"));

    @Override
    public void onCreate(Bundle savedInstanceState) {
        CrashLog.install(getApplicationContext(), "CineStream");
        registerPlugin(ExoPlayerPlugin.class);
        registerPlugin(DownloadsPlugin.class);
        registerPlugin(WidgetPlugin.class);
        registerPlugin(SiteSessionPlugin.class);
        registerPlugin(FullScreenPlugin.class);
        registerPlugin(LibraryStorePlugin.class);
        registerPlugin(LimitedHttpPlugin.class);
        super.onCreate(savedInstanceState);
        RendererRecovery.install(this);
        // Opened from a Continue watching widget row: show that title (not again when recreated).
        if (savedInstanceState == null) WidgetPlugin.handleIntent(getIntent());

        // Keep the WebView's renderer at full priority (and, through KeepAliveWebView, its page
        // "visible"): the native player sits on top of it for a whole episode and still relies on
        // the app's JavaScript (next episode, server failover, watch history).
        if (getBridge() != null && getBridge().getWebView() != null
                && android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            getBridge().getWebView().setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }

        // Disable ad popups and window hijacks
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().getSettings().setSupportMultipleWindows(false);
            getBridge().getWebView().getSettings().setJavaScriptCanOpenWindowsAutomatically(false);
        }

        // Capacitor's default client hands every non-app URL to an external browser
        // intent, which is what turns ad scripts inside the stream iframe into popups.
        // Keep top-level navigation on the app itself, and leave the app only for a link that was
        // tapped and goes to a site the app links to.
        getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) {
                    return false; // let the embed navigate inside its own iframe
                }
                Uri url = request.getUrl();
                String host = url.getHost();
                boolean isApp = host != null && host.equals(getBridge().getHost());
                if (!isApp && request.hasGesture() && "https".equals(url.getScheme()) && LINKED_SITES.contains(host)) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, url));
                    } catch (ActivityNotFoundException e) {
                        // No browser on this device (some TVs).
                    }
                }
                return !isApp; // block top-level hijacks to ad/external sites
            }
        });

        // Android back (button or gesture). Screens are in-memory state, so the
        // web layer decides what "back" means (window.__cinestreamBack closes
        // the top-most panel/player/page, or returns a tab to Home). Only when
        // it has nothing left to close - i.e. on Home - is the app sent to the
        // background instead of being closed.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                final WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView == null) {
                    moveTaskToBack(true);
                    return;
                }
                webView.evaluateJavascript(
                        "(function(){try{return window.__cinestreamBack?window.__cinestreamBack():false}catch(e){return false}})()",
                        value -> {
                            if (!"true".equals(value)) moveTaskToBack(true);
                        });
            }
        });

        // Ad scripts register beforeunload handlers, which the WebView turns into a
        // "Confirm Navigation" dialog. Accept silently; hijack navigations are blocked above.
        getBridge().getWebView().setWebChromeClient(new BridgeWebChromeClient(getBridge()) {
            @Override
            public boolean onJsBeforeUnload(WebView view, String url, String message, JsResult result) {
                result.confirm();
                return true;
            }
        });
    }

    @Override
    protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        WidgetPlugin.handleIntent(intent);
    }

    @Override
    public void onPause() {
        super.onPause();
        // Leaving for the home screen: the widget shows the latest history.
        ContinueWatchingWidget.refresh(this);
    }
}
