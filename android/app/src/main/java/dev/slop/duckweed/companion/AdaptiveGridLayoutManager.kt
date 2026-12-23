package dev.slop.duckweed.companion

import android.content.Context
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView

/**
 * A grid that fits as many columns as its width allows.
 *
 * The count is settled before children are placed. Changing it from a layout
 * listener is too late: the first pass has already drawn a single column, and
 * the relayout requested during that pass is dropped until something else
 * triggers one.
 */
class AdaptiveGridLayoutManager(
    context: Context,
    private val minCellWidthDp: Int,
) : GridLayoutManager(context, 1) {
    private val metrics = context.resources.displayMetrics
    private val fontScale = context.resources.configuration.fontScale

    override fun onLayoutChildren(recycler: RecyclerView.Recycler, state: RecyclerView.State) {
        if (width > 0) spanCount = columnsFor(width, minCellWidthDp * metrics.density, fontScale)
        super.onLayoutChildren(recycler, state)
    }

    companion object {
        private const val MAX_COLUMNS = 5

        /** Larger text needs wider cells; smaller text keeps the normal width. */
        fun columnsFor(widthPx: Int, minCellWidthPx: Float, fontScale: Float): Int =
            (widthPx / (minCellWidthPx * fontScale.coerceAtLeast(1f))).toInt().coerceIn(1, MAX_COLUMNS)
    }
}
