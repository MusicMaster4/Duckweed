package dev.slop.duckweed.companion

import org.junit.Assert.*
import org.junit.Test

class WorkspaceFilterTest {
    private val terminal = RemoteTerminal("t", "Terminal", "PowerShell", "Codex", "Fast", "waiting")
    private val target = ConversationTarget("p", "tab", "Duckweed mobile", null, terminal, unread = true)

    @Test fun searchCombinesTermsAcrossTabAndAgentMetadata() {
        assertTrue(WorkspaceFilter.conversation(target, "mobile codex", ConversationFilter.ALL))
        assertFalse(WorkspaceFilter.conversation(target, "other", ConversationFilter.ALL))
        assertTrue(WorkspaceFilter.conversation(target, "", ConversationFilter.NEEDS_YOU))
        assertTrue(WorkspaceFilter.conversation(target, "", ConversationFilter.UNREAD))
        assertFalse(WorkspaceFilter.conversation(target.copy(unread = false), "", ConversationFilter.UNREAD))
        assertFalse(WorkspaceFilter.conversation(target.copy(terminal = terminal.copy(status = "idle")), "", ConversationFilter.NEEDS_YOU))
    }

    @Test fun inboxKeepsReadGraceAndAcceptsCompletionBeforeAWorkspaceUpdate() {
        val idle = terminal.copy(status = "idle")
        val read = target.copy(unread = false, terminal = idle)
        assertFalse(WorkspaceFilter.inInbox(read))
        assertTrue(WorkspaceFilter.inInbox(read.copy(terminal = idle.copy(inbox = true))))
        assertTrue(WorkspaceFilter.inInbox(target.copy(terminal = idle.copy(inbox = false))))
        assertTrue(WorkspaceFilter.inInbox(read.copy(terminal = idle.copy(status = "error"))))
        assertTrue(WorkspaceFilter.inInbox(read.copy(terminal = terminal)))
        assertTrue(WorkspaceFilter.inInbox(read.copy(terminal = idle.copy(
            permission = RemotePermission("approval", "Approve", null, null, emptyList()),
        ))))
    }

    @Test fun agentThatResumesOnItsOwnMovesFromInboxToRunning() {
        val working = target.copy(terminal = terminal.copy(status = "working", inbox = true))
        assertFalse(WorkspaceFilter.inInbox(working))
        assertFalse(WorkspaceFilter.inInbox(working.copy(terminal = working.terminal.copy(status = "starting"))))
        assertTrue(WorkspaceFilter.conversation(working, "", ConversationFilter.RUNNING))
        assertTrue(WorkspaceFilter.inInbox(working.copy(terminal = working.terminal.copy(status = "idle"))))
    }

    @Test fun backgroundWorkStaysInRunningUnlessTheDesktopSendsItToTheInbox() {
        val waiting = target.copy(terminal = terminal.copy(status = "idle", backgroundWait = true, inbox = false))
        assertTrue(WorkspaceFilter.backgroundWait(waiting.terminal))
        assertTrue(WorkspaceFilter.conversation(waiting, "", ConversationFilter.RUNNING))
        assertFalse(WorkspaceFilter.inInbox(waiting))
        val inbox = waiting.copy(terminal = waiting.terminal.copy(inbox = true))
        assertFalse(WorkspaceFilter.running(inbox.terminal))
        assertTrue(WorkspaceFilter.inInbox(inbox))
        assertFalse(WorkspaceFilter.canSettle(inbox))
        // A new turn or an exit ends the background wait marker.
        assertFalse(WorkspaceFilter.backgroundWait(waiting.terminal.copy(status = "exited")))
    }

    @Test fun settleAndMarkUnreadFollowTheDesktopSidebar() {
        val idle = terminal.copy(status = "idle", inbox = true)
        val read = target.copy(unread = false, terminal = idle)
        assertTrue(WorkspaceFilter.canSettle(read))
        assertTrue(WorkspaceFilter.canSettle(read.copy(unread = true)))
        assertFalse(WorkspaceFilter.canSettle(read.copy(terminal = idle.copy(inbox = false))))
        assertFalse(WorkspaceFilter.canSettle(read.copy(terminal = idle.copy(status = "waiting"))))
        assertTrue(WorkspaceFilter.canMarkUnread(read))
        assertFalse(WorkspaceFilter.canMarkUnread(read.copy(unread = true)))
        assertFalse(WorkspaceFilter.canMarkUnread(read.copy(terminal = idle.copy(status = "working"))))
    }

