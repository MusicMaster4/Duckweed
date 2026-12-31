package dev.slop.duckweed.companion

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

data class ConversationDraft(
    val text: String,
    val attachments: List<MobileImageAttachment> = emptyList(),
)

class DraftStore(context: Context) {
    private val preferences = context.getSharedPreferences("duckweed-conversation-drafts", Context.MODE_PRIVATE)

    /** Images live apart so typing never rewrites them. */
    private val images = context.getSharedPreferences("duckweed-conversation-draft-images", Context.MODE_PRIVATE)

    /** Fast non-decrypting check so opening a conversation without a draft never blocks typing. */
    fun hasDraft(pairId: String, terminalId: String): Boolean {
        val k = key(pairId, terminalId)
        val cached = CACHE[k]
        if (cached != null) return cached.text.isNotEmpty() || cached.attachments.isNotEmpty()
        return preferences.contains(k) || images.contains(k)
    }

    /** Instant RAM hit when already loaded in this session. */
    fun peek(pairId: String, terminalId: String): ConversationDraft? = CACHE[key(pairId, terminalId)]

    fun load(pairId: String, terminalId: String): ConversationDraft {
        val k = key(pairId, terminalId)
        CACHE[k]?.let { return it }
        val json = runCatching {
            preferences.getString(k, null)?.let { JSONObject(String(SecretStore.decryptLocal(it), Charsets.UTF_8)) }
        }.getOrNull()
        val saved = runCatching {
            images.getString(k, null)?.let { stored ->
                val rows = JSONArray(String(SecretStore.decryptLocal(stored), Charsets.UTF_8))
                (0 until rows.length()).map { readImage(rows.getJSONObject(it)) }
            }
        }.getOrNull()
        if (saved != null) SAVED_IMAGES[k] = saved.map { it.id }
        // Older versions kept their single image next to the text.
        val attachments = saved ?: listOfNotNull(
            runCatching { json?.optJSONObject("attachment")?.let(::readImage) }.getOrNull(),
        )
        val loaded = ConversationDraft(json?.optString("text").orEmpty(), attachments)
        CACHE[k] = loaded
        return loaded
    }

    fun save(pairId: String, terminalId: String, draft: ConversationDraft) {
        if (draft.text.isBlank() && draft.attachments.isEmpty()) {
            clear(pairId, terminalId)
            return
        }
        val k = key(pairId, terminalId)
        CACHE[k] = draft
        val json = JSONObject().put("text", draft.text)
        val encrypted = SecretStore.encryptLocal(json.toString().toByteArray(Charsets.UTF_8))
        saveImages(k, draft.attachments.filter { it.dataUrl != null })
        preferences.edit().putString(k, encrypted).apply()
    }

    private fun saveImages(k: String, attachments: List<MobileImageAttachment>) {
        val ids = attachments.map { it.id }
        if (SAVED_IMAGES[k] == ids) return
        if (attachments.isEmpty()) {
            if (images.contains(k)) images.edit().remove(k).apply()
        } else {
            val rows = JSONArray()
            attachments.forEach { attachment ->
                rows.put(
                    JSONObject()
                        .put("id", attachment.id)
                        .put("name", attachment.name)
                        .put("mimeType", attachment.mimeType)
                        .put("dataUrl", attachment.dataUrl)
                        .put("thumbnailDataUrl", attachment.thumbnailDataUrl)
                        .put("size", attachment.size),
                )
            }
            images.edit().putString(k, SecretStore.encryptLocal(rows.toString().toByteArray(Charsets.UTF_8))).apply()
        }
        SAVED_IMAGES[k] = ids
    }

    private fun readImage(json: JSONObject) = MobileImageTools.withThumbnail(
        MobileImageAttachment(
            id = json.getString("id"),
            name = json.getString("name"),
            mimeType = json.getString("mimeType"),
            dataUrl = json.getString("dataUrl"),
            size = json.getInt("size"),
            thumbnailDataUrl = json.optString("thumbnailDataUrl").takeIf { it.startsWith("data:image/") },
        ),
    )

    fun clear(pairId: String, terminalId: String) {
        val k = key(pairId, terminalId)
        CACHE[k] = EMPTY
        saveImages(k, emptyList())
        preferences.edit().remove(k).apply()
    }

    private fun key(pairId: String, terminalId: String): String = "$pairId:$terminalId"

    companion object {
        private val EMPTY = ConversationDraft("")
        private val CACHE = ConcurrentHashMap<String, ConversationDraft>()

        /** Image ids already on disk for each draft. */
        private val SAVED_IMAGES = ConcurrentHashMap<String, List<String>>()
        // Preserve save/clear/load order across Activity recreation.
        val io = Executors.newSingleThreadExecutor()
    }
}
