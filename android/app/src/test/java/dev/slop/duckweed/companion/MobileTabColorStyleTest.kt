package dev.slop.duckweed.companion

import org.junit.Assert.assertEquals
import org.junit.Test

class MobileTabColorStyleTest {
    @Test
    fun projectTintKeepsTheDarkSurfaceLegible() {
        val surface = 0xff161b17.toInt()
        val moss = 0xff7be05a.toInt()

        assertEquals(0xff21301e.toInt(), MobileTabColorStyle.fillColor(surface, moss))
    }

    @Test
    fun cardsWithoutATabColorKeepTheNeutralSurface() {
        val surface = 0xff161b17.toInt()

        assertEquals(surface, MobileTabColorStyle.fillColor(surface, null))
    }
}