    @Test fun searchCombinesFolderBranchAliasAndProviderWithStatusFilters() {
        val running = target.copy(projectPath = "C:/tools/lake", projectBranch = "feature/notifications",
            terminal = terminal.copy(status = "starting", scheduled = """{"at":10}"""))
        assertTrue(WorkspaceFilter.conversation(running, "mobile lake notif Codex", ConversationFilter.RUNNING))
        assertTrue(WorkspaceFilter.conversation(running, "", ConversationFilter.SCHEDULED))
        assertFalse(WorkspaceFilter.conversation(target, "", ConversationFilter.RUNNING))
        assertFalse(WorkspaceFilter.conversation(target, "", ConversationFilter.SCHEDULED))
        assertTrue(WorkspaceFilter.conversation(running.copy(terminal = terminal.copy(status = "working")), "", ConversationFilter.RUNNING))
    }

    @Test fun nextInboxDoesNotReopenTheSameThreadOrConfusePairedDesktops() {
        val second = target.copy(pairId = "another")
        val pending = target.copy(terminal = terminal.copy(id = "busy", pendingAction = PendingMobileAction(
            "request", PendingMobileAction.CLOSE_TERMINAL, "p", createdAt = 1,
        )))
        assertEquals(second, WorkspaceFilter.nextInbox(listOf(target, pending, second), target))
        assertEquals(second, WorkspaceFilter.nextInbox(listOf(second, target), target))
        assertNull(WorkspaceFilter.nextInbox(listOf(pending, target), target))
        assertNull(WorkspaceFilter.nextInbox(emptyList(), target))
    }

    @Test fun replySkipsNewArrivalsAndAdvancesOnlyToUnopenedThreads() {
        val grace = target.copy(unread = false, terminal = terminal.copy(id = "read", status = "idle", inbox = true))
        val waiting = target.copy(unread = false, terminal = terminal.copy(id = "waiting"))
        val fresh = target.copy(terminal = terminal.copy(id = "fresh", status = "idle"))
        val arrived = target.copy(terminal = terminal.copy(id = "new"))
        val order = listOf(target, grace, waiting, fresh).map { it.pairId to it.terminal.id }
        assertEquals(fresh, WorkspaceFilter.nextInbox(listOf(target, arrived, grace, waiting, fresh), target, order))
        // Only opened threads remain: the reply closes instead of reopening one.
        assertNull(WorkspaceFilter.nextInbox(listOf(arrived, grace, waiting), target, order))
        assertNull(WorkspaceFilter.nextInbox(listOf(target, arrived), target, order))
    }

    @Test fun replySkipsThreadsMarkedUnreadByHandHereOrOnTheDesktop() {
        val desktopMark = target.copy(terminal = terminal.copy(id = "desktop", status = "idle", markedUnread = true))
        val phoneMark = target.copy(terminal = terminal.copy(id = "phone", status = "idle"), markedUnread = true)
        val fresh = target.copy(terminal = terminal.copy(id = "fresh", status = "idle"))
        val items = listOf(target, desktopMark, phoneMark, fresh)
        assertEquals(fresh, WorkspaceFilter.nextInbox(items, target))
        assertNull(WorkspaceFilter.nextInbox(listOf(target, desktopMark, phoneMark), target))
        val row = ProjectRow("p", RemoteProject("tab", "Duckweed mobile", "", null, null,
            listOf(terminal.copy(id = "phone"))), true)
        assertTrue(row.target(row.project.terminals[0], setOf("p" to "phone"), setOf("p" to "phone")).markedUnread)
        assertFalse(row.target(row.project.terminals[0], setOf("p" to "phone")).markedUnread)
    }

    @Test fun filterPreferencesSurviveRestartAndUnknownVersions() {
        assertEquals(ConversationFilter.INBOX, ConversationFilter.restore("INBOX"))
        assertEquals(ConversationFilter.ALL, ConversationFilter.restore("unknown"))
        assertEquals(ConversationFilter.ALL, ConversationFilter.restore(null))
    }
}
