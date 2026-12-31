package dev.slop.duckweed.companion

import org.json.JSONArray
import org.json.JSONObject

/** How prompt images travel to the desktop. */
object MobileImageParts {
    /** Same limit as the desktop composer. */
    const val MAX_PROMPT_IMAGES = 10

    /**
     * One relay envelope holds 240,000 bytes of plain text. Leave room for the
     * command fields, JSON escaping, and long file names.
     */
    const val MAX_PART_CHARS = 200_000

    /** Group images into as few envelopes as possible, keeping their order. */
    fun split(attachments: List<MobileImageAttachment>, budget: Int = MAX_PART_CHARS): List<List<MobileImageAttachment>> {
        val parts = mutableListOf<MutableList<MobileImageAttachment>>()
        var used = 0
        attachments.forEach { attachment ->
            val size = attachment.dataUrl?.length ?: 0
            if (parts.isEmpty() || used + size > budget) {
                parts += mutableListOf<MobileImageAttachment>()
                used = 0
            }
            parts.last() += attachment
            used += size
        }
        return parts
    }

    fun write(attachments: List<MobileImageAttachment>): JSONArray = JSONArray().apply {
        attachments.forEach { attachment ->
            val dataUrl = attachment.dataUrl ?: error("The selected image is no longer available.")
            put(
                JSONObject()
                    .put("id", attachment.id)
                    .put("name", attachment.name)
                    .put("mimeType", attachment.mimeType)
                    .put("dataUrl", dataUrl)
                    .put("size", attachment.size),
            )
        }
    }

    /** Desktops that predate multiple images do not report a limit and accept one. */
    fun limit(json: JSONObject): Int = json.optInt("maxImages", 1).coerceIn(1, MAX_PROMPT_IMAGES)
}
