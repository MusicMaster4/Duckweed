package dev.slop.duckweed.companion

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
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
        MobileTabColorStyle.apply(holder.itemView, accent)
        holder.mark.setImageResource(MobileTabColorStyle.icon(project.icon))
        holder.mark.setColorFilter(accent ?: ContextCompat.getColor(context,
            if (missing) R.color.duckweed_text_faint else R.color.duckweed_accent))
        val working = row.desktopOnline && project.terminals.any { it.status == "working" || it.status == "starting" }
        val waiting = project.terminals.any { it.permission != null || it.status == "waiting" || it.status == "error" }
        holder.name.text = project.name
        holder.name.running = working && !missing
        holder.path.text = project.path
        holder.meta.text = listOfNotNull(threadCount(project.terminals.size), project.branch).joinToString("  \u00b7  ")
        holder.status.setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, if (project.pinned) R.drawable.ic_pinned else 0, 0)
        holder.status.text = when {
            missing -> "Unavailable"
            !row.desktopOnline -> "Offline"
            waiting -> "Needs you"
            working -> "Running"
            else -> ""
        }
        holder.status.setTextColor(ContextCompat.getColor(context, when {
            missing || !row.desktopOnline -> R.color.duckweed_text_dim
            waiting -> R.color.duckweed_attention
            else -> R.color.duckweed_accent
        }))
        holder.itemView.contentDescription = listOfNotNull(
            "Pinned project".takeIf { project.pinned }, project.name, project.path, holder.meta.text, holder.status.text
        ).filter { it.isNotBlank() }.joinToString(", ")
        holder.itemView.setOnClickListener { onOpen(row) }
    }

    class Holder(view: View) : RecyclerView.ViewHolder(view) {
        val mark: ImageView = view.findViewById(R.id.project_mark)
        val name: ThreadTitleView = view.findViewById(R.id.project_name)
        val path: TextView = view.findViewById(R.id.project_path_hint)
        val meta: TextView = view.findViewById(R.id.project_meta)
        val status: TextView = view.findViewById(R.id.project_status)
    }
}

internal fun threadCount(count: Int) = if (count == 1) "1 thread" else "$count threads"
