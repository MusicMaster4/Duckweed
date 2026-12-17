package dev.slop.duckweed.companion

import org.junit.Assert.*
import org.junit.Test

class LocalInboxPolicyTest {
    private val terminal = RemoteTerminal("t", "Thread", "sh", "Codex", null, "idle", completionSeq = 4)
    private val mark = LocalInboxMark("p", "t", at = 1_000, completionSeq = 4)

    @Test fun phoneUnreadWaitsForTheDesktopThenFollowsItsReads() {
        val read = terminal.copy(unreadOnDesktop = false)
        assertTrue(LocalInboxPolicy.keepUnread(mark, read, 1_000 + LocalInboxPolicy.CONFIRM_MS - 1))
        assertTrue(LocalInboxPolicy.keepUnread(mark, read.copy(unreadOnDesktop = true), 1_000_000))
        assertFalse(LocalInboxPolicy.keepUnread(mark, read, 1_000 + LocalInboxPolicy.CONFIRM_MS))
        assertFalse(LocalInboxPolicy.keepUnread(mark, null, 1_000))
    }

    @Test fun settledThreadLeavesTheInboxUntilTheDesktopAgreesOrANewReplyArrives() {
        val inbox = terminal.copy(inbox = true)
        assertTrue(LocalInboxPolicy.keepSettled(mark, inbox, 2_000))
        assertEquals(false, LocalInboxPolicy.applySettled(inbox, mark).inbox)
        assertFalse(LocalInboxPolicy.keepSettled(mark, inbox.copy(completionSeq = 5), 2_000))
        assertFalse(LocalInboxPolicy.keepSettled(mark, inbox.copy(inbox = false), 2_000))
        assertFalse(LocalInboxPolicy.keepSettled(mark, inbox, 1_000 + LocalInboxPolicy.CONFIRM_MS))
        assertEquals(true, LocalInboxPolicy.applySettled(inbox, null).inbox)
    }

    @Test fun marksSurviveARestart() {
        val decoded = LocalInboxPolicy.decode(LocalInboxPolicy.encode(listOf(mark)))
        assertEquals(listOf(mark), decoded)
        assertTrue(LocalInboxPolicy.decode("not json").isEmpty())
        assertTrue(LocalInboxPolicy.decode(null).isEmpty())
    }
}
