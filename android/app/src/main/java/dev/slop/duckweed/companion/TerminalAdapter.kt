package dev.slop.duckweed.companion

import android.graphics.Typeface
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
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
    private val onProject: ((ConversationTarget) -> Unit)? = null,
    private val onNew: ((ConversationTarget) -> Unit)? = null,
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
        fun dp(value: Int) = (value * view.resources.displayMetrics.density).roundToInt()
        val gap = if (last) dp(8) else 0
        if (params.bottomMargin != gap) {
            params.bottomMargin = gap
            view.layoutParams = params
        }
        val heading = first && showProject
        view.setPadding(view.paddingLeft, if (first && !heading) dp(4) else 0, view.paddingRight, if (last) dp(4) else 0)
        val canOpen = pending == null || pending.kind == PendingMobileAction.CREATE_TERMINAL
        // The header already says that a desktop is offline. Its threads only step back.
        view.alpha = if (canOpen && target.desktopOnline) 1f else .55f
        holder.group.visibility = if (heading) View.VISIBLE else View.GONE
        if (heading) {
            holder.project.text = target.projectName
            holder.project.setGlyphs(view.context.glyph(MobileTabColorStyle.icon(target.projectIcon), 17).apply {
                setTint(accent ?: color(R.color.duckweed_accent))
            })
            holder.project.setOnClickListener { onProject?.invoke(target) }
            holder.add.visibility = if (onNew != null && target.desktopOnline) View.VISIBLE else View.GONE
            holder.add.contentDescription = "New thread in ${target.projectName}"
            holder.add.setOnClickListener { onNew?.invoke(target) }
        }
        val mark = Glyphs.agent(terminal)
        holder.icon.setImageResource(mark ?: R.drawable.ic_terminal)
        holder.icon.imageTintList = if (mark != null) null
            else ContextCompat.getColorStateList(view.context, R.color.duckweed_text_dim)

        val active = target.desktopOnline && pending == null && terminal.status == "working"
        holder.title.text = terminal.title.ifBlank { terminal.agent ?: terminal.shell }
        holder.title.typeface = if (target.unread) unreadFace else readFace
        holder.title.setTextColor(color(if (target.unread) R.color.duckweed_unread else R.color.duckweed_text))
        val scheduled = !terminal.scheduled.isNullOrBlank()
        holder.pinned.visibility = if (terminal.pinned) View.VISIBLE else View.GONE
        holder.scheduled.visibility = if (scheduled) View.VISIBLE else View.GONE
        holder.title.running = active && !target.unread
        val needsAction = WorkspaceFilter.needsAction(terminal)
        val backgroundWait = target.desktopOnline && pending == null && WorkspaceFilter.backgroundWait(terminal)
        val preview = when {
            terminal.permission != null -> terminal.permission.title
            target.unread || needsAction || terminal.inbox == true ->
                terminal.conversation.lastOrNull { it.role == "assistant" }?.text?.take(180)?.replace(whitespace, " ")
            else -> null
        }
        holder.preview.text = preview
        holder.preview.visibility = if (preview.isNullOrBlank()) View.GONE else View.VISIBLE
        val waitIcon = backgroundWait && terminal.status != "error" && !needsAction
        // Only a state that differs from "ready" is worth a word.
        val status = when {
            pending != null -> when (pending.kind) {
                PendingMobileAction.CREATE_TERMINAL -> "Opening"
                PendingMobileAction.CLOSE_TERMINAL -> "Closing"
                else -> "Updating"
            }
            terminal.status == "error" -> "Error"
            needsAction -> "Needs you"
            terminal.status == "starting" -> "Opening"
            active -> "Running"
            terminal.status == "exited" -> "Closed"
            else -> ""
        }
        holder.status.text = status
        holder.status.visibility = if (status.isEmpty() && !waitIcon) View.GONE else View.VISIBLE
        holder.status.setTextColor(color(when {
            pending != null -> R.color.duckweed_text_faint
            terminal.status == "error" -> R.color.duckweed_error
            needsAction -> R.color.duckweed_attention
            active -> R.color.duckweed_accent
            else -> R.color.duckweed_text_faint
        }))
        val countdown = timer && target.desktopOnline && pending == null
        holder.timer.visibility = if (countdown) View.VISIBLE else View.GONE
        if (countdown) holder.timer.bind(terminal.inboxReviewUntil, terminal.inboxReviewSpanMs, accent)
        holder.status.compoundDrawablePadding = if (status.isEmpty()) 0 else dp(6)
        holder.status.setGlyphs(when {
            waitIcon -> view.context.glyph(R.drawable.ic_background_wait, 13)
            status == "Running" -> view.context.stateDot(R.color.duckweed_accent)
            else -> null
        })
        view.setOnClickListener { if (canOpen) onOpen(target) else onPending?.invoke() }
        view.setOnLongClickListener {
            if (pending == null) onClose?.invoke(target) else onPending?.invoke()
            pending != null || onClose != null
        }
        view.contentDescription = listOfNotNull(
            "Unread".takeIf { target.unread }, "Pinned".takeIf { terminal.pinned }, holder.title.text,
            target.projectName, terminal.agent ?: terminal.shell, terminal.model,
            if (waitIcon) "Waiting for background work" else status,
            "Scheduled".takeIf { scheduled }, "Desktop offline".takeIf { !target.desktopOnline },
            holder.timer.contentDescription?.toString()?.takeIf { countdown }, preview,
        ).filter { it.isNotBlank() }.joinToString(", ")
    }

    class Holder(view: View) : RecyclerView.ViewHolder(view) {
        val group: View = view.findViewById(R.id.thread_group)
        val project: TextView = view.findViewById(R.id.thread_project)
        val add: View = view.findViewById(R.id.thread_new)
        val icon: ImageView = view.findViewById(R.id.terminal_icon)
        val status: TextView = view.findViewById(R.id.terminal_status)
        val title: ThreadTitleView = view.findViewById(R.id.terminal_title)
        val preview: TextView = view.findViewById(R.id.terminal_preview)
        val scheduled: View = view.findViewById(R.id.terminal_scheduled)
        val pinned: View = view.findViewById(R.id.terminal_pinned)
        val timer: InboxTimerView = view.findViewById(R.id.terminal_inbox_timer)
    }

    private companion object {
        val whitespace = Regex("\\s+")
        val readFace: Typeface = Typeface.create("sans-serif", Typeface.NORMAL)
        val unreadFace: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    }
}
