package dev.slop.duckweed.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class GlyphsTest {
    @Test
    fun everyDesktopLabelFindsItsProviderMark() {
        assertEquals(R.drawable.ic_agent_claude, Glyphs.agent("Claude Code"))
        assertEquals(R.drawable.ic_agent_codex, Glyphs.agent("Codex"))
        assertEquals(R.drawable.ic_agent_cursor, Glyphs.agent("Cursor Agent"))
        assertEquals(R.drawable.ic_agent_grok, Glyphs.agent("Grok Build"))
        assertEquals(R.drawable.ic_agent_opencode, Glyphs.agent("OpenCode"))
        assertEquals(R.drawable.ic_agent_antigravity, Glyphs.agent("Antigravity"))
    }

    @Test
    fun claudexKeepsItsOwnMarkEvenThoughItReportsCodex() {
        assertEquals(R.drawable.ic_agent_claudex, Glyphs.agent("Claudex", "codex"))
    }

    @Test
    fun theProtocolIdCoversALabelThePhoneDoesNotKnow() {
        assertEquals(R.drawable.ic_agent_claude, Glyphs.agent("My wrapper", "claude"))
    }

    @Test
    fun agesUseTheShortFormOfTheDesktopSidebar() {
        val now = 1_000_000_000L
        assertEquals("now", shortAge(now - 59_000, now))
        assertEquals("now", shortAge(now + 5_000, now))
        assertEquals("5m", shortAge(now - 5 * 60_000, now))
        assertEquals("3h", shortAge(now - 3 * 3_600_000, now))
        assertEquals("2d", shortAge(now - 49 * 3_600_000, now))
    }

    @Test
    fun plainShellsHaveNoProviderMark() {
        assertNull(Glyphs.agent(null, null))
        assertNull(Glyphs.agent("PowerShell"))
    }
}
