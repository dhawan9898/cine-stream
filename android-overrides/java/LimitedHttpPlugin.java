package com.cinehype.stream;

import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** LimitedHttp for the app's JavaScript (src/providers/core/http.ts). */
@CapacitorPlugin(name = "LimitedHttp")
public class LimitedHttpPlugin extends Plugin {
    // Several servers are asked at once when a title is played.
    private final ExecutorService executor = Executors.newCachedThreadPool();

    @PluginMethod
    public void get(PluginCall call) {
        final String url = call.getString("url", "");
        final int timeoutMs = call.getInt("timeoutMs", 5_000);
        final int maxBytes = Math.max(1, call.getInt("maxBytes", 64 * 1024));
        final boolean bytes = Boolean.TRUE.equals(call.getBoolean("bytes", false));
        final Map<String, String> headers = new HashMap<>();
        JSObject sent = call.getObject("headers", new JSObject());
        for (Iterator<String> names = sent.keys(); names.hasNext(); ) {
            String name = names.next();
            headers.put(name, sent.optString(name));
        }
        executor.execute(() -> {
            try {
                LimitedHttp.Answer answer = LimitedHttp.get(url, headers, timeoutMs, maxBytes, !bytes);
                JSObject result = new JSObject();
                JSObject answered = new JSObject();
                for (Map.Entry<String, String> header : answer.headers.entrySet()) answered.put(header.getKey(), header.getValue());
                result.put("status", answer.status);
                result.put("headers", answered);
                result.put("data", bytes ? Base64.encodeToString(answer.body, Base64.NO_WRAP) : new String(answer.body, StandardCharsets.UTF_8));
                call.resolve(result);
            } catch (Exception e) {
                call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
    }
}
