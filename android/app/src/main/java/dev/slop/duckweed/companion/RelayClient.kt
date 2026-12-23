package dev.slop.duckweed.companion

import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.SecureRandom
import java.util.UUID

class RelayHttpException(val status: Int, message: String) : IOException(message)

object RelayClient {
    private val tokenPattern = Regex("^[A-Za-z0-9_-]{32,256}$")

    data class PairingCode(
        val relayUrl: String,
        val pairId: String,
        val registrationToken: String,
        val secret: String,
    )

    fun parsePairingCode(raw: String): PairingCode {
        val json = JSONObject(raw)
        require(json.getInt("version") == 1) { "This pairing code uses an unsupported version." }
        val relayUrl = json.getString("relayUrl").trimEnd('/')
        val pairId = json.getString("pairId")
        val registrationToken = json.getString("registrationToken")
        val secret = json.getString("secret")
        val expiresAt = json.getLong("expiresAt")
        require(relayUrl.startsWith("https://")) { "Pairing requires a secure HTTPS relay." }
        require(runCatching { UUID.fromString(pairId) }.isSuccess) { "The pairing identifier is invalid." }
        require(tokenPattern.matches(registrationToken) && tokenPattern.matches(secret)) {
            "The pairing code is incomplete."
        }
        require(expiresAt > System.currentTimeMillis()) { "This pairing code has expired." }
        return PairingCode(relayUrl, pairId, registrationToken, secret)
    }

    private fun randomToken(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return Crypto.encode(bytes)
    }

    private fun deviceName(): String {
        val manufacturer = Build.MANUFACTURER.trim().replaceFirstChar { it.uppercase() }
        val model = Build.MODEL.trim()
        return "$manufacturer $model".trim().take(80)
    }

    fun register(code: PairingCode, fcmToken: String): PairCredentials {
        val deviceId = UUID.randomUUID().toString()
        val receiveToken = randomToken()
        val name = deviceName()
        val proof = Crypto.pairingProof(code.secret, code.pairId, deviceId, name)
        request(
            method = "POST",
            url = "${code.relayUrl}/v1/pairings/${code.pairId}/register",
            payload = JSONObject()
                .put("registrationToken", code.registrationToken)
                .put("receiveToken", receiveToken)
                .put("fcmToken", fcmToken)
                .put("deviceId", deviceId)
                .put("name", name)
                .put("proof", proof),
        )
        return PairCredentials(
            pairId = code.pairId,
            relayUrl = code.relayUrl,
            masterKey = code.secret,
            receiveToken = receiveToken,
            deviceId = deviceId,
            deviceName = name,
        )
    }

    fun refreshFcmToken(credentials: PairCredentials, fcmToken: String) {
        request(
            method = "PUT",
            url = "${credentials.relayUrl}/v1/pairings/${credentials.pairId}/device",
            bearer = credentials.receiveToken,
            payload = JSONObject().put("fcmToken", fcmToken),
        )
    }

    fun disconnect(credentials: PairCredentials) {
        request(
            method = "DELETE",
            url = "${credentials.relayUrl}/v1/pairings/${credentials.pairId}/device",
            bearer = credentials.receiveToken,
        )
    }

    fun fetch(credentials: PairCredentials, messageId: String): EncryptedEnvelope {
        val result = request(
            method = "GET",
            url = "${credentials.relayUrl}/v1/pairings/${credentials.pairId}/messages/$messageId",
            bearer = credentials.receiveToken,
        )
        val payload = result.getJSONObject("payload")
        return EncryptedEnvelope(
            nonce = payload.getString("nonce"),
            ciphertext = payload.getString("ciphertext"),
        )
    }

    data class PendingMessage(val id: String, val sentAt: Long, val payload: EncryptedEnvelope? = null)

    data class PendingPage(val messages: List<PendingMessage>, val hasMore: Boolean)

    /** Recover relay payloads even when Android or FCM dropped the wake-up push. */
    fun pendingMessages(credentials: PairCredentials): PendingPage {
        val result = request(
            method = "GET",
            url = "${credentials.relayUrl}/v1/pairings/${credentials.pairId}/messages?inline=1",
            bearer = credentials.receiveToken,
        )
        val messages = result.optJSONArray("messages") ?: JSONArray()
        val pending = (0 until messages.length()).mapNotNull { index ->
            val message = messages.optJSONObject(index) ?: return@mapNotNull null
            val id = message.optString("messageId")
            if (runCatching { UUID.fromString(id) }.isFailure) return@mapNotNull null
            PendingMessage(id, message.optLong("sentAt"), message.optJSONObject("payload")?.let {
                EncryptedEnvelope(it.getString("nonce"), it.getString("ciphertext"))
            })
        }
        return PendingPage(pending, result.optBoolean("hasMore", false))
    }

