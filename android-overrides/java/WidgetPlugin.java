package com.cinehype.stream;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * The Continue watching widget's side of the web layer: watch history lives in the WebView's
 * storage, so the app hands the newest titles over (setHistory), and a widget row opening the app
 * (cinestream://title?...) is passed back as a launchTitle event.
 */
@CapacitorPlugin(name = "Widget")
public class WidgetPlugin extends Plugin {
    static final String STORE = "cinestream_widget";
    static final String KEY = "history";
    private static JSObject pendingTitle;
    private static WidgetPlugin instance;

    @Override
    public void load() {
        instance = this;
    }

    /** setHistory({ items: [{ id, type, title, poster, season, episode, at }] }) - newest first, at most 3 kept. */
    @PluginMethod
    public void setHistory(PluginCall call) {
        JSArray items = call.getArray("items", new JSArray());
        String json = items != null ? items.toString() : "[]";
        if (json.length() > 20000) json = "[]";
        getContext().getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().putString(KEY, json).apply();
        ContinueWatchingWidget.refresh(getContext());
        call.resolve();
    }

    /** The title a widget row asked for (once): { id, type, title, poster }, or empty. */
    @PluginMethod
    public void takeLaunchTitle(PluginCall call) {
        JSObject res = pendingTitle != null ? pendingTitle : new JSObject();
        pendingTitle = null;
        call.resolve(res);
    }

    static void handleIntent(Intent intent) {
        if (intent == null || intent.getData() == null) return;
        Uri uri = intent.getData();
        if (!"cinestream".equals(uri.getScheme()) || !"title".equals(uri.getHost())) return;
        String id = uri.getQueryParameter("id");
        String type = uri.getQueryParameter("type");
        if (id == null || !id.matches("\\d{1,10}") || !("movie".equals(type) || "tv".equals(type))) return;
        JSObject t = new JSObject();
        t.put("id", Long.parseLong(id));
        t.put("type", type);
        t.put("title", uri.getQueryParameter("title") != null ? uri.getQueryParameter("title") : "");
        t.put("poster", uri.getQueryParameter("poster") != null ? uri.getQueryParameter("poster") : "");
        pendingTitle = t;
        WidgetPlugin p = instance;
        if (p != null) p.notifyListeners("launchTitle", t);
    }
}
