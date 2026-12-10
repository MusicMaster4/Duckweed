package dev.slop.duckweed.companion

import android.content.Context
import android.util.LruCache
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream

/**
 * Local encrypted, gzipped cache of full rich conversation transcripts per terminal.
 *
 * Workspace snapshots carry the newest tail for fast sync, while background
 * `experience_history` chunks backfill older items. Merging both here keeps
 * the entire conversation immediately available across tab switches and restarts.
 */
class ExperienceStore(context: Context) {
    private val directory = File(context.applicationContext.filesDir, "experience-cache")

    data class CachedExperience(
        val epoch: String,
        val itemsJson: String,
        val itemCount: Int,
        val version: Long,
    )

    fun mergeFromWorkspace(snapshot: WorkspaceSnapshot) {
        snapshot.projects.forEach { project ->
            project.terminals.forEach { terminal ->
                val raw = terminal.experience ?: return@forEach
                runCatching {
                    val json = JSONObject(raw)
                    val items = json.optJSONArray("items") ?: return@forEach
                    if (items.length() == 0) return@forEach
                    val epoch = json.optString("conversationEpoch").ifBlank { "empty" }
                    mergeItems(snapshot.pairId, terminal.id, epoch, items, incomingIsOlder = false)
                }
            }
        }
    }

    fun mergeHistoryChunk(pairId: String, part: ExperienceHistoryPart) {
        runCatching {
            val items = JSONArray(part.itemsJson)
            if (items.length() == 0) return
            mergeItems(pairId, part.terminalId, part.conversationEpoch, items, incomingIsOlder = true)
        }
    }

    /** Fast RAM lookup safe for UI rendering when already warmed in memory. */
    fun peekItemsJson(pairId: String, terminalId: String, expectedEpoch: String?): String? {
        val cached = MEMORY_CACHE.get(cacheKey(pairId, terminalId)) ?: return null
        return cached.itemsJson.takeIf { epochCompatible(cached.epoch, expectedEpoch) }
    }

    /** Full lookup (RAM -> encrypted gzipped disk cache). Run on a background thread. */
    fun loadItemsJson(pairId: String, terminalId: String, expectedEpoch: String?): String? {
        val key = cacheKey(pairId, terminalId)
        MEMORY_CACHE.get(key)?.let { cached ->
            return cached.itemsJson.takeIf { epochCompatible(cached.epoch, expectedEpoch) }
        }
        val loaded = synchronized(STORE_LOCK) { readFromDiskLocked(pairId, terminalId) } ?: return null
        MEMORY_CACHE.put(key, loaded)
        return loaded.itemsJson.takeIf { epochCompatible(loaded.epoch, expectedEpoch) }
    }

    fun removePair(pairId: String) {
        synchronized(STORE_LOCK) {
            val prefix = "$pairId:"
            MEMORY_CACHE.snapshot().keys.filter { it.startsWith(prefix) }.forEach { MEMORY_CACHE.remove(it) }
            val pairPrefix = "${hash(pairId)}_"
            directory.listFiles()?.filter { it.name.startsWith(pairPrefix) }?.forEach { it.delete() }
        }
    }

