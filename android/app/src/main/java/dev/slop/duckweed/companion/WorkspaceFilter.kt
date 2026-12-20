package dev.slop.duckweed.companion

import java.util.Locale

enum class ConversationFilter(val label: String) {
    ALL("All"), RUNNING("Running"), INBOX("Inbox"), SCHEDULED("Scheduled"),
    NEEDS_YOU("Needs you"), UNREAD("Unread");

    companion object {
        fun restore(name: String?) = values().firstOrNull { it.name == name } ?: ALL
    }
}

object WorkspaceFilter {
    private val whitespace = Regex("\\s+")

    private fun matches(query: String, values: List<String?>): Boolean {
        if (query.isBlank()) return true
        val terms = query.trim().lowercase(Locale.ROOT).split(whitespace)
        val haystack = values.filterNotNull().joinToString(" ").lowercase(Locale.ROOT)
        return terms.all(haystack::contains)
    }

    fun project(row: ProjectRow, query: String): Boolean = query.isBlank() || matches(query,
        listOf(row.project.name, row.project.path, row.project.branch) +
            row.project.terminals.flatMap { listOf(it.title, it.agent, it.model) })

    fun needsAction(terminal: RemoteTerminal) =
        terminal.permission != null || terminal.status == "waiting" || terminal.status == "error"

    // The reply is ready but a background process the agent started still runs.
    fun backgroundWait(terminal: RemoteTerminal) = terminal.backgroundWait && terminal.status == "idle"

    // Like the desktop, a background wait counts as Running unless the desktop
    // setting sends it to the Inbox, which the desktop reports as `inbox`.
    fun running(terminal: RemoteTerminal) = terminal.status == "working" || terminal.status == "starting" ||
        (backgroundWait(terminal) && terminal.inbox != true)

    // Completion messages can arrive before the next workspace. New unread
    // work still belongs in Inbox, unless the agent already resumed on its own.
    fun inInbox(target: ConversationTarget) = needsAction(target.terminal) ||
        (!running(target.terminal) && (target.unread || target.terminal.inbox == true))

    // The desktop sidebar offers Settle on read or unread Inbox items that do
    // not wait for an answer or for background work.
    fun canSettle(target: ConversationTarget) = inInbox(target) && !needsAction(target.terminal) &&
        !backgroundWait(target.terminal)

    // A read Inbox thread drains a countdown until it leaves the Inbox. Unread,
    // waiting, failed and background-wait threads stay until they are handled.
    fun inboxCountdown(target: ConversationTarget) = inInbox(target) && !target.unread &&
        target.terminal.status == "idle" && !target.terminal.backgroundWait && target.terminal.inboxReviewSpanMs > 0

    // Marked unread by hand on the phone or on the desktop.
    fun markedUnread(target: ConversationTarget) = target.markedUnread || target.terminal.markedUnread

    fun canMarkUnread(target: ConversationTarget) = !target.unread && !running(target.terminal)

    // Snapshot order at send, re-check membership at delivery. A new
    // completion during the network request must not take focus. Like the
    // desktop, advance only to threads never opened: read threads and threads
    // marked unread by hand are skipped, and with none left the reply closes.
    fun nextInbox(
        items: List<ConversationTarget>,
        current: ConversationTarget,
        order: List<Pair<String, String>> = items.map { it.pairId to it.terminal.id },
    ): ConversationTarget? {
        val start = order.indexOf(current.pairId to current.terminal.id)
        if (start == -1) return null
        val visible = items.associateBy { it.pairId to it.terminal.id }
        for (step in 1 until order.size) {
            val key = order[(start + step) % order.size]
            val candidate = visible[key] ?: continue
            if (candidate.terminal.pendingAction != null || !inInbox(candidate)) continue
            if (candidate.unread && !markedUnread(candidate)) return candidate
        }
        return null
    }

    fun conversation(target: ConversationTarget, query: String, filter: ConversationFilter): Boolean {
        val terminal = target.terminal
        val visible = when (filter) {
            ConversationFilter.ALL -> true
            ConversationFilter.RUNNING -> running(terminal)
            ConversationFilter.INBOX -> inInbox(target)
            ConversationFilter.SCHEDULED -> !terminal.scheduled.isNullOrBlank()
            ConversationFilter.NEEDS_YOU -> needsAction(terminal)
            ConversationFilter.UNREAD -> target.unread
        }
        return visible && (query.isBlank() || matches(query, listOf(
            target.projectName, target.projectPath, target.projectBranch,
            terminal.title, terminal.agent, terminal.model, terminal.shell,
        )))
    }
}

internal fun ProjectRow.target(
    terminal: RemoteTerminal,
    unreadKeys: Set<Pair<String, String>>,
    markedKeys: Set<Pair<String, String>> = emptySet(),
) = ConversationTarget(
    pairId, project.id, project.name, project.color, terminal,
    (pairId to terminal.id) in unreadKeys, desktopOnline,
    projectIcon = project.icon, projectPath = project.path, projectBranch = project.branch,
    markedUnread = (pairId to terminal.id) in markedKeys,
)
