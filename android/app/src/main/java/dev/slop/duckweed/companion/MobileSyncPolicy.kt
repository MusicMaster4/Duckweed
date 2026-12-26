package dev.slop.duckweed.companion

/** Pure cross-device rules shared by storage and UI code. */
object MobileSyncPolicy {
    /** Desktop clocks are independent. Compare each response to its own baseline. */
    fun refreshedPairIds(baselines: Map<String, Long>, snapshots: List<WorkspaceSnapshot>): Set<String> =
        snapshots.filter { snapshot ->
            baselines[snapshot.pairId]?.let { snapshot.updatedAt > it } == true
        }.mapTo(mutableSetOf()) { it.pairId }

    fun nextDeliveryState(current: String?, incoming: String): String {
        val progress = listOf("sending", "sent", "received", "delivered")
        if (current == "delivered" || (current == "received" && incoming == "failed")) return current
        return if (incoming in progress && current in progress &&
            progress.indexOf(current) > progress.indexOf(incoming)) current!! else incoming
    }

    /** A refusal or failure that arrived meanwhile must stay visible for a retry. */
    fun canSettle(message: CompletionRecord?): Boolean =
        message?.kind == "user" && !message.rejectedByDesktop &&
            (message.deliveryState == "sent" || message.deliveryState == "received")

    fun readBoundary(terminal: RemoteTerminal): Long? =
        terminal.readCompletionSeq ?: terminal.completionSeq.takeIf {
            terminal.unreadOnDesktop == false && it > 0L
        }

    fun isCompletionAlreadyRead(
        completionSeq: Long?,
        readCompletionSeq: Long?,
        sentAt: Long,
        readAt: Long,
    ): Boolean = if (completionSeq != null && readCompletionSeq != null) {
        completionSeq <= readCompletionSeq
    } else {
        sentAt <= readAt
    }

    fun isNotificationPending(notifiedAt: Long?, readAt: Long?): Boolean =
        notifiedAt == null && readAt == null

    fun isDesktopOnline(updatedAt: Long?, now: Long, freshnessMs: Long): Boolean =
        updatedAt != null && now >= updatedAt && now - updatedAt <= freshnessMs

    fun isSyncedMessageUnread(
        unreadOnDesktop: Boolean?,
        latestAssistantMessage: Boolean,
        sentAt: Long,
        mobileReadAt: Long,
        completionSeq: Long? = null,
        readCompletionSeq: Long? = null,
    ): Boolean = unreadOnDesktop == true && latestAssistantMessage &&
        !isCompletionAlreadyRead(completionSeq, readCompletionSeq, sentAt, mobileReadAt)
}
