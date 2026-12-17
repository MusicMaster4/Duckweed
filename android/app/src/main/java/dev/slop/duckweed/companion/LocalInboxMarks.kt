package dev.slop.duckweed.companion

import org.json.JSONArray
import org.json.JSONObject

/** A Settle or Mark as unread made on the phone, kept until the desktop reflects it. */
data class LocalInboxMark(
    val pairId: String,
    val terminalId: String,
    val at: Long,
    val completionSeq: Long,
) {
    val key: Pair<String, String> get() = pairId to terminalId
}

/**
 * Show phone Inbox actions right away. The desktop picks the command up on its
 * next relay poll, so the workspace that arrives in between still shows the
 * old state. Both marks give the desktop a short window to confirm.
 */
object LocalInboxPolicy {
    const val CONFIRM_MS = 20_000L

    /**
     * A thread marked unread on the phone stays unread until it is opened, or
     * until the desktop confirmed the mark and later reports it as read.
     */
    fun keepUnread(mark: LocalInboxMark, terminal: RemoteTerminal?, now: Long): Boolean =
        terminal != null && (now - mark.at < CONFIRM_MS || terminal.unreadOnDesktop != false)

    /** A settled thread leaves the Inbox unless a newer completion arrives. */
    fun keepSettled(mark: LocalInboxMark, terminal: RemoteTerminal?, now: Long): Boolean =
        terminal != null && now - mark.at < CONFIRM_MS && terminal.completionSeq <= mark.completionSeq &&
            terminal.inbox != false

    fun applySettled(terminal: RemoteTerminal, settled: LocalInboxMark?): RemoteTerminal =
        if (settled != null && settled.terminalId == terminal.id && terminal.inbox != false) {
            terminal.copy(inbox = false)
        } else terminal

    fun encode(marks: Collection<LocalInboxMark>): String = JSONArray().apply {
        marks.forEach {
            put(JSONObject().put("pairId", it.pairId).put("terminalId", it.terminalId)
                .put("at", it.at).put("completionSeq", it.completionSeq))
        }
    }.toString()

    fun decode(value: String?): List<LocalInboxMark> = runCatching {
        val rows = JSONArray(value ?: return emptyList())
        (0 until rows.length()).mapNotNull { index ->
            val row = rows.optJSONObject(index) ?: return@mapNotNull null
            val pairId = row.optString("pairId").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val terminalId = row.optString("terminalId").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            LocalInboxMark(pairId, terminalId, row.optLong("at"), row.optLong("completionSeq"))
        }
    }.getOrDefault(emptyList())
}
