package com.cinehype.stream;

import android.annotation.SuppressLint;
import android.app.Dialog;
import android.graphics.Color;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;

/**
 * Lets the viewer pass a site's own "are you human" check themselves (a source such as NetMirror
 * plays only for sessions that did). verify() shows the site's page full screen in a WebView; the
 * viewer does what the page asks. As soon as the site has set the session cookie it is handed back
 * (with the WebView's User-Agent, which the session may be tied to) and the page closes. Nothing on
 * the page is clicked or filled in for the viewer.
 */
@CapacitorPlugin(name = "SiteSession")
public class SiteSessionPlugin extends Plugin {
    private static final long POLL_MS = 1000;

    private final Handler main = new Handler(Looper.getMainLooper());
    private Dialog dialog;
    private WebView web;
    private PluginCall pending;
    private Runnable poll;
    private long deadline;
    /** https origins the page has shown, in order (the start page's first). */
    private final Set<String> visited = new LinkedHashSet<>();
    private TextView label;
    private String title;

    /**
     * verify({ url, cookieName, title?, headers?, timeoutMs? }) ->
     * { value, cookies, userAgent, origin } once the cookie is set (origin: the site that set it), or { cancelled: true } / { timedOut: true }.
     */
    @PluginMethod
    public void verify(PluginCall call) {
        String url = call.getString("url", "");
        String cookieName = call.getString("cookieName", "");
        Uri uri = Uri.parse(url);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null) {
            call.reject("url must be https");
            return;
        }
        if (!cookieName.matches("[A-Za-z0-9_\\-]{1,64}")) {
            call.reject("bad cookie name");
            return;
        }
        if (pending != null) {
            call.reject("busy");
            return;
        }
        pending = call;
        String title = call.getString("title", "Verify");
        long timeoutMs = Math.max(30_000, Math.min(call.getInt("timeoutMs", 300_000), 900_000));
        Map<String, String> headers = new HashMap<>();
        JSObject h = call.getObject("headers", new JSObject());
        if (h != null) {
            for (Iterator<String> it = h.keys(); it.hasNext(); ) {
                String k = it.next();
                String v = h.optString(k, null);
                if (v != null && k.matches("[A-Za-z0-9\\-]{1,64}")) headers.put(k, v);
            }
        }
        getActivity().runOnUiThread(() -> show(url, cookieName, title, headers, timeoutMs));
    }

    /** cookies({ url }) -> { cookies } for that site, as the WebView holds them. */
    @PluginMethod
    public void cookies(PluginCall call) {
        String url = call.getString("url", "");
        JSObject res = new JSObject();
        res.put("cookies", url.startsWith("https://") ? nullToEmpty(CookieManager.getInstance().getCookie(url)) : "");
        call.resolve(res);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void show(String url, String cookieName, String title, Map<String, String> headers, long timeoutMs) {
        this.title = title;
        visited.clear();
        visited.add(originOf(url));
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);

        web = new WebView(getActivity());
        cookies.setAcceptThirdPartyCookies(web, true);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        web.setWebViewClient(new WebViewClient() {
            // Every WebView must handle this, or Android closes the app (see RendererRecovery).
            @Override
            @androidx.annotation.RequiresApi(android.os.Build.VERSION_CODES.O)
            public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                finish(cancelled("cancelled"));
                return true;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Only web pages: no intent:// or market:// hand-offs to other apps.
                String scheme = request.getUrl().getScheme();
                return !("https".equals(scheme) || "http".equals(scheme));
            }

            @Override
            public void onPageStarted(WebView view, String started, android.graphics.Bitmap favicon) {
                saw(started);
                check(cookieName);
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String page, boolean isReload) {
                saw(page);
            }

            @Override
            public void onPageFinished(WebView view, String loaded) {
                saw(loaded);
                check(cookieName);
            }
        });

        LinearLayout bar = new LinearLayout(getActivity());
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.BLACK);
        bar.setPadding(24, 12, 12, 12);
        label = new TextView(getActivity());
        label.setText(title + "  ·  " + Uri.parse(url).getHost());
        label.setTextColor(Color.WHITE);
        label.setTextSize(16);
        bar.addView(label, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button close = new Button(getActivity());
        close.setText("Close");
        close.setOnClickListener(v -> finish(cancelled("cancelled")));
        bar.addView(close);

        LinearLayout root = new LinearLayout(getActivity());
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.BLACK);
        root.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        dialog = new Dialog(getActivity(), android.R.style.Theme_Black_NoTitleBar_Fullscreen);
        dialog.setContentView(root);
        dialog.setOnCancelListener(d -> finish(cancelled("cancelled")));
        dialog.show();

        deadline = System.currentTimeMillis() + timeoutMs;
        poll = new Runnable() {
            @Override
            public void run() {
                if (pending == null) return;
                if (System.currentTimeMillis() > deadline) {
                    finish(cancelled("timedOut"));
                    return;
                }
                check(cookieName);
                if (pending != null) main.postDelayed(this, POLL_MS);
            }
        };
        main.postDelayed(poll, POLL_MS);
        web.loadUrl(url, headers);
    }

    /** Notes a site the page has gone to (a redirect or a link), and shows it in the bar. */
    private void saw(String page) {
        String o = originOf(page);
        if (o == null) return;
        visited.remove(o);
        visited.add(o);
        if (label != null) label.setText(title + "  ·  " + Uri.parse(o).getHost());
    }

    private void check(String cookieName) {
        if (pending == null) return;
        String[] sites = visited.toArray(new String[0]);
        for (int i = sites.length - 1; i >= 0; i--) {
            String origin = sites[i];
            String all = nullToEmpty(CookieManager.getInstance().getCookie(origin));
            String value = null;
            for (String part : all.split(";")) {
                String p = part.trim();
                if (p.startsWith(cookieName + "=")) value = p.substring(cookieName.length() + 1);
            }
            // "::99" is the site's own marker for a failed check.
            if (value == null || value.isEmpty() || value.contains("::99")) continue;
            CookieManager.getInstance().flush();
            JSObject res = new JSObject();
            res.put("value", value);
            res.put("cookies", all);
            res.put("origin", origin);
            res.put("userAgent", web != null ? web.getSettings().getUserAgentString() : "");
            finish(res);
            return;
        }
    }

    /** "https://host" for an https page, else null. */
    private static String originOf(String page) {
        if (page == null) return null;
        Uri u = Uri.parse(page);
        if (!"https".equals(u.getScheme()) || u.getHost() == null || u.getHost().isEmpty()) return null;
        return "https://" + u.getHost();
    }

    private static JSObject cancelled(String why) {
        JSObject res = new JSObject();
        res.put(why, true);
        return res;
    }

    private void finish(JSObject result) {
        PluginCall call = pending;
        pending = null;
        if (poll != null) main.removeCallbacks(poll);
        poll = null;
        Dialog d = dialog;
        WebView w = web;
        dialog = null;
        web = null;
        label = null;
        main.post(() -> {
            if (d != null && d.isShowing()) d.dismiss();
            if (w != null) {
                w.stopLoading();
                w.destroy();
            }
        });
        if (call != null) call.resolve(result);
    }

    private static String nullToEmpty(String s) {
        return s == null ? "" : s;
    }

    @Override
    protected void handleOnDestroy() {
        if (pending != null) finish(cancelled("cancelled"));
    }
}