    fun acknowledge(credentials: PairCredentials, messageId: String, sentAt: Long) {
        request(
            method = "DELETE",
            url = "${credentials.relayUrl}/v1/pairings/${credentials.pairId}/messages/$messageId?sentAt=$sentAt",
            bearer = credentials.receiveToken,
        )
    }

    data class SentCommand(val id: String)

    fun sendCommand(
        credentials: PairCredentials,
        projectId: String,
        terminalId: String,
        text: String,
        attachments: List<MobileImageAttachment> = emptyList(),
        commandId: String = UUID.randomUUID().toString(),
        sentAt: Long = System.currentTimeMillis(),
        expectedMode: String,
    ): SentCommand {
        require(expectedMode == "conversation" || expectedMode == "terminal")
        return sendEncryptedCommand(
            credentials,
            JSONObject()
                .put("kind", "input")
                .put("expectedMode", expectedMode)
                .put("projectId", projectId)
                .put("terminalId", terminalId)
                .put("text", text)
                .withImages(credentials, terminalId, attachments, commandId),
            commandId,
            sentAt,
        )
    }

    fun sendApproval(
        credentials: PairCredentials,
        projectId: String,
        terminalId: String,
        permissionId: String,
        optionId: String,
    ): SentCommand = sendEncryptedCommand(
        credentials,
        JSONObject()
            .put("kind", "approval")
            .put("projectId", projectId)
            .put("terminalId", terminalId)
            .put("permissionId", permissionId)
            .put("optionId", optionId),
    )

    fun sendQuestionAnswers(
        credentials: PairCredentials,
        projectId: String,
        terminalId: String,
        permissionId: String,
        answers: List<RemoteQuestionAnswer>,
    ): SentCommand = sendEncryptedCommand(
        credentials,
        JSONObject()
            .put("kind", "question")
            .put("projectId", projectId)
            .put("terminalId", terminalId)
            .put("permissionId", permissionId)
            .put(
                "answers",
                JSONArray().apply {
                    answers.forEach { answer ->
                        put(
                            JSONObject()
                                .put("questionId", answer.questionId)
                                .put("labels", JSONArray(answer.labels))
                                .put("custom", answer.custom),
                        )
                    }
                },
            ),
    )

    fun sendRead(
        credentials: PairCredentials,
        terminalId: String,
        completionSeq: Long?,
        commandId: String,
    ): SentCommand = sendEncryptedCommand(
        credentials,
        JSONObject()
            .put("kind", "read")
            .put("terminalId", terminalId)
            .apply {
                if (completionSeq != null) put("completionSeq", completionSeq)
            },
        commandId,
    )

    /** Settle a thread or mark it unread, like the desktop sidebar buttons. */
    fun inboxAction(
        credentials: PairCredentials,
        terminalId: String,
        action: String,
    ): SentCommand = sendEncryptedCommand(
        credentials,
        JSONObject()
            .put("kind", "inbox")
            .put("terminalId", terminalId)
            .put("action", action),
    )

    fun createTerminal(
        credentials: PairCredentials,
        projectId: String,
        command: String,
        terminalId: String? = null,
        commandId: String = UUID.randomUUID().toString(),
    ): SentCommand = sendEncryptedCommand(
        credentials,
        JSONObject()
            .put("kind", "create_terminal")
            .put("projectId", projectId)
            .put("text", command)
            .apply {
                if (!terminalId.isNullOrBlank()) put("terminalId", terminalId)
            },
        commandId,
    )

    fun closeTerminal(
        credentials: PairCredentials,
        terminalId: String,
    ): SentCommand = sendEncryptedCommand(
        credentials,
        JSONObject()
            .put("kind", "close_terminal")
            .put("terminalId", terminalId),
    )

    fun agentControl(
        credentials: PairCredentials, terminalId: String, action: String, value: String? = null,
        text: String? = null, scheduledAt: Long? = null, targetTerminalId: String? = null,
        attachments: List<MobileImageAttachment> = emptyList(),
        commandId: String = UUID.randomUUID().toString(),
    ): SentCommand = sendEncryptedCommand(credentials, JSONObject()
        .put("kind", "agent_control").put("terminalId", terminalId)
        .put("action", action).put("value", value).put("text", text)
        .put("scheduledAt", scheduledAt).put("targetTerminalId", targetTerminalId)
        .withImages(credentials, terminalId, attachments, commandId), commandId)

