package com.cinehype.stream;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import org.junit.Test;

/** The download queue's rules (streamkit/android/java/DownloadRules.java). */
public class DownloadRulesTest {
    private static List<String> ids(String... ids) {
        return Arrays.asList(ids);
    }

    private static final java.util.Set<String> NONE = Collections.emptySet();

    @Test
    public void keepsTheSavedOrderAndAddsNewDownloadsAtTheEnd() {
        assertEquals(ids("c", "a", "d"), DownloadRules.order(ids("c", "b", "a"), ids("a", "c", "d")));
        assertEquals(ids("d", "c", "a"), DownloadRules.toFront(ids("c", "a", "d"), "d"));
        assertEquals(ids("c", "a"), DownloadRules.toFront(ids("c", "a"), "gone"));
    }

    @Test
    public void runsTwoInQueueOrderAndHoldsTheRest() {
        Map<String, Integer> plan = DownloadRules.plan(ids("a", "b", "c"), NONE, false, false);
        assertEquals(DownloadRules.RUN, (int) plan.get("a"));
        assertEquals(DownloadRules.RUN, (int) plan.get("b"));
        assertEquals(DownloadRules.WAIT_TURN, (int) plan.get("c"));
    }

    @Test
    public void aPausedDownloadGivesUpItsPlace() {
        Map<String, Integer> plan = DownloadRules.plan(ids("a", "b", "c"), new HashSet<>(ids("a")), false, false);
        assertEquals(DownloadRules.PAUSED, (int) plan.get("a"));
        assertEquals(DownloadRules.RUN, (int) plan.get("c"));
    }

    @Test
    public void stopsAllAtTheLimitOrWhenThePhoneIsFull() {
        assertEquals(DownloadRules.LIMIT, (int) DownloadRules.plan(ids("a"), NONE, true, false).get("a"));
        assertEquals(DownloadRules.NO_SPACE, (int) DownloadRules.plan(ids("a"), NONE, true, true).get("a"));
    }

    @Test
    public void estimatesSizeAndRefusesWhatDoesNotFit() {
        // 8 Mbit/s for 100 seconds.
        assertEquals(100_000_000L, DownloadRules.estimateBytes(8_000_000L, 100_000_000L));
        assertEquals(-1L, DownloadRules.estimateBytes(-1, 100));
        long reserve = DownloadRules.SPACE_RESERVE;
        assertTrue(DownloadRules.fits(100, reserve + 100));
        assertFalse(DownloadRules.fits(101, reserve + 100));
        assertFalse(DownloadRules.fits(-1, reserve + DownloadRules.UNKNOWN_SIZE - 1));
    }
}
