package dev.slop.duckweed.companion

import android.util.Base64
import org.json.JSONObject
import org.json.JSONArray
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.nio.charset.StandardCharsets
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.GZIPInputStream
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

object Crypto {
    private const val MAX_DECOMPRESSED_BYTES = 10 * 1024 * 1024
    private val keyCache = ConcurrentHashMap<String, SecretKeySpec>()

    private fun decode(value: String): ByteArray =
        Base64.decode(value, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    fun encode(value: ByteArray): String =
        Base64.encodeToString(value, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    private fun hmac(key: ByteArray, value: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(value)
    }

    private fun encryptionKey(input: ByteArray, pairId: String): ByteArray {
        val prk = hmac(pairId.toByteArray(StandardCharsets.UTF_8), input)
        return hmac(prk, "duckweed/mobile/encryption/v1\u0001".toByteArray(StandardCharsets.UTF_8))
    }

    private fun cachedKeySpec(masterKey: String, pairId: String): SecretKeySpec {
        val cacheKey = "$pairId:$masterKey"
        return keyCache[cacheKey] ?: SecretKeySpec(
            encryptionKey(decode(masterKey), pairId),
            "AES",
        ).also {
            if (keyCache.size > 32) keyCache.clear()
            keyCache[cacheKey] = it
        }
    }

    internal fun maybeGunzip(raw: ByteArray): ByteArray {
        if (raw.size < 2 || raw[0] != 0x1f.toByte() || raw[1] != 0x8b.toByte()) return raw
        GZIPInputStream(ByteArrayInputStream(raw)).use { input ->
            val output = ByteArrayOutputStream(raw.size * 4)
            val buffer = ByteArray(8_192)
            var total = 0
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                total += read
                check(total <= MAX_DECOMPRESSED_BYTES) { "Encrypted payload exceeded safe decompressed size" }
                output.write(buffer, 0, read)
            }
            return output.toByteArray()
        }
    }

    fun pairingProof(secret: String, pairId: String, deviceId: String, name: String): String {
        val value = "$pairId\n$deviceId\n$name".toByteArray(StandardCharsets.UTF_8)
        return encode(hmac(decode(secret), value))
    }

    fun decrypt(
        credentials: PairCredentials,
        messageId: String,
        kind: String,
        envelope: EncryptedEnvelope,
    ): CompletionRecord {
        val decrypted = decryptBytesWithSpec(
            cachedKeySpec(credentials.masterKey, credentials.pairId),
            credentials.pairId,
            messageId,
            kind,
            decode(envelope.nonce),
            decode(envelope.ciphertext),
        )
        val plain = maybeGunzip(decrypted)
        val json = JSONObject(String(plain, StandardCharsets.UTF_8))
        check(json.getInt("version") == 1 && json.getString("id") == messageId) {
            "Notification identity did not match its encrypted payload"
        }
        return CompletionRecord(
            id = messageId,
            pairId = json.optString("pairId").takeIf { it.isNotBlank() } ?: credentials.pairId,
            sentAt = json.getLong("sentAt"),
            agent = json.optString("agent", "Agent"),
            project = json.optString("project", "Duckweed"),
            projectId = json.optString("projectId").takeIf { it.isNotBlank() },
            terminalId = json.optString("terminalId").takeIf { it.isNotBlank() },
            terminalTitle = json.optString("terminalTitle").takeIf { it.isNotBlank() },
            kind = json.optString("kind", "completed"),
            response = if (json.isNull("response")) null else json.getString("response"),
            durationMs = if (json.isNull("durationMs")) null else json.getLong("durationMs"),
            soundCue = if (json.isNull("soundCue")) null else json.optInt("soundCue").takeIf { it in 0..5 },
            unreadOnDesktop = if (json.has("unreadOnDesktop")) json.optBoolean("unreadOnDesktop") else null,
            completionSeq = if (json.has("completionSeq") && !json.isNull("completionSeq")) {
                json.optLong("completionSeq")
            } else {
                null
            },
            workspace = parseWorkspace(credentials.pairId, json),
            promptTemplatesPart = PromptTemplatesJson.readPart(json),
            experienceHistoryPart = parseExperienceHistoryPart(json),
        )
    }

    fun encrypt(
        credentials: PairCredentials,
        messageId: String,
        kind: String,
        plain: ByteArray,
    ): EncryptedEnvelope {
        val nonce = ByteArray(12).also(java.security.SecureRandom()::nextBytes)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(
            Cipher.ENCRYPT_MODE,
            cachedKeySpec(credentials.masterKey, credentials.pairId),
            GCMParameterSpec(128, nonce),
        )
        cipher.updateAAD("v1\n${credentials.pairId}\n$messageId\n$kind".toByteArray(StandardCharsets.UTF_8))
        return EncryptedEnvelope(encode(nonce), encode(cipher.doFinal(plain)))
    }

    internal fun parseExperienceHistoryPart(json: JSONObject): ExperienceHistoryPart? {
        if (json.optString("kind") != "experience_history") return null
        val terminalId = json.optString("terminalId").takeIf { it.isNotBlank() } ?: return null
        val items = json.optJSONArray("items") ?: return null
        return ExperienceHistoryPart(
            terminalId = terminalId,
            sessionId = json.optString("sessionId").takeIf { it.isNotBlank() && it != "null" },
            conversationEpoch = json.optString("conversationEpoch").ifBlank { "empty" },
            revision = json.optString("revision"),
            part = json.optInt("part", 0),
            parts = json.optInt("parts", 1),
            itemsJson = items.toString(),
        )
    }

    internal fun parseRejectedCommands(pairId: String, json: JSONObject): List<RejectedCommand> {
        val rows = json.optJSONArray("rejectedCommands") ?: return emptyList()
        return (0 until rows.length()).mapNotNull { index ->
            val row = rows.optJSONObject(index) ?: return@mapNotNull null
            if (row.optString("deviceId") != pairId) return@mapNotNull null
            val id = row.optString("commandId").takeIf { it.isNotBlank() && it != "null" }
                ?: return@mapNotNull null
            val reason = row.optString("reason").takeIf { it.isNotBlank() && it != "null" }
                ?: return@mapNotNull null
            RejectedCommand(pairId, id, reason)
        }
    }

    internal fun parseWorkspace(pairId: String, json: JSONObject): WorkspaceSnapshot? {
        if (json.optString("kind") != "workspace" || !json.has("projects")) return null
        val projects = parseRemoteProjects(
            projectsJson = json.optJSONArray("projects"),
            fallbackAt = json.optLong("sentAt"),
            filterBlankIds = true,
        )
        val usageLimits = UsageLimitsJson.parse(json.optJSONArray("usageLimits") ?: JSONArray())
        return WorkspaceSnapshot(
            pairId = pairId,
            updatedAt = json.optLong("sentAt", System.currentTimeMillis()),
            projects = projects,
            usageLimits = usageLimits,
            rejectedCommands = parseRejectedCommands(pairId, json),
            maxImages = MobileImageParts.limit(json),
        )
    }

    internal fun parseRemoteProjects(
        projectsJson: JSONArray?,
        fallbackAt: Long,
        filterBlankIds: Boolean = false,
    ): List<RemoteProject> {
        val array = projectsJson ?: return emptyList()
        val parsed = (0 until array.length()).mapNotNull { projectIndex ->
            val project = array.optJSONObject(projectIndex) ?: return@mapNotNull null
            val terminalsJson = project.optJSONArray("terminals") ?: JSONArray()
            val terminals = (0 until terminalsJson.length()).mapNotNull { terminalIndex ->
                val terminal = terminalsJson.optJSONObject(terminalIndex) ?: return@mapNotNull null
                val conversationJson = terminal.optJSONArray("conversation") ?: JSONArray()
                val commandsJson = terminal.optJSONArray("commands") ?: JSONArray()
                val activityJson = terminal.optJSONArray("activity") ?: JSONArray()
                val permissionJson = terminal.optJSONObject("permission")
                val experienceJson = terminal.optJSONObject("experience")
                val agent = if (terminal.isNull("agent")) null else {
                    terminal.optString("agent").takeIf { it.isNotBlank() }
                }
                val terminalOutput = if (terminal.isNull("terminalOutput")) null else {
                    terminal.optString("terminalOutput").takeIf { it.isNotBlank() }
                }
                val mode = terminal.optString("mode").takeIf {
                    it == "terminal" || it == "conversation"
                } ?: if (terminalOutput != null || agent == null) "terminal" else "conversation"
                val inboxReview = terminal.optJSONObject("inboxReview")
                RemoteTerminal(
                    id = terminal.optString("id"),
                    title = terminal.optString("title", "Terminal"),
                    shell = terminal.optString("shell", "Terminal"),
                    agent = agent,
                    model = if (terminal.isNull("model")) null else terminal.optString("model").takeIf { it.isNotBlank() },
                    status = terminal.optString("status", "idle"),
                    mode = mode,
                    terminalColumns = terminal.optInt("terminalColumns").takeIf { it > 0 },
                    terminalRows = terminal.optInt("terminalRows").takeIf { it > 0 },
                    unreadOnDesktop = if (terminal.has("unreadOnDesktop") && !terminal.isNull("unreadOnDesktop")) {
                        terminal.optBoolean("unreadOnDesktop")
                    } else {
                        null
                    },
                    pinned = terminal.optBoolean("pinned"),
                    inbox = if (terminal.isNull("inbox")) null else terminal.optBoolean("inbox"),
                    backgroundWait = terminal.optBoolean("backgroundWait"),
                    markedUnread = terminal.optBoolean("markedUnread"),
                    completionSeq = terminal.optLong("completionSeq"),
                    readCompletionSeq = if (terminal.isNull("readCompletionSeq")) null else terminal.optLong("readCompletionSeq"),
                    commands = (0 until commandsJson.length()).mapNotNull { commandIndex ->
                        val command = commandsJson.optJSONObject(commandIndex) ?: return@mapNotNull null
                        SlashCommandJson.read(command)
                    },
                    activity = parseAgentActivities(activityJson, fallbackAt),
                    conversation = (0 until conversationJson.length()).mapNotNull { messageIndex ->
                        val message = conversationJson.optJSONObject(messageIndex) ?: return@mapNotNull null
                        val role = message.optString("role")
                        val text = message.optString("text").trim()
                        if ((role != "user" && role != "assistant") || text.isEmpty()) {
                            return@mapNotNull null
                        }
                        RemoteConversationMessage(
                            id = message.optString("id", "remote-$messageIndex"),
                            sentAt = message.optLong("sentAt", fallbackAt),
                            role = role,
                            text = text,
                            streaming = message.optBoolean("streaming", false),
                        )
                    },
                    permission = parseRemotePermission(permissionJson),
                    terminalOutput = terminalOutput,
                    experience = experienceJson?.toString(),
                    modes = experienceJson?.agentModes(),
                    experienceAgent = experienceJson?.optString("agent")?.takeIf { it.isNotBlank() && it != "null" },
                    experienceSessionId = experienceJson?.optString("sessionId")?.takeIf { it.isNotBlank() && it != "null" },
                    experienceEpoch = experienceJson?.optString("conversationEpoch")?.takeIf { it.isNotBlank() && it != "null" },
                    experienceEffort = experienceJson?.optString("effort")?.takeIf { it.isNotBlank() && it != "null" },
                    experienceNextEffort = experienceJson?.optString("nextEffort")?.takeIf { it.isNotBlank() && it != "null" },
                    history = terminal.optJSONArray("history")?.toString(),
                    historyError = terminal.optString("historyError").takeIf { it.isNotBlank() && it != "null" },
                    historyRequestId = terminal.optString("historyRequestId").takeIf { it.isNotBlank() && it != "null" },
                    scheduled = terminal.optJSONObject("scheduled")?.toString(),
                    inboxReviewUntil = inboxReview?.let { review ->
                        if (review.isNull("until")) null else review.optLong("until").takeIf { it > 0 }
                    },
                    inboxReviewSpanMs = inboxReview?.optLong("spanMs")?.takeIf { it > 0 } ?: 0,
                )
            }
            RemoteProject(
                id = project.optString("id"),
                name = project.optString("name", "Project"),
                path = project.optString("path"),
                branch = if (project.isNull("branch")) null else project.optString("branch").takeIf { it.isNotBlank() },
                color = if (project.isNull("color")) null else project.optString("color").takeIf { it.isNotBlank() },
                icon = if (project.isNull("icon")) null else project.optString("icon").takeIf { it.isNotBlank() },
                pinned = project.optBoolean("pinned"),
                available = if (project.isNull("available")) null else project.optBoolean("available"),
                terminals = if (filterBlankIds) terminals.filter { it.id.isNotBlank() } else terminals,
            )
        }
        return if (filterBlankIds) parsed.filter { it.id.isNotBlank() } else parsed
    }

    internal fun decryptBytes(
        secret: ByteArray,
        pairId: String,
        messageId: String,
        kind: String,
        nonce: ByteArray,
        ciphertext: ByteArray,
    ): ByteArray = decryptBytesWithSpec(
        SecretKeySpec(encryptionKey(secret, pairId), "AES"),
        pairId,
        messageId,
        kind,
        nonce,
        ciphertext,
    )

    private fun decryptBytesWithSpec(
        keySpec: SecretKeySpec,
        pairId: String,
        messageId: String,
        kind: String,
        nonce: ByteArray,
        ciphertext: ByteArray,
    ): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(
            Cipher.DECRYPT_MODE,
            keySpec,
            GCMParameterSpec(128, nonce),
        )
        cipher.updateAAD("v1\n$pairId\n$messageId\n$kind".toByteArray(StandardCharsets.UTF_8))
        return cipher.doFinal(ciphertext)
    }
}

internal fun JSONObject.agentModes(): AgentModes? = optJSONObject("modes")?.let {
    AgentModes(
        fast = it.opt("fast") as? Boolean,
        persistent = it.opt("persistent") as? Boolean,
        fastDisabled = it.optBoolean("fastDisabled"),
        persistentDisabled = it.optBoolean("persistentDisabled"),
    )
}
