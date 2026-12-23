package com.cinehype.stream;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/** When a stream opened behind the one playing may take over (streamkit/android/java/StreamHandover.java). */
public class StreamHandoverTest {
    private static final long HOUR = 3_600_000L;
    private static final long UNKNOWN = Long.MIN_VALUE + 1;

    private static int decide(boolean ready, long start, long buffered, long duration, long position, boolean jumped, long waited) {
        return StreamHandover.decide(ready, start, buffered, duration, position, jumped, waited);
    }

    @Test
    public void takesOverOnceItHoldsVideoPastTheViewer() {
        // Opened at 60 s; the viewer has watched on to 63 s meanwhile.
        assertEquals(StreamHandover.WAIT, decide(true, 60_000, 64_000, HOUR, 63_000, false, 3_000));
        assertEquals(StreamHandover.SWAP, decide(true, 60_000, 65_000, HOUR, 63_000, false, 3_000));
        assertEquals(StreamHandover.WAIT, decide(false, 60_000, 90_000, HOUR, 63_000, false, 3_000));
    }

    @Test
    public void nearTheEndTheRestOfTheVideoIsEnough() {
        assertEquals(StreamHandover.SWAP, decide(true, HOUR - 3_000, HOUR, HOUR, HOUR - 1_000, false, 1_000));
    }

    @Test
    public void unknownLengthStillNeedsTheLead() {
        assertEquals(StreamHandover.WAIT, decide(true, 0, 1_500, UNKNOWN, 0, false, 500));
        assertEquals(StreamHandover.SWAP, decide(true, 0, 2_000, UNKNOWN, 0, false, 500));
    }

    @Test
    public void followsTheViewerWhenTheySeekOutsideWhatItHolds() {
        assertEquals(StreamHandover.RESEEK, decide(true, 60_000, 70_000, HOUR, 600_000, true, 2_000));
        assertEquals(StreamHandover.RESEEK, decide(true, 60_000, 70_000, HOUR, 10_000, true, 2_000));
        assertEquals(StreamHandover.SWAP, decide(true, 60_000, 70_000, HOUR, 66_000, true, 2_000));
    }

    @Test
    public void aSlowOpeningIsNotMistakenForASeek() {
        // Eight seconds in and nothing loaded yet: opening it again would only start the wait over.
        assertEquals(StreamHandover.WAIT, decide(false, 60_000, 60_000, UNKNOWN, 68_000, false, 8_000));
    }

    @Test
    public void givesUpInTheEnd() {
        assertEquals(StreamHandover.GIVE_UP, decide(false, 60_000, 60_000, UNKNOWN, 80_000, false, StreamHandover.TIMEOUT_MS));
    }
}
