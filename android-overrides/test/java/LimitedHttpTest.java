package com.cinehype.stream;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/** Against a server that ignores Range and sends a whole film, as some video servers do. */
public class LimitedHttpTest {
    private static final long FILM = 200L * 1024 * 1024;
    // What the system's own network buffers may take in before the server notices we left.
    private static final long IN_FLIGHT = 16L * 1024 * 1024;

    private ServerSocket server;
    private final AtomicLong sent = new AtomicLong();
    private final CountDownLatch done = new CountDownLatch(1);
    private volatile String status = "200 OK";
    private volatile String range = "";
    private volatile byte filler = 'x';

    @Before
    public void start() throws IOException {
        server = new ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"));
        Thread thread = new Thread(this::serve);
        thread.setDaemon(true);
        thread.start();
    }

    @After
    public void stop() throws IOException {
        server.close();
    }

    private void serve() {
        try (Socket socket = server.accept()) {
            BufferedReader in = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
            for (String line = in.readLine(); line != null && !line.isEmpty(); line = in.readLine()) {
                if (line.startsWith("Range: ")) range = line.substring(7);
            }
            OutputStream out = socket.getOutputStream();
            out.write(("HTTP/1.1 " + status + "\r\nContent-Type: video/mp4\r\nContent-Length: " + FILM + "\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            byte[] piece = new byte[64 * 1024];
            java.util.Arrays.fill(piece, filler);
            while (sent.get() < FILM) {
                out.write(piece);
                sent.addAndGet(piece.length);
            }
        } catch (IOException closedByTheApp) {
            // what the test is about
        } finally {
            done.countDown();
        }
    }

    private LimitedHttp.Answer ask(int maxBytes) throws IOException {
        return LimitedHttp.get("http://127.0.0.1:" + server.getLocalPort() + "/film.mp4",
                Collections.singletonMap("Range", "bytes=0-1023"), 5_000, maxBytes, false);
    }

    @Test
    public void aServerThatIgnoresRangeCannotFillTheMemory() throws Exception {
        LimitedHttp.Answer answer = ask(1024);
        assertEquals("bytes=0-1023", range);
        assertEquals(200, answer.status);
        assertEquals(1024, answer.body.length);
        assertEquals("video/mp4", answer.headers.get("Content-Type"));
        assertTrue("the connection is closed", done.await(5, TimeUnit.SECONDS));
        assertTrue("sent " + sent.get(), sent.get() < IN_FLIGHT);
    }

    @Test
    public void aFilmReadAsAPlaylistIsDroppedAtOnce() throws Exception {
        filler = 0;
        LimitedHttp.Answer answer = LimitedHttp.get("http://127.0.0.1:" + server.getLocalPort() + "/film",
                Collections.emptyMap(), 5_000, 8 * 1024 * 1024, true);
        assertEquals(200, answer.status);
        assertTrue("read " + answer.body.length, answer.body.length <= 16 * 1024);
        assertTrue(done.await(5, TimeUnit.SECONDS));
        assertTrue("sent " + sent.get(), sent.get() < IN_FLIGHT);
    }

    @Test
    public void aLongPlaylistIsReadUpToItsLimit() throws Exception {
        LimitedHttp.Answer answer = LimitedHttp.get("http://127.0.0.1:" + server.getLocalPort() + "/list",
                Collections.emptyMap(), 5_000, 1024 * 1024, true);
        assertEquals(1024 * 1024, answer.body.length);
    }

    @Test
    public void anErrorPageIsNotRead() throws Exception {
        status = "404 Not Found";
        LimitedHttp.Answer answer = ask(1024);
        assertEquals(404, answer.status);
        assertArrayEquals(new byte[0], answer.body);
        assertTrue(done.await(5, TimeUnit.SECONDS));
        assertTrue("sent " + sent.get(), sent.get() < IN_FLIGHT);
    }
}
