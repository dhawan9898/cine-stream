package com.cinehype.stream;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class SleepTimerTest {
    private static final long MINUTE = 60_000;

    @Test
    public void runsOutAfterItsMinutes() {
        SleepTimer t = new SleepTimer();
        assertFalse(t.isOn());
        assertEquals("", t.label(0));
        t.startMinutes(30, 1_000);
        assertEquals("30 min", t.label(1_000));
        assertEquals("1 min", t.label(1_000 + 30 * MINUTE - 5));
        assertFalse(t.isDue(1_000 + 30 * MINUTE - 1));
        assertTrue(t.isDue(1_000 + 30 * MINUTE));
        assertFalse(t.stopsAtEnd());
    }

    @Test
    public void theSoundFadesOnlyAtTheVeryEnd() {
        SleepTimer t = new SleepTimer();
        assertEquals(1f, t.volume(5), 0f);
        t.startMinutes(15, 0);
        assertEquals(1f, t.volume(14 * MINUTE), 0f);
        assertEquals(0.5f, t.volume(15 * MINUTE - SleepTimer.FADE_MS / 2), 0.001f);
        assertEquals(0f, t.volume(15 * MINUTE + 1), 0f);
    }

    @Test
    public void untilTheEndNeverRunsOutByTime() {
        SleepTimer t = new SleepTimer();
        t.startMinutes(15, 0);
        t.startUntilEnd();
        assertTrue(t.stopsAtEnd());
        assertFalse(t.isDue(Long.MAX_VALUE));
        assertEquals(1f, t.volume(Long.MAX_VALUE), 0f);
        t.cancel();
        assertFalse(t.isOn());
    }
}