    /**
     * A single image travels inside its prompt. More than one would not fit in
     * a relay envelope, so they go first and the prompt only names them. The
     * desktop refuses the prompt if any of them is missing.
     */
    private fun JSONObject.withImages(
        credentials: PairCredentials,
        terminalId: String,
        attachments: List<MobileImageAttachment>,
        commandId: String,
    ): JSONObject {
        require(attachments.size <= MobileImageParts.MAX_PROMPT_IMAGES) {
            "You can attach up to ${MobileImageParts.MAX_PROMPT_IMAGES} images."
        }
        if (attachments.size <= 1) return put("images", MobileImageParts.write(attachments))
        MobileImageParts.split(attachments).forEach { part ->
            sendEncryptedCommand(
                credentials,
                JSONObject()
                    .put("kind", "image_part")
                    .put("terminalId", terminalId)
                    .put("parentId", commandId)
                    .put("images", MobileImageParts.write(part)),
            )
        }
        return put("images", JSONArray()).put("imageIds", JSONArray(attachments.map { it.id }))
    }

    private fun clientCaps(): JSONArray = JSONArray().put("gzip").put("history")

    private fun sendEncryptedCommand(
        credentials: PairCredentials,
        fields: JSONObject,
        commandId: String = UUID.randomUUID().toString(),
        sentAt: Long = System.currentTimeMillis(),
    ): SentCommand {
        val plain = fields
            .put("version", 1)
            .put("id", commandId)
            .put("sentAt", sentAt)
            .put("caps", clientCaps())
            .toString()
            .toByteArray(Charsets.UTF_8)
        val encrypted = Crypto.encrypt(credentials, commandId, "command", plain)
        request(
            method = "POST",
            url = "${credentials.relayUrl}/v1/pairings/${credentials.pairId}/commands",
            bearer = credentials.receiveToken,
            payload = JSONObject()
                .put("commandId", commandId)
                .put("sentAt", sentAt)
                .put(
                    "payload",
                    JSONObject()
                        .put("nonce", encrypted.nonce)
                        .put("ciphertext", encrypted.ciphertext),
                ),
        )
        return SentCommand(commandId)
    }

    fun isCommandPending(credentials: PairCredentials, commandId: String): Boolean =
        request(
            method = "GET",
            url = "${credentials.relayUrl}/v1/pairings/${credentials.pairId}/commands/$commandId",
            bearer = credentials.receiveToken,
        ).optBoolean("pending", false)

    fun requestWorkspaceRefresh(credentials: PairCredentials, terminalId: String? = null) {
        val commandId = UUID.randomUUID().toString()
        val sentAt = System.currentTimeMillis()
        val plain = JSONObject()
            .put("version", 1)
            .put("id", commandId)
            .put("sentAt", sentAt)
            .put("kind", "refresh")
            .put("terminalId", terminalId)
            .put("caps", clientCaps())
            .toString()
            .toByteArray(Charsets.UTF_8)
        val encrypted = Crypto.encrypt(credentials, commandId, "command", plain)
        request(
            method = "POST",
            url = "${credentials.relayUrl}/v1/pairings/${credentials.pairId}/commands",
            bearer = credentials.receiveToken,
            payload = JSONObject()
                .put("commandId", commandId)
                .put("sentAt", sentAt)
                .put(
                    "payload",
                    JSONObject()
                        .put("nonce", encrypted.nonce)
                        .put("ciphertext", encrypted.ciphertext),
                ),
        )
    }

    private fun request(
        method: String,
        url: String,
        bearer: String? = null,
        payload: JSONObject? = null,
    ): JSONObject {
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 5_000
            readTimeout = 8_000
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Connection", "keep-alive")
            setRequestProperty("User-Agent", "DuckweedCompanion/${BuildConfig.VERSION_NAME}")
            if (bearer != null) setRequestProperty("Authorization", "Bearer $bearer")
            if (payload != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        try {
            if (payload != null) {
                val bytes = payload.toString().toByteArray(Charsets.UTF_8)
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
            }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            // Fully draining and closing the stream without calling disconnect()
            // allows Android's HTTP/2 + TLS pool to reuse the warm socket.
            val content = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (status !in 200..299) {
                val detail = runCatching { JSONObject(content).optString("error") }.getOrNull()
                throw RelayHttpException(status, detail?.takeIf { it.isNotBlank() } ?: "Relay returned HTTP $status")
            }
            return if (content.isBlank()) JSONObject() else JSONObject(content)
        } catch (error: IOException) {
            connection.disconnect()
            throw error
        }
    }
}
