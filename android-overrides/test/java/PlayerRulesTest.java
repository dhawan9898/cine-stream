package com.cinehype.stream;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** JVM unit tests for the player's pure rules. Run in CI by ./gradlew testReleaseUnitTest. */
public class PlayerRulesTest {

    @Test
    public void adRequestsAreRecognisedByUrlShape() {
        assertTrue(PlayerRules.isAdRequest("https://securepubads.g.doubleclick.net/gampad/ads?x=1"));
        assertTrue(PlayerRules.isAdRequest("https://cdn.POPADS.net/pop.js"));
        assertFalse(PlayerRules.isAdRequest("https://cdn.example.com/hls/master.m3u8"));
        assertFalse(PlayerRules.isAdRequest(null));
        assertFalse(PlayerRules.isAdRequest(""));
    }

    @Test
    public void directVideoUrls() {
        assertTrue(PlayerRules.isDirectVideoUrl("https://x.test/a/master.m3u8?token=1"));
        assertTrue(PlayerRules.isDirectVideoUrl("https://x.test/video.MP4"));
        assertTrue(PlayerRules.isDirectVideoUrl("https://x.test/manifest.mpd"));
        assertTrue(PlayerRules.isDirectVideoUrl("https://x.test/hls/abc"));
        assertFalse(PlayerRules.isDirectVideoUrl("https://x.test/embed/123"));
        assertFalse(PlayerRules.isDirectVideoUrl(null));
    }

    @Test
    public void episodeNumbersMatchAcrossFormats() {
        assertTrue(PlayerRules.episodeNumbersMatch("3", "3"));
        assertTrue(PlayerRules.episodeNumbersMatch("3", " 3.0 "));
        assertTrue(PlayerRules.episodeNumbersMatch("Special", "special"));
        assertFalse(PlayerRules.episodeNumbersMatch("3", "4"));
        assertFalse(PlayerRules.episodeNumbersMatch(null, "4"));
    }

    @Test
    public void onlyAnotherEpisodeOrSeasonCountsAsAChange() {
        assertFalse(PlayerRules.otherEpisode("S1:", "3", null, null));
        assertFalse(PlayerRules.otherEpisode("S1:", "3", "S1:", "3.0"));
        assertTrue(PlayerRules.otherEpisode("S1:", "3", null, "4"));
        assertTrue(PlayerRules.otherEpisode("S1:", "1", "S2:", "1"));
    }

    @Test
    public void speedLabels() {
        assertEquals("1x", PlayerRules.formatSpeed(1f));
        assertEquals("2x", PlayerRules.formatSpeed(2f));
        assertEquals("1.25x", PlayerRules.formatSpeed(1.25f));
        assertEquals("0.5x", PlayerRules.formatSpeed(0.5f));
    }

    @Test
    public void trackLabelsLoseReleaseTagsAndIds() {
        assertEquals("English", PlayerRules.cleanTrackLabel("English [AMZN]"));
        assertEquals("Hindi", PlayerRules.cleanTrackLabel("Hindi ([HIDI])"));
        assertNull(PlayerRules.cleanTrackLabel("0:1/8219"));
        assertNull(PlayerRules.cleanTrackLabel("[SDH]"));
        assertNull(PlayerRules.cleanTrackLabel(null));
    }

    @Test
    public void qualityHeightReadsLikeTheWebSide() {
        assertEquals(0, PlayerRules.qualityHeight("Auto"));
        assertEquals(0, PlayerRules.qualityHeight(null));
        assertEquals(1080, PlayerRules.qualityHeight("1080p"));
        assertEquals(720, PlayerRules.qualityHeight("720p HD"));
        assertEquals(2160, PlayerRules.qualityHeight("4K"));
        assertEquals(2160, PlayerRules.qualityHeight("UHD"));
        assertEquals(4320, PlayerRules.qualityHeight("8K"));
        assertEquals(1440, PlayerRules.qualityHeight("2K"));
        assertEquals(1080, PlayerRules.qualityHeight("Full HD"));
        assertEquals(720, PlayerRules.qualityHeight("HD"));
        assertEquals(480, PlayerRules.qualityHeight("SD"));
        assertEquals(0, PlayerRules.qualityHeight("best"));
    }

    @Test
    public void subtitleMimeTypeFollowsTheExtension() {
        assertEquals(PlayerRules.MIME_SUBRIP, PlayerRules.subtitleMimeType("https://x.test/en.srt?sig=1"));
        assertEquals(PlayerRules.MIME_SUBRIP, PlayerRules.subtitleMimeType("https://subs.strem.io/abc"));
        assertEquals(PlayerRules.MIME_SSA, PlayerRules.subtitleMimeType("https://x.test/en.ASS"));
        assertEquals(PlayerRules.MIME_TTML, PlayerRules.subtitleMimeType("https://x.test/en.dfxp"));
        assertEquals(PlayerRules.MIME_VTT, PlayerRules.subtitleMimeType("https://x.test/en.vtt"));
        assertEquals(PlayerRules.MIME_VTT, PlayerRules.subtitleMimeType("https://x.test/subtitle?id=3"));
    }

    @Test
    public void bufferBudgetStaysBetween24And192Mb() {
        int mb = 1024 * 1024;
        assertEquals(24 * mb, BufferBudget.forHeap(0));
        assertEquals(24 * mb, BufferBudget.forHeap(64L * mb));
        assertEquals((int) (256L * mb * 3 / 10), BufferBudget.forHeap(256L * mb));
        assertEquals(192 * mb, BufferBudget.forHeap(4096L * mb));
    }

