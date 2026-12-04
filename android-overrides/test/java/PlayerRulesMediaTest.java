package com.cinehype.stream;

import static org.junit.Assert.assertEquals;

import androidx.media3.common.MimeTypes;
import org.junit.Test;

/** PlayerRules keeps media3's MIME strings as literals so it stays pure Java; this keeps them in step. */
public class PlayerRulesMediaTest {
    @Test
    public void mimeStringsMatchMedia3() {
        assertEquals(MimeTypes.TEXT_VTT, PlayerRules.MIME_VTT);
        assertEquals(MimeTypes.APPLICATION_SUBRIP, PlayerRules.MIME_SUBRIP);
        assertEquals(MimeTypes.TEXT_SSA, PlayerRules.MIME_SSA);
        assertEquals(MimeTypes.APPLICATION_TTML, PlayerRules.MIME_TTML);
    }
}
