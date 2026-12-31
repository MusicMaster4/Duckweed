package dev.slop.duckweed.companion

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class MobileImagePartsTest {
    private fun image(id: String, chars: Int) =
        MobileImageAttachment(id, "$id.jpg", "image/jpeg", "a".repeat(chars), chars)

    @Test
    fun splitsImagesByBudgetWithoutReorderingOrDroppingAny() {
        val images = listOf(image("a", 40), image("b", 50), image("c", 20), image("d", 100), image("e", 1))
        val parts = MobileImageParts.split(images, budget = 100)
        assertEquals(listOf(listOf("a", "b"), listOf("c"), listOf("d"), listOf("e")), parts.map { part -> part.map { it.id } })
        assertTrue(MobileImageParts.split(emptyList()).isEmpty())
    }

    @Test
    fun aFullSetOfLargestImagesStaysInsideTheRelayEnvelope() {
        // The phone compresses every image to 115 KB. A JPEG data URL also has
        // slashes, which JSON on Android escapes, so allow for that overhead.
        val largest = "data:image/jpeg;base64,".length + (115 * 1024 + 2) / 3 * 4
        val images = (0 until MobileImageParts.MAX_PROMPT_IMAGES).map { image("image-$it", largest) }
        MobileImageParts.split(images).forEach { part ->
            val bytes = MobileImageParts.write(part).toString().toByteArray().size
            assertTrue(bytes * 1.05 < 240_000)
        }
    }

    @Test
    fun refusesImagesWhoseDataIsGone() {
        assertThrows(IllegalStateException::class.java) {
            MobileImageParts.write(listOf(image("a", 1).copy(dataUrl = null)))
        }
    }

    @Test
    fun olderDesktopsKeepTheSingleImageLimit() {
        assertEquals(1, MobileImageParts.limit(JSONObject()))
        assertEquals(10, MobileImageParts.limit(JSONObject().put("maxImages", 10)))
        assertEquals(10, MobileImageParts.limit(JSONObject().put("maxImages", 50)))
        assertEquals(1, MobileImageParts.limit(JSONObject().put("maxImages", 0)))
    }
}
