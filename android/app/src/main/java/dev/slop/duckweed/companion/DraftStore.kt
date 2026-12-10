package dev.slop.duckweed.companion

import android.content.Context
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

data class ConversationDraft(
    val text: String,
    val attachment: MobileImageAttachment?,
)

class DraftStore(context: Context) {
    private val preferences = context.getSharedPreferences("duckweed-conversation-drafts", Context.MODE_PRIVATE)

    /** Fast non-decrypting check so opening a conversation without a draft never blocks typing. */
    fun hasDraft(pairId: String, terminalId: String): Boolean {
        val k = key(pairId, terminalId)
        val cached = CACHE[k]
        if (cached != null) return cached.text.isNotEmpty() || cached.attachment != null
        return preferences.contains(k)
    }

    /** Instant RAM hit when already loaded in this session. */
    fun peek(pairId: String, terminalId: String): ConversationDraft? = CACHE[key(pairId, terminalId)]

    fun load(pairId: String, terminalId: String): ConversationDraft {
        val k = key(pairId, terminalId)
        CACHE[k]?.let { return it }
        val loaded = runCatching {
            val stored = preferences.getString(k, null)
                ?: return@runCatching ConversationDraft("", null)
            val json = JSONObject(String(SecretStore.decryptLocal(stored), Charsets.UTF_8))
            ConversationDraft(
                text = json.optString("text"),
                attachment = json.optJSONObject("attachment")?.let { attachment ->
                    MobileImageAttachment(
                        id = attachment.getString("id"),
                        name = attachment.getString("name"),
                        mimeType = attachment.getString("mimeType"),
                        dataUrl = attachment.getString("dataUrl"),
                        size = attachment.getInt("size"),
                    )
                },
            )
        }.getOrElse { ConversationDraft("", null) }
        CACHE[k] = loaded
        return loaded
    }

    fun save(pairId: String, terminalId: String, draft: ConversationDraft) {
        if (draft.text.isBlank() && draft.attachment == null) {
            clear(pairId, terminalId)
            return
        }
        val k = key(pairId, terminalId)
        CACHE[k] = draft
        val json = JSONObject().put("text", draft.text)
        draft.attachment?.let { attachment ->
            val dataUrl = attachment.dataUrl ?: return@let
            json.put(
                "attachment",
                JSONObject()
                    .put("id", attachment.id)
                    .put("name", attachment.name)
                    .put("mimeType", attachment.mimeType)
                    .put("dataUrl", dataUrl)
                    .put("size", attachment.size),
            )
        }
        val encrypted = SecretStore.encryptLocal(json.toString().toByteArray(Charsets.UTF_8))
        preferences.edit().putString(k, encrypted).apply()
    }

    fun clear(pairId: String, terminalId: String) {
        val k = key(pairId, terminalId)
        CACHE[k] = EMPTY
        preferences.edit().remove(k).apply()
    }

    private fun key(pairId: String, terminalId: String): String = "$pairId:$terminalId"

    companion object {
        private val EMPTY = ConversationDraft("", null)
        private val CACHE = ConcurrentHashMap<String, ConversationDraft>()
        // Preserve save/clear/load order across Activity recreation.
        val io = Executors.newSingleThreadExecutor()
    }
}
