package dev.slop.duckweed.companion

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.recyclerview.widget.RecyclerView
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.AsyncListDiffer
import androidx.core.content.ContextCompat

data class ProjectRow(
    val pairId: String,
    val project: RemoteProject,
    val desktopOnline: Boolean = true,
)

class ProjectAdapter(
    private val onOpen: (ProjectRow) -> Unit,
) : RecyclerView.Adapter<ProjectAdapter.Holder>() {
    private val differ = AsyncListDiffer(this, object : DiffUtil.ItemCallback<ProjectRow>() {
        override fun areItemsTheSame(old: ProjectRow, new: ProjectRow) = old.pairId == new.pairId && old.project.id == new.project.id
        override fun areContentsTheSame(old: ProjectRow, new: ProjectRow) = old == new
    })
    private val projects: List<ProjectRow> get() = differ.currentList
    private var submitted: List<ProjectRow> = emptyList()
    fun submit(next: List<ProjectRow>) {
        if (next == submitted) return
        submitted = next
        differ.submitList(next)
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder = Holder(
        LayoutInflater.from(parent.context).inflate(R.layout.item_project, parent, false),
    )

    override fun getItemCount(): Int = projects.size

    override fun onBindViewHolder(holder: Holder, position: Int) {
        val row = projects[position]
        val project = row.project
        val context = holder.itemView.context
        val missing = project.available == false
        val accent = MobileTabColorStyle.parse(project.color).takeUnless { missing }
        holder.mark.bind(accent, project.icon, missing)
        holder.itemView.alpha = if (row.desktopOnline) 1f else .55f
        holder.pinned.visibility = if (project.pinned) View.VISIBLE else View.GONE
        val working = row.desktopOnline && project.terminals.any { it.status == "working" || it.status == "starting" }
        val waiting = project.terminals.any { it.permission != null || it.status == "waiting" || it.status == "error" }
        holder.name.text = project.name
        holder.name.running = working && !missing
        val threads = threadCount(project.terminals.size).takeIf { project.terminals.isNotEmpty() }
        holder.status.text = when {
            missing -> "Unavailable"
            waiting -> "Needs you"
            working -> "Running"
            else -> threads.orEmpty()
        }
        holder.status.setTextColor(ContextCompat.getColor(context, when {
            missing -> R.color.duckweed_text_faint
            waiting -> R.color.duckweed_attention
            working -> R.color.duckweed_accent
            else -> R.color.duckweed_text_faint
        }))
        holder.itemView.contentDescription = listOfNotNull(
            "Pinned project".takeIf { project.pinned }, project.name, project.path, project.branch, threads,
            holder.status.text.takeIf { it != threads }, "Desktop offline".takeIf { !row.desktopOnline },
        ).filter { it.isNotBlank() }.joinToString(", ")
        holder.itemView.setOnClickListener { onOpen(row) }
    }

    class Holder(view: View) : RecyclerView.ViewHolder(view) {
        val mark: ProjectFolderView = view.findViewById(R.id.project_mark)
        val name: ThreadTitleView = view.findViewById(R.id.project_name)
        val pinned: View = view.findViewById(R.id.project_pinned)
        val status: TextView = view.findViewById(R.id.project_status)
    }
}

/** "5m", "3h", "2d": the ages of the desktop sidebar. */
internal fun shortAge(at: Long, now: Long = System.currentTimeMillis()): String {
    val minutes = ((now - at) / 60_000L).coerceAtLeast(0)
    return when {
        minutes < 1 -> "now"
        minutes < 60 -> "${minutes}m"
        minutes < 1_440 -> "${minutes / 60}h"
        else -> "${minutes / 1_440}d"
    }
}

internal fun threadCount(count: Int) = if (count == 1) "1 thread" else "$count threads"