    private fun mergeItems(
        pairId: String,
        terminalId: String,
        incomingEpoch: String,
        incoming: JSONArray,
        incomingIsOlder: Boolean,
    ) {
        val key = cacheKey(pairId, terminalId)
        synchronized(STORE_LOCK) {
            val existing = MEMORY_CACHE.get(key) ?: readFromDiskLocked(pairId, terminalId)
            val reset = existing != null &&
                existing.epoch != "empty" &&
                incomingEpoch != "empty" &&
                existing.epoch != incomingEpoch
            val nextEpoch = when {
                incomingEpoch != "empty" -> incomingEpoch
                reset -> "empty"
                else -> existing?.epoch ?: "empty"
            }
            val existingItems = if (reset || existing == null) JSONArray() else JSONArray(existing.itemsJson)
            val orderedIds = LinkedHashMap<String, Int>()
            val byId = LinkedHashMap<String, JSONObject>()
            var seq = 0

            fun addArray(array: JSONArray, overwrite: Boolean) {
                for (index in 0 until array.length()) {
                    val item = array.optJSONObject(index) ?: continue
                    val id = item.optString("id")
                    if (id.isBlank()) continue
                    if (!orderedIds.containsKey(id)) orderedIds[id] = seq++
                    if (overwrite || !byId.containsKey(id)) byId[id] = item
                }
            }

            if (incomingIsOlder) {
                addArray(incoming, overwrite = true)
                addArray(existingItems, overwrite = true)
            } else {
                addArray(existingItems, overwrite = true)
                addArray(incoming, overwrite = true)
            }

            val sorted = byId.values.sortedWith(
                compareBy<JSONObject> { it.optLong("at", 0L) }
                    .thenBy { orderedIds[it.optString("id")] ?: 0 },
            )
            val bounded = if (sorted.size > MAX_ITEMS) sorted.takeLast(MAX_ITEMS) else sorted
            val mergedArray = JSONArray()
            bounded.forEach { mergedArray.put(it) }
            val nextJson = mergedArray.toString()

            if (!reset && existing != null && existing.epoch == nextEpoch && existing.itemsJson == nextJson) {
                return
            }
            val version = GENERATION.incrementAndGet()
            val entry = CachedExperience(nextEpoch, nextJson, bounded.size, version)
            MEMORY_CACHE.put(key, entry)
            writeToDiskLocked(pairId, terminalId, entry)
        }
    }

    private fun readFromDiskLocked(pairId: String, terminalId: String): CachedExperience? {
        val file = fileFor(pairId, terminalId)
        if (!file.exists()) return null
        return runCatching {
            val encrypted = file.readText(Charsets.UTF_8)
            val plain = gunzip(SecretStore.decryptLocal(encrypted))
            val json = JSONObject(String(plain, Charsets.UTF_8))
            val epoch = json.optString("epoch").ifBlank { "empty" }
            val items = json.optJSONArray("items") ?: JSONArray()
            CachedExperience(epoch, items.toString(), items.length(), GENERATION.get())
        }.getOrNull()
    }

    private fun writeToDiskLocked(pairId: String, terminalId: String, entry: CachedExperience) {
        runCatching {
            if (!directory.exists()) directory.mkdirs()
            val payload = JSONObject()
                .put("epoch", entry.epoch)
                .put("items", JSONArray(entry.itemsJson))
                .toString()
                .toByteArray(Charsets.UTF_8)
            val encrypted = SecretStore.encryptLocal(gzip(payload))
            val target = fileFor(pairId, terminalId)
            val tmp = File(directory, "${target.name}.tmp")
            tmp.writeText(encrypted, Charsets.UTF_8)
            if (!tmp.renameTo(target)) {
                target.writeText(encrypted, Charsets.UTF_8)
                tmp.delete()
            }
        }
    }

    private fun fileFor(pairId: String, terminalId: String): File =
        File(directory, "${hash(pairId)}_${hash(terminalId)}.bin")

    private fun cacheKey(pairId: String, terminalId: String): String = "$pairId:$terminalId"

    private fun epochCompatible(storedEpoch: String, expectedEpoch: String?): Boolean =
        expectedEpoch == null || expectedEpoch == "empty" || storedEpoch == "empty" || storedEpoch == expectedEpoch

    private fun gzip(input: ByteArray): ByteArray {
        val output = ByteArrayOutputStream(input.size / 3)
        GZIPOutputStream(output).use { it.write(input) }
        return output.toByteArray()
    }

    private fun gunzip(input: ByteArray): ByteArray {
        if (input.size < 2 || input[0] != 0x1f.toByte() || input[1] != 0x8b.toByte()) return input
        GZIPInputStream(ByteArrayInputStream(input)).use { stream ->
            return stream.readBytes()
        }
    }

    private fun hash(value: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(value.toByteArray(Charsets.UTF_8))
            .take(8)
            .joinToString("") { "%02x".format(it) }

    companion object {
        private const val MAX_ITEMS = 5_000
        private val STORE_LOCK = Any()
        val GENERATION = AtomicLong(0L)
        private val MEMORY_CACHE = object : LruCache<String, CachedExperience>(16) {
            override fun sizeOf(key: String, value: CachedExperience): Int = 1
        }
    }
}
