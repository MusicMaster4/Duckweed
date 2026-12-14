package dev.slop.duckweed.companion

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.json.JSONObject

class CryptoTest {
    private fun decode(value: String): ByteArray = Base64.getUrlDecoder().decode(value)

    @Test
    fun decryptsTheRustTestVector() {
        val plain = Crypto.decryptBytes(
            secret = ByteArray(32),
            pairId = "pair-vector",
            messageId = "00000000-0000-4000-8000-000000000001",
            kind = "payload",
            nonce = decode("AAECAwQFBgcICQoL"),
            ciphertext = decode(
                "-THbvBtozACwNq8TVDZDL57l0-PY1uxSEq8aEX34X-nJx7giYUPOy-twOsawTfB1QcQ",
            ),
        )
        assertEquals("{\"version\":1,\"project\":\"Duckweed\"}", plain.toString(Charsets.UTF_8))
    }

    @Test
    fun keepsTerminalPresentationFieldsFromWorkspacePayload() {
        val snapshot = Crypto.parseWorkspace(
            "pair",
            JSONObject(
                """
                {
                  "kind":"workspace",
                  "sentAt":42,
                  "usageLimits":[{
                    "agent":"codex",
                    "label":"Codex",
                    "plan":"pro",
                    "limits":[{
                      "id":"weekly",
                      "label":"7-day limit",
                      "percent":47.4,
                      "resetsAt":1800000000000,
                      "usageHoursLeft":12.5,
                      "perHour":0.3,
                      "projectedPercent":88,
                      "runsOutAt":1803600000000,
                      "basis":"recent"
                    }]
                  }],
                  "projects":[{
                    "id":"project",
                    "name":"Duckweed",
                    "path":"C:/duckweed",
                    "branch":"main",
                    "color":"#7BE05A",
                    "icon":"rocket",
                    "pinned":true,
                    "available":true,
                    "terminals":[{
                      "id":"terminal",
                      "title":"Codex",
                      "shell":"PowerShell",
                      "agent":"Codex",
                      "model":null,
                      "status":"idle",
                      "mode":"terminal",
                      "terminalColumns":120,
                      "terminalRows":32,
                      "terminalOutput":"Codex ready",
                      "pinned":true,
                      "inbox":true,
                      "unreadOnDesktop":false,
                      "conversation":[],
                      "permission":null
                    }]
                  }]
                }
                """.trimIndent(),
            ),
        )

        assertNotNull(snapshot)
        val project = snapshot!!.projects.single()
        val terminal = project.terminals.single()
        assertEquals("#7BE05A", project.color)
        assertEquals("rocket", project.icon)
        assertEquals(true, project.pinned)
        assertEquals(true, project.available)
        assertEquals(true, terminal.pinned)
        assertEquals(true, terminal.inbox)
        assertEquals(false, terminal.unreadOnDesktop)
        assertEquals("terminal", terminal.mode)
        assertEquals(120, terminal.terminalColumns)
        assertEquals(32, terminal.terminalRows)
        assertEquals("Codex ready", terminal.terminalOutput)
        val usage = snapshot.usageLimits.single()
        assertEquals("Codex", usage.label)
        assertEquals("pro", usage.plan)
        assertEquals("7-day limit", usage.limits.single().label)
        assertEquals(47.4, usage.limits.single().percent, 0.001)
        assertEquals(1_800_000_000_000L, usage.limits.single().resetsAt)
        assertEquals(12.5, usage.limits.single().usageHoursLeft!!, 0.001)
        assertEquals(0.3, usage.limits.single().perHour!!, 0.001)
        assertEquals(88.0, usage.limits.single().projectedPercent!!, 0.001)
        assertEquals(1_803_600_000_000L, usage.limits.single().runsOutAt)
        assertEquals("recent", usage.limits.single().basis)
    }

