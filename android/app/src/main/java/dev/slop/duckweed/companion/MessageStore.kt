package dev.slop.duckweed.companion

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject
import org.json.JSONArray
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

class MessageStore(context: Context) : SQLiteOpenHelper(context, "duckweed-messages.db", null, 8) {
    override fun onConfigure(database: SQLiteDatabase) {
        super.onConfigure(database)
        database.enableWriteAheadLogging()
        runCatching { database.rawQuery("PRAGMA synchronous = NORMAL", null).use { } }
    }
    override fun onCreate(database: SQLiteDatabase) {
        database.execSQL(
            """
            CREATE TABLE messages (
              id TEXT PRIMARY KEY,
              sent_at INTEGER NOT NULL,
              encrypted_payload TEXT NOT NULL,
              notified_at INTEGER,
              read_at INTEGER,
              pair_id TEXT,
              terminal_id TEXT,
              kind TEXT,
              completion_seq INTEGER
            )
            """.trimIndent(),
        )
        database.execSQL("CREATE INDEX messages_sent_at ON messages(sent_at DESC)")
        database.execSQL("CREATE INDEX messages_conversation ON messages(pair_id, terminal_id, sent_at DESC)")
        database.execSQL("CREATE INDEX messages_unread ON messages(read_at, kind, pair_id, terminal_id)")
        database.execSQL(
            "CREATE TABLE conversation_reads (pair_id TEXT NOT NULL, terminal_id TEXT NOT NULL, read_at INTEGER NOT NULL, completion_seq INTEGER, PRIMARY KEY(pair_id, terminal_id))",
        )
        createPendingReadSyncs(database)
        createMessageImages(database)
    }

