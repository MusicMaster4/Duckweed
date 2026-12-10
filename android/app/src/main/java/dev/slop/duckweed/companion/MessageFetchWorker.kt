package dev.slop.duckweed.companion

import android.content.Context
import android.os.Build
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.WorkManager
import androidx.work.OutOfQuotaPolicy
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class MessageFetchWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result {
        val pairId = inputData.getString(PAIR_ID) ?: return Result.failure()
        val messageId = inputData.getString(MESSAGE_ID) ?: return Result.failure()
        val credentials = SecretStore.load(applicationContext, pairId) ?: return Result.failure()
        return try {
            fetchAndStore(applicationContext, credentials, messageId)
            Result.success()
        } catch (error: Exception) {
            // A newer workspace can replace an older relay payload, and a
            // foreground fetch can acknowledge it before this worker starts.
            if (error is RelayHttpException && error.status == 404) Result.success()
            else if (runAttemptCount < 6) Result.retry() else Result.failure()
        }
    }

    companion object {
        const val PAIR_ID = "pair_id"
        const val MESSAGE_ID = "message_id"

        private val ackExecutor = Executors.newFixedThreadPool(2)
        private val inFlight = ConcurrentHashMap.newKeySet<String>()
        private val processed = Collections.synchronizedMap(
            object : LinkedHashMap<String, Long>(128, 0.75f, true) {
                override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?): Boolean =
                    size > 256
            },
        )

        fun isRecentlyProcessed(pairId: String, messageId: String, sentAt: Long?): Boolean {
            val timestamp = sentAt ?: return false
            return processed["$pairId:$messageId:$timestamp"] != null
        }

        fun fetchAndStore(
            applicationContext: Context,
            credentials: PairCredentials,
            messageId: String,
            inlineEnvelope: EncryptedEnvelope? = null,
            sentAt: Long? = null,
            asyncAck: Boolean = false,
        ) {
            val pairId = credentials.pairId
            val processedKey = sentAt?.let { "$pairId:$messageId:$it" }
            if (processedKey != null && processed[processedKey] != null) return
            val flightKey = "$pairId:$messageId:${sentAt ?: 0L}"
            if (!inFlight.add(flightKey)) return
            try {
                val envelope = inlineEnvelope ?: RelayClient.fetch(credentials, messageId)
                val message = Crypto.decrypt(credentials, messageId, "payload", envelope)
                val finalKey = "$pairId:$messageId:${sentAt ?: message.sentAt}"
                if (processed[finalKey] != null) {
                    scheduleAck(credentials, messageId, sentAt ?: message.sentAt, asyncAck)
                    return
                }
                val receivedAt = System.currentTimeMillis()
                val workspaceStore = WorkspaceStore(applicationContext)
                if (message.kind == "presence") {
                    workspaceStore.markPresence(pairId, receivedAt)
                } else if (message.kind == "prompt_templates") {
                    val part = message.promptTemplatesPart ?: error("Missing prompt templates payload")
                    PromptTemplateStore(applicationContext).put(pairId, part)
                    workspaceStore.markPresence(pairId, receivedAt)
                } else if (message.kind == "experience_history") {
                    val part = message.experienceHistoryPart ?: error("Missing experience history payload")
                    ExperienceStore(applicationContext).mergeHistoryChunk(pairId, part)
                    workspaceStore.markPresence(pairId, receivedAt)
                } else if (message.workspace != null) {
                    ExperienceStore(applicationContext).mergeFromWorkspace(message.workspace)
                    if (workspaceStore.put(message.workspace, receivedAt)) {
                        val cleared = MessageStore(applicationContext).use {
                            it.putSyncedConversation(message.workspace)
                        }
                        NotificationTools.cancelIds(applicationContext, cleared)
                        NotificationTools.refreshApprovalActions(applicationContext)
                    }
                } else {
                    // Tests, completions, and attention messages are authenticated
                    // desktop traffic too, so they also renew the connection.
                    workspaceStore.markPresence(pairId, receivedAt)
                    MessageStore(applicationContext).use { store ->
                        store.put(message)
                        NotificationTools.deliverPending(applicationContext, store, message)
                        val unread = store.message(message.id)?.readAt == null
                        if (!unread) {
                            NotificationTools.cancelIds(applicationContext, listOf(message.id))
                        } else if (
                            message.kind == "attention" &&
                            NotificationPreference.isEnabled(applicationContext)
                        ) {
                            NotificationTools.refreshApprovalActions(applicationContext)
                        }
                    }
                }
                processed[finalKey] = receivedAt
                NotificationTools.announceChanged(applicationContext)
                scheduleAck(credentials, messageId, sentAt ?: message.sentAt, asyncAck)
            } finally {
                inFlight.remove(flightKey)
            }
        }

        private fun scheduleAck(
            credentials: PairCredentials,
            messageId: String,
            sentAt: Long,
            asyncAck: Boolean,
        ) {
            if (asyncAck) {
                ackExecutor.execute {
                    runCatching { RelayClient.acknowledge(credentials, messageId, sentAt) }
                }
            } else {
                RelayClient.acknowledge(credentials, messageId, sentAt)
            }
        }
    }
}

object MessageFetchScheduler {
    fun enqueue(context: Context, pairId: String, messageId: String, expedited: Boolean = false) {
        val input = Data.Builder()
            .putString(MessageFetchWorker.PAIR_ID, pairId)
            .putString(MessageFetchWorker.MESSAGE_ID, messageId)
            .build()
        val work = OneTimeWorkRequestBuilder<MessageFetchWorker>()
            .setInputData(input)
            .apply {
                if (expedited && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                }
            }
            .build()
        WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
            "duckweed-message-$pairId-$messageId",
            ExistingWorkPolicy.KEEP,
            work,
        )
    }
}
