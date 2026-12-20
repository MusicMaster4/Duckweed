package dev.slop.duckweed.companion

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.RecyclerView
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.AsyncListDiffer
import kotlin.math.roundToInt

class TerminalAdapter(
    private val onOpen: (ConversationTarget) -> Unit,
    private val onClose: ((ConversationTarget) -> Unit)? = null,
    private val onPending: (() -> Unit)? = null,
    private val showProject: Boolean = true,
) : RecyclerView.Adapter<TerminalAdapter.Holder>() {
    // Include group edges in the diff. Filtering, closing or adding a thread
    // can change a neighbour's header and corners without changing its data.
    private data class Row(val target: ConversationTarget, val first: Boolean, val last: Boolean, val timer: Boolean)
    private val differ = AsyncListDiffer(this, object : DiffUtil.ItemCallback<Row>() {
        override fun areItemsTheSame(old: Row, new: Row) =
            old.target.pairId == new.target.pairId && old.target.terminal.id == new.target.terminal.id
        override fun areContentsTheSame(old: Row, new: Row) = old == new
    })
    private var submitted: List<ConversationTarget> = emptyList()
    private var inboxTimers = false

    fun submit(next: ProjectRow?, unreadKeys: Set<Pair<String, String>> = emptySet()) {
        submitTargets(next?.let { row ->
            row.project.terminals.sortedByDescending { it.pinned }.map { row.target(it, unreadKeys) }
        }.orEmpty())
    }

    /** [inboxTimers] shows the Inbox countdown pie, like the desktop sidebar does in its Inbox view. */
    fun submitTargets(next: List<ConversationTarget>, inboxTimers: Boolean = this.inboxTimers) {
        if (next == submitted && inboxTimers == this.inboxTimers) return
        submitted = next
        this.inboxTimers = inboxTimers
        differ.submitList(next.mapIndexed { index, target ->
            fun sameProject(other: ConversationTarget?) = other != null &&
                target.pairId == other.pairId && target.projectId == other.projectId
            Row(target, !sameProject(next.getOrNull(index - 1)), !sameProject(next.getOrNull(index + 1)),
                inboxTimers && WorkspaceFilter.inboxCountdown(target))
        })
    }

    fun markRead(pairId: String, terminalId: String) {
        val index = submitted.indexOfFirst {
            it.pairId == pairId && it.terminal.id == terminalId && it.unread
        }
        if (index < 0) return
        submitTargets(submitted.toMutableList().also { it[index] = it[index].copy(unread = false) })
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder = Holder(
        LayoutInflater.from(parent.context).inflate(R.layout.item_terminal, parent, false),
    )

    override fun getItemCount(): Int = differ.currentList.size

    override fun onBindViewHolder(holder: Holder, position: Int) {
        val (target, first, last, timer) = differ.currentList[position]
        val terminal = target.terminal
        val pending = terminal.pendingAction
        val view = holder.itemView
        val accent = MobileTabColorStyle.parse(target.projectColor)
        fun color(id: Int) = ContextCompat.getColor(view.context, id)
        MobileTabColorStyle.apply(view, accent, first, last)
        val params = view.layoutParams as ViewGroup.MarginLayoutParams
        val gap = if (last) (10 * view.resources.displayMetrics.density).roundToInt() else 0
        if (params.bottomMargin != gap) {
            params.bottomMargin = gap
            view.layoutParams = params
        }
        val canOpen = pending == null || pending.kind == PendingMobileAction.CREATE_TERMINAL
        view.alpha = if (canOpen) 1f else .55f
        holder.project.visibility = if (first && showProject) View.VISIBLE else View.GONE
        holder.project.text = target.projectName
        val icon = ContextCompat.getDrawable(view.context, MobileTabColorStyle.icon(target.projectIcon))?.mutate()
        icon?.setTint(accent ?: color(R.color.duckweed_accent))
        holder.project.setCompoundDrawablesRelativeWithIntrinsicBounds(icon, null, null, null)

        val active = target.desktopOnline && pending == null && terminal.status == "working"
        holder.title.text = terminal.title.ifBlank { terminal.agent ?: terminal.shell }
        holder.title.setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, if (terminal.pinned) R.drawable.ic_pinned else 0, 0)
        holder.title.setTextColor(color(if (target.unread) R.color.duckweed_unread else R.color.duckweed_text))
        holder.title.running = active && !target.unread
        holder.context.text = listOfNotNull(terminal.agent ?: terminal.shell, terminal.model,
            "Scheduled".takeIf { !terminal.scheduled.isNullOrBlank() })
            .distinct().joinToString(" \u00b7 ")
        val needsAction = WorkspaceFilter.needsAction(terminal)
        val backgroundWait = target.desktopOnline && pending == null && WorkspaceFilter.backgroundWait(terminal)
        val preview = when {
            pending?.kind == PendingMobileAction.CREATE_TERMINAL -> "Start typing while the desktop opens this thread."
            terminal.permission != null -> terminal.permission.title
            target.unread || needsAction || terminal.inbox == true ->
                terminal.conversation.lastOrNull { it.role == "assistant" }?.text?.take(180)?.replace(whitespace, " ")
            else -> null
        }
        holder.preview.text = preview
        holder.preview.visibility = if (preview.isNullOrBlank()) View.GONE else View.VISIBLE
        holder.status.text = when {
            pending != null -> when (pending.kind) {
                PendingMobileAction.CREATE_TERMINAL -> "Opening"
                PendingMobileAction.CLOSE_TERMINAL -> "Closing"
                else -> "Updating"
            }
            !target.desktopOnline -> "Offline"
            terminal.status == "error" -> "Error"
            needsAction -> "Needs you"
            terminal.status == "starting" -> "Opening"
            active -> "Running"
            backgroundWait -> "Background work"
            terminal.status == "exited" -> "Closed"
            else -> ""
        }
        holder.status.setTextColor(color(when {
            !target.desktopOnline || pending != null -> R.color.duckweed_text_dim
            terminal.status == "error" -> R.color.duckweed_error
            needsAction || backgroundWait -> R.color.duckweed_attention
            else -> R.color.duckweed_text_dim
        }))
        val countdown = timer && target.desktopOnline && pending == null
        holder.timer.visibility = if (countdown) View.VISIBLE else View.GONE
        if (countdown) holder.timer.bind(terminal.inboxReviewUntil, terminal.inboxReviewSpanMs, accent)
        val waitIcon = backgroundWait && terminal.status != "error" && !needsAction
        holder.status.setCompoundDrawablesRelativeWithIntrinsicBounds(
            if (waitIcon) R.drawable.ic_background_wait else 0, 0, 0, 0,
        )
        view.setOnClickListener { if (canOpen) onOpen(target) else onPending?.invoke() }
        view.setOnLongClickListener {
            if (pending == null) onClose?.invoke(target) else onPending?.invoke()
            pending != null || onClose != null
        }
        view.contentDescription = listOfNotNull(
            "Unread".takeIf { target.unread }, "Pinned".takeIf { terminal.pinned }, holder.title.text,
            target.projectName, holder.context.text,
            if (waitIcon) "Waiting for background work" else holder.status.text,
            holder.timer.contentDescription?.toString()?.takeIf { countdown }, preview,
        ).filter { it.isNotBlank() }.joinToString(", ")
    }

    class Holder(view: View) : RecyclerView.ViewHolder(view) {
        val project: TextView = view.findViewById(R.id.thread_project)
        val context: TextView = view.findViewById(R.id.terminal_context)
        val status: TextView = view.findViewById(R.id.terminal_status)
        val title: ThreadTitleView = view.findViewById(R.id.terminal_title)
        val preview: TextView = view.findViewById(R.id.terminal_model)
        val timer: InboxTimerView = view.findViewById(R.id.terminal_inbox_timer)
    }

    private companion object {
        val whitespace = Regex("\\s+")
    }
}