    override fun onUpgrade(database: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 3) {
            database.execSQL("ALTER TABLE messages ADD COLUMN notified_at INTEGER")
            // Responses from an older build have already had their alert. Do not
            // replay the entire history the first time the new toggle is enabled.
            database.execSQL("UPDATE messages SET notified_at = sent_at")
        }
        if (oldVersion < 4) {
            database.execSQL("ALTER TABLE messages ADD COLUMN read_at INTEGER")
            // Do not turn the existing response history red after an upgrade.
            database.execSQL("UPDATE messages SET read_at = sent_at")
        }
        if (oldVersion < 5) {
            database.execSQL("ALTER TABLE messages ADD COLUMN pair_id TEXT")
            database.execSQL("ALTER TABLE messages ADD COLUMN terminal_id TEXT")
            database.execSQL("ALTER TABLE messages ADD COLUMN kind TEXT")
            backfillRoutingColumns(database)
            database.execSQL("CREATE INDEX messages_conversation ON messages(pair_id, terminal_id, sent_at DESC)")
            database.execSQL("CREATE INDEX messages_unread ON messages(read_at, kind, pair_id, terminal_id)")
            database.execSQL(
                "CREATE TABLE conversation_reads (pair_id TEXT NOT NULL, terminal_id TEXT NOT NULL, read_at INTEGER NOT NULL, PRIMARY KEY(pair_id, terminal_id))",
            )
        }
        if (oldVersion < 6) createPendingReadSyncs(database)
        if (oldVersion < 7) database.execSQL("ALTER TABLE conversation_reads ADD COLUMN completion_seq INTEGER")
        if (oldVersion < 7) database.execSQL("ALTER TABLE messages ADD COLUMN completion_seq INTEGER")
        if (oldVersion < 8) createMessageImages(database)
    }

    fun put(message: CompletionRecord, previewOnly: Boolean = false) {
        val database = writableDatabase
        database.beginTransaction()
        try {
            if (!previewOnly || !recordExists(database, message.id)) putLocked(message)
            database.setTransactionSuccessful()
            GENERATION.incrementAndGet()
        } finally {
            database.endTransaction()
        }
    }

    private fun putLocked(message: CompletionRecord) {
        val state = deliveryState(message.id)
        val readAt = state.readAt
            ?: message.readAt
            ?: message.sentAt.takeIf { message.unreadOnDesktop == false }
            ?: message.sentAt.takeIf {
                val pairId = message.pairId
                val terminalId = message.terminalId
                pairId != null && terminalId != null &&
                    MobileSyncPolicy.isCompletionAlreadyRead(
                        message.completionSeq,
                        conversationReadSeq(writableDatabase, pairId, terminalId),
                        it,
                        conversationReadAt(writableDatabase, pairId, terminalId),
                    )
            }
        if (message.unreadOnDesktop == false && message.pairId != null && message.terminalId != null) {
            markConversationReadThrough(
                writableDatabase,
                message.pairId,
                message.terminalId,
                message.sentAt,
                message.completionSeq,
            )
        }
        writableDatabase.insertWithOnConflict(
            "messages",
            null,
            valuesFor(message, state.notifiedAt, readAt),
            SQLiteDatabase.CONFLICT_REPLACE,
        )
        storeImages(writableDatabase, message)
        prune(writableDatabase)
    }

    private fun valuesFor(
        message: CompletionRecord,
        notifiedAt: Long?,
        readAt: Long?,
    ): ContentValues {
        val payload = JSONObject()
            .put("id", message.id)
            .put("pairId", message.pairId)
            .put("sentAt", message.sentAt)
            .put("agent", message.agent)
            .put("project", message.project)
            .put("projectId", message.projectId)
            .put("terminalId", message.terminalId)
            .put("terminalTitle", message.terminalTitle)
            .put("kind", message.kind)
            .put("response", message.response)
            .put("durationMs", message.durationMs)
            .put("soundCue", message.soundCue)
            .put("deliveryState", message.deliveryState)
            .put("expectedMode", message.expectedMode)
            .put("deliveryError", message.deliveryError)
            .put("rejectedByDesktop", message.rejectedByDesktop)
            .put("unreadOnDesktop", message.unreadOnDesktop)
            .put("completionSeq", message.completionSeq)
            .put(
                "attachments",
                JSONArray().apply {
                    message.attachments.forEach { attachment ->
                        put(
                            JSONObject()
                                .put("id", attachment.id)
                                .put("name", attachment.name)
                                .put("mimeType", attachment.mimeType)
                                .put("thumbnailDataUrl", attachment.thumbnailDataUrl)
                                .put("size", attachment.size),
                        )
                    }
                },
            )
            .toString()
            .toByteArray(Charsets.UTF_8)
        return ContentValues().apply {
            put("id", message.id)
            put("sent_at", message.sentAt)
            put("encrypted_payload", SecretStore.encryptLocal(payload))
            put("pair_id", message.pairId)
            put("terminal_id", message.terminalId)
            put("kind", message.kind)
            if (message.completionSeq != null) put("completion_seq", message.completionSeq)
            if (notifiedAt != null) put("notified_at", notifiedAt)
            if (readAt != null) put("read_at", readAt)
        }
    }

    fun markNotified(messageId: String, at: Long = System.currentTimeMillis()) {
        writableDatabase.update(
            "messages",
            ContentValues().apply { put("notified_at", at) },
            "id = ?",
            arrayOf(messageId),
        )
    }

    fun markRead(messageId: String, at: Long = System.currentTimeMillis()) {
        writableDatabase.update(
            "messages",
            ContentValues().apply { put("read_at", at) },
            "id = ?",
            arrayOf(messageId),
        )
        GENERATION.incrementAndGet()
    }

    fun markConversationRead(
        pairId: String,
        terminalId: String,
        completionSeq: Long?,
        at: Long = System.currentTimeMillis(),
    ): List<String> {
        val database = writableDatabase
        var messageIds = emptyList<String>()
        database.beginTransaction()
        try {
            messageIds = unreadMessageIds(database, pairId, terminalId, at, completionSeq)
            markConversationReadThrough(database, pairId, terminalId, at, completionSeq)
            // Explicit reads are idempotent and must always reach the desktop.
            // The local row may already be read when a full payload or workspace
            // update races the notification action, but the desktop can still
            // have the unread outline that this receipt is meant to clear.
            // A late tap on an old notification cannot downgrade an offline
            // receipt for a newer completion on this same thread.
            val pendingSeq = database.query(
                "pending_read_syncs", arrayOf("completion_seq"),
                "pair_id = ? AND terminal_id = ?", arrayOf(pairId, terminalId),
                null, null, null, "1",
            ).use { if (it.moveToFirst() && !it.isNull(0)) it.getLong(0) else null }
            val through = listOfNotNull(completionSeq, pendingSeq).maxOrNull()
            database.insertWithOnConflict(
                "pending_read_syncs",
                null,
                ContentValues().apply {
                    put("pair_id", pairId)
                    put("terminal_id", terminalId)
                    if (through != null) put("completion_seq", through) else putNull("completion_seq")
                    put("command_id", UUID.randomUUID().toString())
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            database.setTransactionSuccessful()
            GENERATION.incrementAndGet()
        } finally {
            database.endTransaction()
        }
        return messageIds
    }

    fun pendingReadSyncs(): List<PendingReadSync> {
        val pending = mutableListOf<PendingReadSync>()
        readableDatabase.query(
            "pending_read_syncs",
            arrayOf("pair_id", "terminal_id", "completion_seq", "command_id"),
            null,
            null,
            null,
            null,
            null,
        ).use { cursor ->
            while (cursor.moveToNext()) {
                pending += PendingReadSync(
                    pairId = cursor.getString(0),
                    terminalId = cursor.getString(1),
                    completionSeq = if (cursor.isNull(2)) null else cursor.getLong(2),
                    commandId = cursor.getString(3),
                )
            }
        }
        return pending
    }

    fun completeReadSync(sync: PendingReadSync) {
        writableDatabase.delete(
            "pending_read_syncs",
            "pair_id = ? AND terminal_id = ? AND command_id = ?",
            arrayOf(sync.pairId, sync.terminalId, sync.commandId),
        )
    }

    fun discardReadSyncs(pairId: String) {
        writableDatabase.delete("pending_read_syncs", "pair_id = ?", arrayOf(pairId))
    }

    fun unreadConversationKeys(snapshots: List<WorkspaceSnapshot> = emptyList()): Set<Pair<String, String>> {
        val keys = mutableSetOf<Pair<String, String>>()
        readableDatabase.query(
            true,
            "messages",
            arrayOf("pair_id", "terminal_id"),
            "read_at IS NULL AND kind IN (?, ?) AND pair_id IS NOT NULL AND terminal_id IS NOT NULL",
            arrayOf("completed", "attention"),
            null,
            null,
            null,
            null,
        ).use { cursor ->
            while (cursor.moveToNext()) keys += Pair(cursor.getString(0), cursor.getString(1))
        }
        // Terminal-only turns and tool-only completions may have no assistant
        // row. Include their desktop unread marker without reviving an item
        // the user already read while a receipt was queued offline.
        for (snapshot in snapshots) {
            for (project in snapshot.projects) {
                for (terminal in project.terminals) {
                    if (terminal.unreadOnDesktop != true || terminal.completionSeq <= 0L) continue
                    val key = snapshot.pairId to terminal.id
                    if (key in keys) continue
                    val seen = conversationReadSeq(readableDatabase, snapshot.pairId, terminal.id)
                    if (seen == null || terminal.completionSeq > seen) keys += key
                }
            }
        }
        return keys
    }

    fun isNotificationPending(messageId: String): Boolean = deliveryState(messageId).let {
        MobileSyncPolicy.isNotificationPending(it.notifiedAt, it.readAt)
    }

    fun isMessageRead(messageId: String): Boolean = deliveryState(messageId).readAt != null

    fun dismissPendingNotifications(at: Long = System.currentTimeMillis()) {
        writableDatabase.update(
            "messages",
            ContentValues().apply { put("notified_at", at) },
            "notified_at IS NULL",
            null,
        )
    }

    fun pendingNotifications(): List<CompletionRecord> =
        read("notified_at IS NULL AND read_at IS NULL").filter { it.kind == "completed" || it.kind == "attention" }

    fun latest(): List<CompletionRecord> =
        read(
            "kind IN (?, ?) OR kind IS NULL",
            arrayOf("completed", "attention"),
        ).filter { it.kind == "completed" || it.kind == "attention" }

    fun activeAttentionMessages(notificationIds: Set<Int>): List<CompletionRecord> {
        if (notificationIds.isEmpty()) return emptyList()
        val ids = mutableListOf<String>()
        // NotificationManager exposes integer hashes. Resolve only matching ids
        // from routing metadata before decrypting their response payloads.
        readableDatabase.query(
            "messages", arrayOf("id"), "kind IN (?, ?) OR kind IS NULL",
            arrayOf("completed", "attention"), null, null, "sent_at DESC", "500",
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0)
                if (id.hashCode() in notificationIds) ids += id
            }
        }
        if (ids.isEmpty()) return emptyList()
        return read("id IN (${ids.joinToString(",") { "?" }})", ids.toTypedArray())
            .filter { it.kind == "attention" }
    }

    fun latestForOpenAgents(
        openTerminals: Set<Pair<String, String>>,
        limit: Int = 50,
    ): List<CompletionRecord> {
        val boundedLimit = limit.coerceIn(1, 50)
        // Resolve the newest matching message ID per open agent from unencrypted
        // routing columns first so we only decrypt the <=50 visible cards instead
        // of decrypting all 500 stored messages on every refresh.
        val candidateIds = mutableListOf<String>()
        val seenKeys = mutableSetOf<String>()
        var hasLegacyNullRouting = false
        readableDatabase.query(
            "messages",
            arrayOf("id", "pair_id", "terminal_id", "kind"),
            "kind IN (?, ?) OR kind IS NULL",
            arrayOf("completed", "attention"),
            null,
            null,
            "sent_at DESC",
            "500",
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0)
                val pairId = if (cursor.isNull(1)) null else cursor.getString(1)
                val terminalId = if (cursor.isNull(2)) null else cursor.getString(2)
                val kind = if (cursor.isNull(3)) null else cursor.getString(3)
                if (kind == null || (openTerminals.isEmpty() && terminalId == null)) {
                    hasLegacyNullRouting = true
                    break
                }
                if (openTerminals.isNotEmpty()) {
                    if (pairId == null || terminalId == null || Pair(pairId, terminalId) !in openTerminals) {
                        continue
                    }
                }
                val dedupeKey = "${pairId.orEmpty()}:${terminalId ?: id}"
                if (seenKeys.add(dedupeKey)) {
                    candidateIds += id
                    if (candidateIds.size >= boundedLimit) break
                }
            }
        }
        if (hasLegacyNullRouting) {
            val responses = latest()
            val visible = if (openTerminals.isEmpty()) {
                responses
            } else {
                responses.filter { message ->
                    val pairId = message.pairId
                    val terminalId = message.terminalId
                    pairId != null && terminalId != null && Pair(pairId, terminalId) in openTerminals
                }
            }
            return visible.distinctBy { message ->
                message.terminalId?.let { "${message.pairId.orEmpty()}:$it" }
                    ?: "${message.pairId.orEmpty()}:${message.projectId ?: message.project}:${message.agent.lowercase()}"
            }.take(limit.coerceIn(1, 50))
        }
        if (candidateIds.isEmpty()) return emptyList()
        return read(
            "id IN (${candidateIds.joinToString(",") { "?" }})",
            candidateIds.toTypedArray(),
        ).filter { it.kind == "completed" || it.kind == "attention" }
            .distinctBy { message ->
                message.terminalId?.let { "${message.pairId.orEmpty()}:$it" }
                    ?: "${message.pairId.orEmpty()}:${message.projectId ?: message.project}:${message.agent.lowercase()}"
            }.take(limit.coerceIn(1, 50))
    }

    fun response(messageId: String): CompletionRecord? =
        message(messageId)?.takeIf { it.kind == "completed" || it.kind == "attention" }

    fun message(messageId: String): CompletionRecord? =
        read("id = ?", arrayOf(messageId)).firstOrNull()

    fun conversation(pairId: String, terminalId: String): List<CompletionRecord> {
        val hasNullPair = readableDatabase.query(
            "messages", arrayOf("1"), "pair_id IS NULL", null, null, null, null, "1",
        ).use { it.moveToFirst() }
        val selection = if (hasNullPair) {
            "(pair_id = ? AND terminal_id = ?) OR pair_id IS NULL"
        } else {
            "pair_id = ? AND terminal_id = ?"
        }
        return read(selection, arrayOf(pairId, terminalId))
            .filter { it.pairId == pairId && it.terminalId == terminalId }
            .sortedBy { it.sentAt }
    }

    fun updateOutgoingState(messageId: String, state: String, error: String? = null) {
        val database = writableDatabase
        database.beginTransaction()
        try {
            updateOutgoingStateLocked(messageId, state, error)
            database.setTransactionSuccessful()
        } finally {
            database.endTransaction()
        }
    }

    private fun updateOutgoingStateLocked(messageId: String, state: String, error: String?) {
        val current = message(messageId) ?: return
        if (current.rejectedByDesktop || MobileSyncPolicy.nextDeliveryState(current.deliveryState, state) != state) return
        // Relay acceptance cannot confirm that the agent accepted the prompt.
        // Keep encrypted image data available for a rejected message's retry.
        // After delivery only a small thumbnail stays, so the chat still shows it.
        val attachments = if (state == "delivered") {
            current.attachments.map { MobileImageTools.withThumbnail(it).copy(dataUrl = null) }
        } else {
            current.attachments
        }
        put(
            current.copy(
                attachments = attachments,
                deliveryState = state,
                deliveryError = error,
            ),
        )
    }

    // A desktop rejection is final for this specific command id. Reusing it
    // would be ignored by the desktop's idempotency check. Swap the encrypted
    // record atomically so repeated taps cannot create duplicate sends.
    fun replaceRejectedOutgoing(previousId: String, retry: CompletionRecord): Boolean {
        val database = writableDatabase
        database.beginTransaction()
        try {
            val current = message(previousId) ?: return false
            if (!current.rejectedByDesktop || current.kind != "user" || retry.kind != "user" ||
                current.pairId != retry.pairId || current.terminalId != retry.terminalId ||
                (current.expectedMode != null && current.expectedMode != retry.expectedMode) ||
                retry.id.isBlank() ||
                recordExists(database, retry.id)) return false
            database.delete("messages", "id = ?", arrayOf(previousId))
            putLocked(retry.copy(deliveryState = "sending", deliveryError = null, rejectedByDesktop = false))
            database.setTransactionSuccessful()
            GENERATION.incrementAndGet()
            return true
        } finally {
            database.endTransaction()
        }
    }

    fun recoverInterruptedSends() {
        read("kind = ? OR kind IS NULL", arrayOf("user"))
            .filter { it.kind == "user" && it.deliveryState == "sending" }
            .forEach { updateOutgoingState(it.id, "failed", "Sending was interrupted. Tap to retry.") }
    }

    fun putSyncedConversation(snapshot: WorkspaceSnapshot): List<String> {
        val database = writableDatabase
        val clearedNotificationIds = mutableListOf<String>()
        database.beginTransaction()
        try {
            // Snapshot tails repeat on every update. Read their small routing
            // metadata once so unchanged history requires no writes or encryption.
            val storedRoutes = syncedMessageRouting(database)
            // A relay acknowledgement means only that the command was read.
            // Rejections from the paired desktop take precedence, even when
            // this worker runs in the background or the thread has closed.
            for (rejection in snapshot.rejectedCommands) {
                if (rejection.deviceId != snapshot.pairId) continue
                val outgoing = message(rejection.commandId) ?: continue
                if (outgoing.kind != "user" || outgoing.pairId != snapshot.pairId || outgoing.rejectedByDesktop) continue
                putLocked(outgoing.copy(
                    deliveryState = "failed", deliveryError = rejection.reason, rejectedByDesktop = true,
                ))
            }
            snapshot.projects.forEach { project ->
                project.terminals.forEach { terminal ->
                    val mobileReadAt = conversationReadAt(database, snapshot.pairId, terminal.id)
                    val mobileReadSeq = conversationReadSeq(database, snapshot.pairId, terminal.id)
                    val latestAssistantId = terminal.conversation
                        .lastOrNull { it.role == "assistant" && !it.streaming }
                        ?.id
                    terminal.conversation.filterNot { it.streaming }.forEach { message ->
                        val id = "workspace:${snapshot.pairId}:${terminal.id}:${message.id}"
                        val kind = if (message.role == "user") "user" else "completed"
                        val existing = storedRoutes[id]
                        if (existing == null) {
                            val unread = MobileSyncPolicy.isSyncedMessageUnread(
                                terminal.unreadOnDesktop,
                                message.id == latestAssistantId,
                                message.sentAt,
                                mobileReadAt,
                                terminal.completionSeq,
                                mobileReadSeq,
                            )
                            val record = CompletionRecord(
                                id = id,
                                pairId = snapshot.pairId,
                                sentAt = message.sentAt,
                                agent = terminal.agent ?: "Agent",
                                project = project.name,
                                projectId = project.id,
                                terminalId = terminal.id,
                                terminalTitle = terminal.title,
                                kind = kind,
                                response = message.text,
                                durationMs = null,
                                soundCue = null,
                                workspace = null,
                                readAt = message.sentAt.takeUnless { unread },
                                unreadOnDesktop = terminal.unreadOnDesktop,
                                completionSeq = terminal.completionSeq,
                            )
                            database.insertWithOnConflict(
                                "messages",
                                null,
                                valuesFor(record, message.sentAt, record.readAt),
                                SQLiteDatabase.CONFLICT_IGNORE,
                            )
                            storedRoutes[id] = StoredMessageRouting(snapshot.pairId, terminal.id, kind)
                        } else if (existing.pairId != snapshot.pairId || existing.terminalId != terminal.id || existing.kind != kind) {
                            // Repair legacy routing columns without rewriting the
                            // payload or changing existing read/notification state.
                            database.update(
                                "messages",
                                ContentValues().apply {
                                    put("pair_id", snapshot.pairId)
                                    put("terminal_id", terminal.id)
                                    put("kind", kind)
                                },
                                "id = ?",
                                arrayOf(id),
                            )
                            storedRoutes[id] = StoredMessageRouting(snapshot.pairId, terminal.id, kind)
                        }
                    }
                    // After a desktop restart the first snapshot has no receipt
                    // sequence. It cannot establish a read boundary for an
                    // earlier completion, even if the terminal id survived.
                    MobileSyncPolicy.readBoundary(terminal)?.let { readSeq ->
                        val through = if (terminal.unreadOnDesktop == false) snapshot.updatedAt else 0L
                        clearedNotificationIds += unreadMessageIds(
                            database,
                            snapshot.pairId,
                            terminal.id,
                            through,
                            readSeq,
                        )
                        markConversationReadThrough(
                            database,
                            snapshot.pairId,
                            terminal.id,
                            through,
                            readSeq,
                        )
                    }
                }
            }
            prune(database)
            database.setTransactionSuccessful()
            GENERATION.incrementAndGet()
        } finally {
            database.endTransaction()
        }
        return clearedNotificationIds
    }

    private data class StoredMessageRouting(val pairId: String?, val terminalId: String?, val kind: String?)

    private fun syncedMessageRouting(database: SQLiteDatabase): MutableMap<String, StoredMessageRouting> {
        val routing = mutableMapOf<String, StoredMessageRouting>()
        database.query(
            "messages", arrayOf("id", "pair_id", "terminal_id", "kind"),
            "id LIKE ?", arrayOf("workspace:%"), null, null, null,
        ).use { cursor ->
            while (cursor.moveToNext()) {
                routing[cursor.getString(0)] = StoredMessageRouting(
                    if (cursor.isNull(1)) null else cursor.getString(1),
                    if (cursor.isNull(2)) null else cursor.getString(2),
                    if (cursor.isNull(3)) null else cursor.getString(3),
                )
            }
        }
        return routing
    }

    private fun read(selection: String?, selectionArgs: Array<String>? = null): List<CompletionRecord> {
        val messages = mutableListOf<CompletionRecord>()
        readableDatabase.query(
            "messages",
            arrayOf("encrypted_payload", "read_at"),
            selection,
            selectionArgs,
            null,
            null,
            "sent_at DESC",
            "500",
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val readAt = if (cursor.isNull(1)) null else cursor.getLong(1)
                runCatching {
                    JSONObject(String(SecretStore.decryptLocal(cursor.getString(0)), Charsets.UTF_8))
                }.getOrNull()?.let { json ->
                    val attachmentsJson = json.optJSONArray("attachments") ?: JSONArray()
                    val images = if (attachmentsJson.length() > 0) storedImages(json.getString("id")) else emptyMap()
                    messages += CompletionRecord(
                        id = json.getString("id"),
                        pairId = if (json.isNull("pairId")) null else json.optString("pairId").takeIf { it.isNotBlank() },
                        sentAt = json.getLong("sentAt"),
                        agent = json.getString("agent"),
                        project = json.getString("project"),
                        projectId = if (json.isNull("projectId")) null else json.optString("projectId").takeIf { it.isNotBlank() },
                        terminalId = if (json.isNull("terminalId")) null else json.optString("terminalId").takeIf { it.isNotBlank() },
                        terminalTitle = if (json.isNull("terminalTitle")) null else json.optString("terminalTitle").takeIf { it.isNotBlank() },
                        kind = json.optString("kind", "completed"),
                        response = if (json.isNull("response")) null else json.getString("response"),
                        durationMs = if (json.isNull("durationMs")) null else json.getLong("durationMs"),
                        soundCue = if (json.isNull("soundCue")) null else json.optInt("soundCue").takeIf { it in 0..5 },
                        workspace = null,
                        readAt = readAt,
                        attachments = (0 until attachmentsJson.length()).mapNotNull { index ->
                            val attachment = attachmentsJson.optJSONObject(index) ?: return@mapNotNull null
                            val name = attachment.optString("name")
                            val mimeType = attachment.optString("mimeType")
                            if (name.isBlank() || mimeType.isBlank()) return@mapNotNull null
                            val id = attachment.optString("id", "image-$index")
                            MobileImageAttachment(
                                id = id,
                                name = name,
                                mimeType = mimeType,
                                // Versions before the image table kept the data here.
                                dataUrl = images[id]
                                    ?: if (attachment.isNull("dataUrl")) null else attachment.optString("dataUrl"),
                                size = attachment.optInt("size"),
                                thumbnailDataUrl = attachment.optString("thumbnailDataUrl")
                                    .takeIf { it.startsWith("data:image/") },
                            )
                        },
                        deliveryState = if (json.isNull("deliveryState")) null else json.optString("deliveryState"),
                        expectedMode = json.optString("expectedMode").takeIf { it == "conversation" || it == "terminal" },
                        deliveryError = if (json.isNull("deliveryError")) null else json.optString("deliveryError"),
                        rejectedByDesktop = json.optBoolean("rejectedByDesktop"),
                        unreadOnDesktop = if (json.has("unreadOnDesktop") && !json.isNull("unreadOnDesktop")) {
                            json.optBoolean("unreadOnDesktop")
                        } else {
                            null
                        },
                        completionSeq = if (json.has("completionSeq") && !json.isNull("completionSeq")) {
                            json.optLong("completionSeq")
                        } else {
                            null
                        },
                    )
                }
            }
        }
        return messages
    }

    /**
     * Android cannot read a row larger than 2 MB, so each unsent image keeps a
     * row of its own. The data of an image id never changes, which lets the
     * frequent delivery state updates skip images that are already stored.
     */
    private fun storeImages(database: SQLiteDatabase, message: CompletionRecord) {
        val pending = message.attachments.filter { !it.dataUrl.isNullOrBlank() }.associateBy { it.id }
        val stored = mutableSetOf<String>()
        database.query(
            "message_images", arrayOf("image_id"), "message_id = ?", arrayOf(message.id), null, null, null,
        ).use { cursor -> while (cursor.moveToNext()) stored += cursor.getString(0) }
        (stored - pending.keys).forEach { id ->
            database.delete("message_images", "message_id = ? AND image_id = ?", arrayOf(message.id, id))
        }
        (pending - stored).forEach { (id, attachment) ->
            database.insertWithOnConflict(
                "message_images",
                null,
                ContentValues().apply {
                    put("message_id", message.id)
                    put("image_id", id)
                    put("encrypted_data", SecretStore.encryptLocal(attachment.dataUrl!!.toByteArray(Charsets.UTF_8)))
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
        }
    }

    private fun storedImages(messageId: String): Map<String, String> {
        val images = mutableMapOf<String, String>()
        readableDatabase.query(
            "message_images", arrayOf("image_id", "encrypted_data"), "message_id = ?", arrayOf(messageId), null, null, null,
        ).use { cursor ->
            while (cursor.moveToNext()) {
                runCatching { String(SecretStore.decryptLocal(cursor.getString(1)), Charsets.UTF_8) }
                    .onSuccess { images[cursor.getString(0)] = it }
            }
        }
        return images
    }

    private fun createMessageImages(database: SQLiteDatabase) {
        database.execSQL(
            "CREATE TABLE message_images (message_id TEXT NOT NULL, image_id TEXT NOT NULL, encrypted_data TEXT NOT NULL, PRIMARY KEY(message_id, image_id))",
        )
    }

    private data class StoredDeliveryState(val notifiedAt: Long?, val readAt: Long?)

    private fun deliveryState(messageId: String): StoredDeliveryState {
        readableDatabase.query(
            "messages",
            arrayOf("notified_at", "read_at"),
            "id = ?",
            arrayOf(messageId),
            null,
            null,
            null,
            "1",
        ).use { cursor ->
            if (!cursor.moveToFirst()) return StoredDeliveryState(null, null)
            return StoredDeliveryState(
                if (cursor.isNull(0)) null else cursor.getLong(0),
                if (cursor.isNull(1)) null else cursor.getLong(1),
            )
        }
    }

    private fun prune(database: SQLiteDatabase) {
        database.execSQL(
            "DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY sent_at DESC LIMIT 500)",
        )
        database.execSQL("DELETE FROM message_images WHERE message_id NOT IN (SELECT id FROM messages)")
    }

    private fun createPendingReadSyncs(database: SQLiteDatabase) {
        database.execSQL(
            """
            CREATE TABLE pending_read_syncs (
              pair_id TEXT NOT NULL,
              terminal_id TEXT NOT NULL,
              completion_seq INTEGER,
              command_id TEXT NOT NULL,
              PRIMARY KEY(pair_id, terminal_id)
            )
            """.trimIndent(),
        )
    }

    private fun conversationReadAt(
        database: SQLiteDatabase,
        pairId: String,
        terminalId: String,
    ): Long = database.query(
        "conversation_reads",
        arrayOf("read_at"),
        "pair_id = ? AND terminal_id = ?",
        arrayOf(pairId, terminalId),
        null,
        null,
        null,
        "1",
    ).use { cursor ->
        if (cursor.moveToFirst()) cursor.getLong(0) else 0L
    }

    private fun markConversationReadThrough(
        database: SQLiteDatabase,
        pairId: String,
        terminalId: String,
        at: Long,
        completionSeq: Long? = null,
    ) {
        database.update(
            "messages",
            ContentValues().apply { put("read_at", at) },
            "pair_id = ? AND terminal_id = ? AND read_at IS NULL AND ${readBoundary(completionSeq)}",
            arrayOf(pairId, terminalId, *readBoundaryArgs(at, completionSeq)),
        )
        val previous = conversationReadAt(database, pairId, terminalId)
        val previousSeq = conversationReadSeq(database, pairId, terminalId)
        val nextSeq = listOfNotNull(previousSeq, completionSeq).maxOrNull()
        if (at <= previous && nextSeq == previousSeq) return
        database.insertWithOnConflict(
            "conversation_reads",
            null,
            ContentValues().apply {
                put("pair_id", pairId)
                put("terminal_id", terminalId)
                put("read_at", maxOf(at, previous))
                if (nextSeq != null) put("completion_seq", nextSeq)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    private fun recordExists(database: SQLiteDatabase, messageId: String): Boolean =
        database.query(
            "messages",
            arrayOf("id"),
            "id = ?",
            arrayOf(messageId),
            null,
            null,
            null,
            "1",
        ).use { it.moveToFirst() }

    private fun conversationReadSeq(database: SQLiteDatabase, pairId: String, terminalId: String): Long? =
        database.query(
            "conversation_reads", arrayOf("completion_seq"),
            "pair_id = ? AND terminal_id = ?", arrayOf(pairId, terminalId),
            null, null, null, "1",
        ).use { if (it.moveToFirst() && !it.isNull(0)) it.getLong(0) else null }

    private fun unreadMessageIds(
        database: SQLiteDatabase,
        pairId: String,
        terminalId: String,
        through: Long,
        completionSeq: Long? = null,
    ): List<String> {
        val ids = mutableListOf<String>()
        database.query(
            "messages",
            arrayOf("id"),
            "pair_id = ? AND terminal_id = ? AND read_at IS NULL AND kind IN (?, ?) AND ${readBoundary(completionSeq)}",
            arrayOf(pairId, terminalId, "completed", "attention", *readBoundaryArgs(through, completionSeq)),
            null,
            null,
            null,
        ).use { cursor ->
            while (cursor.moveToNext()) ids += cursor.getString(0)
        }
        return ids
    }

    private fun readBoundary(completionSeq: Long?): String = if (completionSeq == null) {
        "sent_at <= ?"
    } else {
        "((completion_seq IS NOT NULL AND completion_seq <= ?) OR (completion_seq IS NULL AND sent_at <= ?))"
    }

    private fun readBoundaryArgs(at: Long, completionSeq: Long?): Array<String> =
        if (completionSeq == null) arrayOf(at.toString()) else arrayOf(completionSeq.toString(), at.toString())

    private fun backfillRoutingColumns(database: SQLiteDatabase) {
        database.query(
            "messages",
            arrayOf("id", "encrypted_payload"),
            "pair_id IS NULL OR kind IS NULL",
            null,
            null,
            null,
            null,
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val json = runCatching {
                    JSONObject(String(SecretStore.decryptLocal(cursor.getString(1)), Charsets.UTF_8))
                }.getOrNull() ?: continue
                database.update(
                    "messages",
                    ContentValues().apply {
                        put("pair_id", json.optString("pairId").takeIf { it.isNotBlank() })
                        put("terminal_id", json.optString("terminalId").takeIf { it.isNotBlank() })
                        put("kind", json.optString("kind", "completed"))
                    },
                    "id = ?",
                    arrayOf(cursor.getString(0)),
                )
            }
        }
    }

    companion object {
        val GENERATION = AtomicLong(0L)
    }
}
