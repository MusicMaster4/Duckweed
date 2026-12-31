package dev.slop.duckweed.companion

import android.content.ContentValues
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Checks repeated sync writes and encrypted reads against real Android storage. */
@RunWith(AndroidJUnit4::class)
class MobileStoragePerformanceTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val pairId = "storage-regression"
    private val terminalId = "terminal"
    private val workspaceStore get() = WorkspaceStore(context)

    @Before
    fun reset() {
        context.deleteDatabase("duckweed-messages.db")
        workspaceStore.remove(pairId)
        workspaceStore.remove("other-storage-regression")
    }

    private fun snapshot() = WorkspaceSnapshot(
        pairId, 500L, listOf(RemoteProject(
            "project", "Storage regression", "H:/project", null,
            terminals = listOf(RemoteTerminal(
                terminalId, "Codex", "PowerShell", "Codex", null, "idle",
                mode = "conversation", completionSeq = 7L, unreadOnDesktop = true,
                conversation = listOf(
                    RemoteConversationMessage("user", 100L, "user", "Prompt"),
                    RemoteConversationMessage("older", 200L, "assistant", "Older response"),
                    RemoteConversationMessage("latest", 300L, "assistant", "Latest response"),
                    RemoteConversationMessage("stream", 400L, "assistant", "Still streaming", streaming = true),
                ),
            )),
        )),
    )

    @Test
    fun repeatedSnapshotsDoNotRewriteHistoryAndStillRepairLegacyRouting() {
        val value = snapshot()
        val latestId = "workspace:$pairId:$terminalId:latest"
        MessageStore(context).use { store ->
            assertEquals(emptyList<String>(), store.putSyncedConversation(value))
            assertEquals(3, store.conversation(pairId, terminalId).size)
            assertNull(store.message(latestId)?.readAt)
            assertEquals(200L, store.message("workspace:$pairId:$terminalId:older")?.readAt)
            val database = store.writableDatabase
            val encrypted = database.rawQuery("SELECT encrypted_payload FROM messages WHERE id = ?", arrayOf(latestId))
                .use { it.moveToFirst(); it.getString(0) }
            database.execSQL("CREATE TABLE routing_writes (count INTEGER NOT NULL)")
            database.execSQL("INSERT INTO routing_writes VALUES (0)")
            database.execSQL("CREATE TRIGGER count_routing_writes AFTER UPDATE OF pair_id, terminal_id, kind ON messages BEGIN UPDATE routing_writes SET count = count + 1; END")
            repeat(4) { store.putSyncedConversation(value) }
            val writes = database.rawQuery("SELECT count FROM routing_writes", null)
                .use { it.moveToFirst(); it.getInt(0) }
            assertEquals("Unchanged snapshot history should require no routing writes", 0, writes)
            val repeated = database.rawQuery("SELECT encrypted_payload FROM messages WHERE id = ?", arrayOf(latestId))
                .use { it.moveToFirst(); it.getString(0) }
            assertEquals(encrypted, repeated)

            store.markRead(latestId, 600L)
            database.update("messages", ContentValues().apply {
                putNull("pair_id"); putNull("terminal_id"); putNull("kind")
            }, "id = ?", arrayOf(latestId))
            database.execSQL("UPDATE routing_writes SET count = 0")
            store.putSyncedConversation(value)
            val repaired = store.message(latestId)!!
            assertEquals(600L, repaired.readAt)
            assertEquals(pairId, store.conversation(pairId, terminalId).last().pairId)
            assertEquals(1, database.rawQuery("SELECT count FROM routing_writes", null)
                .use { it.moveToFirst(); it.getInt(0) })

            val desktopRead = value.copy(projects = value.projects.map { project ->
                project.copy(terminals = project.terminals.map { it.copy(unreadOnDesktop = false, readCompletionSeq = 7L) })
            })
            store.putSyncedConversation(desktopRead)
            assertTrue(store.unreadConversationKeys().isEmpty())
        }
    }

    @Test
    fun toolOnlyCompletionStaysUnreadUntilExplicitReadAndOfflineReceiptCannotRegress() {
        val original = snapshot()
        fun state(seq: Long) = original.copy(projects = original.projects.map { project ->
            project.copy(terminals = project.terminals.map {
                it.copy(inbox = true, completionSeq = seq, conversation = emptyList())
            })
        })
        MessageStore(context).use { store ->
            val current = listOf(state(8L))
            store.putSyncedConversation(current.single())
            assertTrue(store.unreadConversationKeys(current).contains(pairId to terminalId))
            store.markConversationRead(pairId, terminalId, 8L)
            store.markConversationRead(pairId, terminalId, 7L)
            assertTrue(store.unreadConversationKeys(current).isEmpty())
            assertEquals(8L, store.pendingReadSyncs().single().completionSeq)
            assertTrue(store.unreadConversationKeys(listOf(state(9L))).contains(pairId to terminalId))
        }
    }

    @Test
    fun restoredTerminalWithoutAReadSequencePreservesTheUnreadMessage() {
        MessageStore(context).use { store ->
            val initial = snapshot()
            val key = pairId to terminalId
            store.putSyncedConversation(initial)
            val restart = initial.copy(updatedAt = 800L, projects = initial.projects.map { project ->
                project.copy(terminals = project.terminals.map {
                    it.copy(unreadOnDesktop = false, completionSeq = 0L, readCompletionSeq = null)
                })
            })
            assertTrue(store.putSyncedConversation(restart).isEmpty())
            assertTrue(key in store.unreadConversationKeys())
            assertTrue(store.pendingReadSyncs().isEmpty())
        }
    }

    @Test
    fun desktopRejectionBeatsRelayAcknowledgementAndCanBeRetriedOnlyOnce() {
        val outgoing = CompletionRecord(
            id = "cmd", pairId = pairId, terminalId = terminalId, sentAt = 100L,
            agent = "You", project = "Test", kind = "user", response = "Continue",
            durationMs = null, deliveryState = "sending", expectedMode = "conversation",
            attachments = listOf(MobileImageAttachment("img", "test.png", "image/png", "data:image/png;base64,AA==", 1)),
        )
        val rejection = RejectedCommand(pairId, outgoing.id, "The agent closed.")
        val state = WorkspaceSnapshot(pairId, 300L, emptyList(), rejectedCommands = listOf(rejection))
        MessageStore(context).use { store ->
            store.put(outgoing)
            store.updateOutgoingState(outgoing.id, "sent")
            store.updateOutgoingState(outgoing.id, "received")
            store.putSyncedConversation(state)
            store.updateOutgoingState(outgoing.id, "delivered")
            val failed = store.message(outgoing.id)!!
            assertTrue(failed.rejectedByDesktop)
            assertEquals("failed", failed.deliveryState)
            assertEquals(rejection.reason, failed.deliveryError)
            assertEquals(outgoing.attachments, failed.attachments)
            val retry = failed.copy(id = "retry", sentAt = 400L)
            assertFalse(store.replaceRejectedOutgoing(outgoing.id, retry.copy(expectedMode = "terminal")))
            assertTrue(store.replaceRejectedOutgoing(outgoing.id, retry))
            assertFalse(store.replaceRejectedOutgoing(outgoing.id, retry.copy(id = "other")))
            store.putSyncedConversation(state)
            assertNull(store.message(outgoing.id))
            val replacement = store.message(retry.id)!!
            assertEquals("sending", replacement.deliveryState)
            assertFalse(replacement.rejectedByDesktop)
            assertNull(replacement.deliveryError)
        }
    }

    @Test
    fun aFullSetOfImagesStaysReadableUntilDelivery() {
        // Together these exceed the 2 MB that Android can read from one row.
        val images = (0 until MobileImageParts.MAX_PROMPT_IMAGES).map {
            MobileImageAttachment("img-$it", "$it.jpg", "image/jpeg", "data:image/jpeg;base64," + "A".repeat(157_000), 115 * 1024)
        }
        val outgoing = CompletionRecord(
            id = "images", pairId = pairId, terminalId = terminalId, sentAt = 100L,
            agent = "You", project = "Test", kind = "user", response = "",
            durationMs = null, deliveryState = "sending", expectedMode = "conversation", attachments = images,
        )
        fun rows(store: MessageStore) = store.readableDatabase
            .rawQuery("SELECT COUNT(*) FROM message_images WHERE message_id = ?", arrayOf(outgoing.id))
            .use { it.moveToFirst(); it.getInt(0) }
        MessageStore(context).use { store ->
            store.put(outgoing)
            store.updateOutgoingState(outgoing.id, "sent")
            assertEquals(images, store.message(outgoing.id)!!.attachments)
            assertEquals(images.size, rows(store))
            store.updateOutgoingState(outgoing.id, "delivered")
            assertTrue(store.message(outgoing.id)!!.attachments.all { it.dataUrl == null })
            assertEquals(0, rows(store))
        }
        val draft = ConversationDraft("Look", images)
        DraftStore(context).save(pairId, terminalId, draft)
        assertEquals(draft, DraftStore(context).load(pairId, terminalId))
        DraftStore(context).clear(pairId, terminalId)
        assertFalse(DraftStore(context).hasDraft(pairId, terminalId))
    }

    @Test
    fun approvalRefreshSelectsOnlyActiveAttentionMessagesIncludingLegacyRows() {
        MessageStore(context).use { store ->
            fun put(id: String, kind: String) = store.put(CompletionRecord(
                id, 100L, "Codex", "Storage regression", kind, "Response", null,
                pairId = pairId, terminalId = terminalId,
            ))
            put("active-attention", "attention")
            put("inactive-attention", "attention")
            put("active-completion", "completed")
            put("legacy-attention", "attention")
            store.writableDatabase.update("messages", ContentValues().apply { putNull("kind") }, "id = ?", arrayOf("legacy-attention"))
            val active = setOf("active-attention".hashCode(), "active-completion".hashCode(), "legacy-attention".hashCode())
            assertEquals(setOf("active-attention", "legacy-attention"), store.activeAttentionMessages(active).map { it.id }.toSet())
            assertTrue(store.activeAttentionMessages(emptySet()).isEmpty())
        }
    }

    @Test
    fun singleWorkspaceLookupPreservesHeartbeatAndDoesNotReadOtherPairings() {
        val value = snapshot()
        workspaceStore.put(value, 700L)
        workspaceStore.put(value.copy(pairId = "other-storage-regression", updatedAt = 900L), 900L)
        workspaceStore.markPresence(pairId, 1_000L)
        assertEquals(workspaceStore.all().first { it.pairId == pairId }, workspaceStore.get(pairId))
        assertEquals(1_000L, workspaceStore.get(pairId)?.lastSeenAt)
        assertNull(workspaceStore.get("missing-storage-regression"))
        workspaceStore.remove(pairId)
        assertNull(workspaceStore.get(pairId))
    }
}
