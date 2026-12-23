package dev.slop.duckweed.companion

import org.junit.Assert.assertEquals
import org.junit.Test

class AdaptiveGridLayoutManagerTest {
    private fun columns(widthDp: Int, fontScale: Float = 1f, density: Float = 2.75f) =
        AdaptiveGridLayoutManager.columnsFor((widthDp * density).toInt(), 154 * density, fontScale)

    @Test fun phonesShowTwoColumns() {
        listOf(328, 360, 380, 412).forEach { assertEquals(2, columns(it)) }
    }

    @Test fun narrowScreensAndLargeTextFallBackToOneColumn() {
        assertEquals(1, columns(280))
        assertEquals(1, columns(380, fontScale = 1.5f))
        assertEquals(1, columns(40))
    }

    @Test fun smallTextKeepsTheNormalCellWidth() {
        assertEquals(columns(380), columns(380, fontScale = 0.85f))
    }

    @Test fun wideScreensStopAtFiveColumns() {
        assertEquals(4, columns(700))
        assertEquals(5, columns(1600))
    }
}