    @Test
    public void audioVariantsAlreadyInTheFileAreNotListedTwice() {
        java.util.List<String> tracks = java.util.Arrays.asList("Telugu", "English (5.1)");
        assertTrue(PlayerRules.languageCovered("Telugu", tracks));
        assertTrue(PlayerRules.languageCovered("english", tracks));
        assertTrue(PlayerRules.languageCovered("Hindi + Telugu", tracks));
        assertFalse(PlayerRules.languageCovered("Tamil", tracks));
        assertFalse(PlayerRules.languageCovered(null, tracks));
        assertFalse(PlayerRules.languageCovered("Tamil", null));
    }

    @Test
    public void audioTrackLanguageTrustsTheLabelOverAWrongCode() {
        assertEquals("telugu", PlayerRules.trackLanguage("Telugu", "hin"));
        assertEquals("hindi", PlayerRules.trackLanguage("aud-1", "hi"));
        assertEquals("english", PlayerRules.trackLanguage(null, "eng"));
        assertEquals("tamil", PlayerRules.trackLanguage("Tamil 5.1", "und"));
        assertNull(PlayerRules.trackLanguage("Track 1", "und"));
    }

    @Test
    public void startAudioTrackFollowsTheWantedLanguagesInOrder() {
        String[] labels = {"Hindi", "Telugu", "English"};
        String[] codes = {"hin", "hin", "eng"};
        assertEquals(1, PlayerRules.preferredAudioTrack(labels, codes, "te,hi"));
        assertEquals(2, PlayerRules.preferredAudioTrack(labels, codes, "ta,en"));
        assertEquals(0, PlayerRules.preferredAudioTrack(labels, codes, "hi"));
        assertEquals(-1, PlayerRules.preferredAudioTrack(labels, codes, "ml"));
        assertEquals(-1, PlayerRules.preferredAudioTrack(labels, codes, ""));
        assertEquals("Telugu", PlayerRules.audioTrackLabel("Telugu", "hin", 0));
        assertEquals("Track 3", PlayerRules.audioTrackLabel("", "und", 2));
        // The same default code on tracks that name no language is not a language.
        String[] trusted = PlayerRules.trustedCodes(new String[]{"aud-1", "aud-2", "Telugu"}, new String[]{"hin", "hin", "hin"});
        assertNull(trusted[0]);
        assertNull(trusted[1]);
        assertEquals("hin", trusted[2]);
        assertEquals("hin", PlayerRules.trustedCodes(new String[]{"aud-1", "Telugu"}, new String[]{"hin", "tel"})[0]);
    }

    @Test
    public void streamSummarySaysWhatTheStreamCarries() {
        assertEquals("Video: 3 qualities (1080p, 720p, 360p)\nAudio: 2 tracks (Telugu, Hindi)\nSource: vidrock",
                PlayerRules.streamSummary(java.util.Arrays.asList(720, 1080, 360, 720), java.util.Arrays.asList("Telugu", "Hindi"), null, "vidrock"));
        assertEquals("Video: one quality only (720p)\nAudio: one track only (Track 1)",
                PlayerRules.streamSummary(java.util.Arrays.asList(720), java.util.Arrays.asList("Track 1"), null, null));
        assertEquals("Video: quality not reported by the stream\nAudio: no track reported yet",
                PlayerRules.streamSummary(null, null, null, ""));
    }

    @Test
    public void aLoneTrackIsNotGivenALanguageTheSourceContradicts() {
        java.util.List<String> telugu = PlayerRules.languagesNamed("720p | Telugu");
        assertEquals(java.util.Arrays.asList("Telugu"), telugu);
        String[] track = PlayerRules.loneTrack(null, "hin", telugu);
        assertEquals("Track 1", track[0]);
        assertEquals("The source says Telugu, the file says Hindi", track[1]);
        assertEquals("Video: 2 qualities (720p, 480p)\nAudio: one track only. The source says Telugu, the file says Hindi",
                PlayerRules.streamSummary(java.util.Arrays.asList(720, 480), java.util.Arrays.asList(track[0]), track[1], null));
        // They agree, or the source says nothing: the language is named as before.
        assertEquals("Telugu", PlayerRules.loneTrack(null, "tel", telugu)[0]);
        assertNull(PlayerRules.loneTrack(null, "tel", telugu)[1]);
        assertEquals("Hindi", PlayerRules.loneTrack(null, "hin", PlayerRules.languagesNamed("Hindi + Telugu"))[0]);
        assertEquals("Hindi", PlayerRules.loneTrack(null, "hin", PlayerRules.languagesNamed("1080p"))[0]);
        // Only the source says something.
        assertEquals("Track 1", PlayerRules.loneTrack(null, "und", telugu)[0]);
        assertEquals("The source says Telugu", PlayerRules.loneTrack(null, null, telugu)[1]);
    }

    @Test
    public void aQualityIsNamedWithoutALanguageThatIsNoChoice() {
        java.util.List<String> same = java.util.Arrays.asList("720p | Telugu", "480p | Telugu");
        assertEquals("720p", PlayerRules.qualityName("720p | Telugu", same));
        assertEquals("480p", PlayerRules.qualityName("480p | Telugu", same));
        java.util.List<String> mixed = java.util.Arrays.asList("720p | Telugu", "720p | Hindi");
        assertEquals("720p | Hindi", PlayerRules.qualityName("720p | Hindi", mixed));
        assertEquals("1080p", PlayerRules.qualityName("1080p", java.util.Arrays.asList("1080p", "720p")));
        assertEquals("Telugu", PlayerRules.qualityName("Telugu", java.util.Arrays.asList("Telugu")));
        assertEquals("720p", PlayerRules.qualityName("720p (Hindi + Telugu)", java.util.Arrays.asList("720p (Hindi + Telugu)")));
    }
}
