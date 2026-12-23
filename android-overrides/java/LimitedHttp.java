package com.cinehype.stream;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * A GET that never holds more than `maxBytes` of the answer. Asking a video server for the first
 * kilobyte (a Range header) is only a request: one that ignores it answers with the whole film, and
 * Capacitor's own HTTP reads whatever comes into memory. No Android in here, so it can be unit
 * tested against a real server (LimitedHttpTest).
 */
final class LimitedHttp {
    static final class Answer {
        final int status;
        final Map<String, String> headers = new HashMap<>();
        byte[] body = new byte[0];

        Answer(int status) {
            this.status = status;
        }
    }

    private LimitedHttp() { }

    /** With `text`, an answer that turns out to be a video or picture is dropped after its first piece. */
    static Answer get(String url, Map<String, String> headers, int timeoutMs, int maxBytes, boolean text) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        try {
            connection.setConnectTimeout(timeoutMs);
            connection.setReadTimeout(timeoutMs);
            for (Map.Entry<String, String> header : headers.entrySet()) connection.setRequestProperty(header.getKey(), header.getValue());
            Answer answer = new Answer(connection.getResponseCode());
            for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet()) {
                if (header.getKey() != null) answer.headers.put(header.getKey(), String.join(", ", header.getValue()));
            }
            // An error's page is of no use to anyone: its status says it all.
            if (answer.status >= 200 && answer.status < 300) answer.body = read(connection.getInputStream(), maxBytes, text);
            return answer;
        } finally {
            // Not InputStream.close(): that first reads on, to keep the connection for later.
            connection.disconnect();
        }
    }

    private static byte[] read(InputStream in, int maxBytes, boolean text) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(maxBytes, 16 * 1024));
        byte[] chunk = new byte[16 * 1024];
        while (out.size() < maxBytes) {
            int n = in.read(chunk, 0, Math.min(chunk.length, maxBytes - out.size()));
            if (n < 0) break;
            out.write(chunk, 0, n);
            if (text && hasZero(chunk, n)) break;
        }
        return out.toByteArray();
    }

    /** Playlists and pages never hold a zero byte; a video file has one in its first four. */
    private static boolean hasZero(byte[] chunk, int length) {
        for (int i = 0; i < length; i++) if (chunk[i] == 0) return true;
        return false;
    }
}