    @Test
    fun workspaceOnlyAcceptsCompleteCommandRejectionsForItsOwnPairing() {
        val payload = JSONObject(
            """
            {
              "kind":"workspace", "projects":[],
              "rejectedCommands":[
                {"deviceId":"pair","commandId":"id1","reason":"This thread closed."},
                {"deviceId":"other","commandId":"id2","reason":"Wrong phone."},
                {"deviceId":"pair","commandId":"id3"}
              ]
            }
            """.trimIndent(),
        )
        val snapshot = Crypto.parseWorkspace("pair", payload)!!
        assertEquals(listOf(RejectedCommand("pair", "id1", "This thread closed.")), snapshot.rejectedCommands)
        payload.remove("rejectedCommands")
        assertEquals(emptyList<RejectedCommand>(), Crypto.parseWorkspace("pair", payload)!!.rejectedCommands)
    }

    @Test
    fun keepsCommandsAndDiffsFromAgentActivity() {
        val snapshot = Crypto.parseWorkspace(
            "pair",
            JSONObject(
                """
                {
                  "kind":"workspace",
                  "sentAt":42,
                  "projects":[{
                    "id":"project",
                    "name":"Duckweed",
                    "path":"C:/duckweed",
                    "terminals":[{
                      "id":"terminal",
                      "title":"Codex",
                      "shell":"PowerShell",
                      "agent":"Codex",
                      "status":"working",
                      "mode":"conversation",
                      "activity":[{
                        "id":"tool",
                        "at":40,
                        "kind":"tool",
                        "title":"Update the mobile timeline",
                        "detail":"Applied patch",
                        "command":"git diff -- app.kt",
                        "changes":[{
                          "path":"app.kt",
                          "insertions":2,
                          "deletions":1,
                          "diff":"@@\n-old\n+new"
                        }],
                        "status":"done"
                      }],
                      "conversation":[],
                      "permission":null
                    }]
                  }]
                }
                """.trimIndent(),
            ),
        )

        val project = snapshot!!.projects.single()
        assertEquals(null, project.icon)
        assertEquals(null, project.available)
        assertEquals(false, project.pinned)
        assertEquals(null, project.terminals.single().inbox)
        val activity = project.terminals.single().activity.single()
        assertEquals("git diff -- app.kt", activity.command)
        assertEquals("app.kt", activity.changes.single().path)
        assertEquals(2, activity.changes.single().insertions)
        assertEquals("@@\n-old\n+new", activity.changes.single().diff)
    }

    @Test
    fun decompressesGzippedPayloadsAndLeavesPlainJsonUntouched() {
        val plain = """{"version":1,"kind":"workspace","text":"${"hello ".repeat(200)}"}""".toByteArray(Charsets.UTF_8)
        assertEquals(String(plain, Charsets.UTF_8), String(Crypto.maybeGunzip(plain), Charsets.UTF_8))

        val out = java.io.ByteArrayOutputStream()
        java.util.zip.GZIPOutputStream(out).use { it.write(plain) }
        val gzipped = out.toByteArray()
        assertEquals(String(plain, Charsets.UTF_8), String(Crypto.maybeGunzip(gzipped), Charsets.UTF_8))
    }

    @Test
    fun parsesExperienceHistoryChunks() {
        val part = Crypto.parseExperienceHistoryPart(
            JSONObject(
                """
                {
                  "version":1,
                  "kind":"experience_history",
                  "terminalId":"t-1",
                  "sessionId":"sess-1",
                  "conversationEpoch":"msg-0",
                  "revision":"rev-1",
                  "part":0,
                  "parts":2,
                  "items":[{"id":"msg-0","kind":"user","at":10,"text":"First question"}]
                }
                """.trimIndent(),
            ),
        )
        assertNotNull(part)
        assertEquals("t-1", part!!.terminalId)
        assertEquals("sess-1", part.sessionId)
        assertEquals("msg-0", part.conversationEpoch)
        assertEquals(0, part.part)
        assertEquals(2, part.parts)
        assertEquals("First question", org.json.JSONArray(part.itemsJson).getJSONObject(0).getString("text"))
    }
}
