package com.cinehype.stream;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayDeque;
import org.junit.Test;

public class RendererRecoveryTest {
    @Test
    public void aPageThatKeepsDyingStopsRestarting() {
        ArrayDeque<Long> recent = new ArrayDeque<>();
        assertTrue(RendererRecovery.allowRestart(recent, 1_000));
        assertTrue(RendererRecovery.allowRestart(recent, 5_000));
        assertTrue(RendererRecovery.allowRestart(recent, 9_000));
        assertFalse(RendererRecovery.allowRestart(recent, 12_000));
    }

    @Test
    public void restartsFarApartAreAlwaysAllowed() {
        ArrayDeque<Long> recent = new ArrayDeque<>();
        for (long t = 0; t < 20; t++) assertTrue(RendererRecovery.allowRestart(recent, t * 61_000));
    }
}
