package dev.slop.duckweed.companion

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

class WorkspaceStore(private val context: Context) {
    private val preferences = context.getSharedPreferences("duckweed-workspaces", Context.MODE_PRIVATE)
    private val presence = context.getSharedPreferences("duckweed-workspace-presence", Context.MODE_PRIVATE)
    private val metadata = context.getSharedPreferences("duckweed-workspace-meta", Context.MODE_PRIVATE)

    fun put(snapshot: WorkspaceSnapshot, receivedAt: Long = System.currentTimeMillis()): Boolean =
        synchronized(STORE_LOCK) { putLocked(snapshot, receivedAt) }

    private fun putLocked(snapshot: WorkspaceSnapshot, receivedAt: Long): Boolean {
        val cached = CACHE[snapshot.pairId]?.second
        val currentState = when {
            metadata.contains(snapshot.pairId) -> Pair(
                metadata.getLong(snapshot.pairId, 0L),
                maxOf(cached?.presenceAt ?: 0L, presence.getLong(snapshot.pairId, 0L)),
            )
            cached != null -> Pair(cached.updatedAt, maxOf(cached.presenceAt ?: 0L, presence.getLong(snapshot.pairId, 0L)))
            else -> preferences.getString(snapshot.pairId, null)?.let { stored ->
                runCatching {
                    val json = JSONObject(String(SecretStore.decryptLocal(stored), Charsets.UTF_8))
                    val updatedAt = json.optLong("updatedAt")
                    val presenceAt = if (json.has("presenceAt") && !json.isNull("presenceAt")) {
                        json.optLong("presenceAt")
                    } else {
                        updatedAt
                    }
                    Pair(updatedAt, presenceAt)
                }.getOrNull()
            }
        }
        val currentUpdatedAt = currentState?.first ?: 0L
        if (currentUpdatedAt > snapshot.updatedAt) return false
        val presenceAt = maxOf(
            currentState?.second ?: 0L,
            snapshot.presenceAt ?: 0L,
            receivedAt,
        )
        val projects = JSONArray()
        snapshot.projects.forEach { project ->
            val terminals = JSONArray()
            project.terminals.forEach { terminal ->
                val conversation = JSONArray()
                terminal.conversation.forEach { message ->
                    conversation.put(
                        JSONObject()
                            .put("id", message.id)
                            .put("sentAt", message.sentAt)
                            .put("role", message.role)
                            .put("text", message.text)
                            .put("streaming", message.streaming),
                    )
                }
                val commands = JSONArray().apply {
                    terminal.commands.forEach { command ->
                        put(SlashCommandJson.write(command))
                    }
                }
                val activity = JSONArray().apply {
                    terminal.activity.forEach { item ->
                        put(
                            JSONObject()
                                .put("id", item.id)
                                .put("at", item.at)
                                .put("kind", item.kind)
                                .put("title", item.title)
                                .put("detail", item.detail)
                                .put("command", item.command)
                                .put(
                                    "changes",
                                    JSONArray().apply {
                                        item.changes.forEach { change ->
                                            put(
                                                JSONObject()
                                                    .put("path", change.path)
                                                    .put("insertions", change.insertions)
                                                    .put("deletions", change.deletions)
                                                    .put("diff", change.diff),
                                            )
                                        }
                                    },
                                )
                                .put("planType", item.planType)
                                .put(
                                    "steps",
                                    JSONArray().apply {
                                        item.steps.forEach { step ->
                                            put(JSONObject().put("text", step.text).put("status", step.status))
                                        }
                                    },
                                )
                                .put("status", item.status),
                        )
                    }
                }
                val permission = terminal.permission?.let { pending ->
                    JSONObject()
                        .put("id", pending.id)
                        .put("kind", pending.kind)
                        .put("title", pending.title)
                        .put("detail", pending.detail)
                        .put("command", pending.command)
                        .put(
                            "options",
                            JSONArray().apply {
                                pending.options.forEach { option ->
                                    put(
                                        JSONObject()
                                            .put("id", option.id)
                                            .put("label", option.label)
                                            .put("kind", option.kind),
                                    )
                                }
                            },
                        )
                        .put(
                            "questions",
                            JSONArray().apply {
                                pending.questions.forEach { question ->
                                    put(
                                        JSONObject()
                                            .put("id", question.id)
                                            .put("header", question.header)
                                            .put("question", question.question)
                                            .put("multiSelect", question.multiSelect)
                                            .put(
                                                "options",
                                                JSONArray().apply {
                                                    question.options.forEach { option ->
                                                        put(
                                                            JSONObject()
                                                                .put("id", option.id)
                                                                .put("label", option.label)
                                                                .put("description", option.description)
                                                                .put("preview", option.preview),
                                                        )
                                                    }
                                                },
                                            ),
                                    )
                                }
                            },
                        )
                }
                terminals.put(
                    JSONObject()
                        .put("id", terminal.id)
                        .put("title", terminal.title)
                        .put("shell", terminal.shell)
                        .put("agent", terminal.agent)
                        .put("model", terminal.model)
                        .put("status", terminal.status)
                        .put("mode", terminal.mode)
                        .put("terminalColumns", terminal.terminalColumns)
                        .put("terminalRows", terminal.terminalRows)
                        .put("unreadOnDesktop", terminal.unreadOnDesktop)
                        .put("pinned", terminal.pinned)
                        .put("inbox", terminal.inbox)
                        .put("completionSeq", terminal.completionSeq)
                        .put("readCompletionSeq", terminal.readCompletionSeq)
                        .put("commands", commands)
                        .put("activity", activity)
                        .put("conversation", conversation)
                        .put("permission", permission)
                        .put("terminalOutput", terminal.terminalOutput)
                        .put("experience", terminal.experience?.let { JSONObject(it) })
                        .put("history", terminal.history?.let { JSONArray(it) })
                        .put("historyError", terminal.historyError)
                        .put("historyRequestId", terminal.historyRequestId)
                        .put("scheduled", terminal.scheduled?.let { JSONObject(it) }),
                )
            }
            projects.put(
                JSONObject()
                    .put("id", project.id)
                    .put("name", project.name)
                    .put("path", project.path)
                    .put("branch", project.branch)
                    .put("color", project.color)
                    .put("icon", project.icon)
                    .put("pinned", project.pinned)
                    .put("available", project.available)
                    .put("terminals", terminals),
            )
        }
        val usageLimits = UsageLimitsJson.write(snapshot.usageLimits)
        val raw = JSONObject()
            .put("pairId", snapshot.pairId)
            .put("updatedAt", snapshot.updatedAt)
            // Preserve a newer heartbeat if FCM delivers an older workspace
            // snapshot after it. The receipt time is local to Android and is
            // therefore unaffected by desktop/phone clock skew.
            .put("presenceAt", presenceAt)
            .put("projects", projects)
            .put("usageLimits", usageLimits)
            .put("rejectedCommands", JSONArray().apply {
                snapshot.rejectedCommands.forEach { rejected ->
                    put(JSONObject().put("deviceId", rejected.deviceId)
                        .put("commandId", rejected.commandId).put("reason", rejected.reason))
                }
            })
            .toString()
            .toByteArray(Charsets.UTF_8)
        val encrypted = SecretStore.encryptLocal(raw)
        val normalized = snapshot.copy(
            presenceAt = presenceAt,
            projects = snapshot.projects.map { project ->
                project.copy(
                    terminals = project.terminals.map { terminal ->
                        val exp = terminal.experience
                        if (exp == null || terminal.experienceAgent != null) {
                            terminal
                        } else {
                            runCatching {
                                val json = JSONObject(exp)
                                terminal.copy(
                                    experienceAgent = json.optString("agent").takeIf { it.isNotBlank() && it != "null" },
                                    experienceSessionId = json.optString("sessionId").takeIf { it.isNotBlank() && it != "null" },
                                    experienceEpoch = json.optString("conversationEpoch").takeIf { it.isNotBlank() && it != "null" },
                                    experienceEffort = json.optString("effort").takeIf { it.isNotBlank() && it != "null" },
                                    experienceNextEffort = json.optString("nextEffort").takeIf { it.isNotBlank() && it != "null" },
                                )
                            }.getOrDefault(terminal)
                        }
                    },
                )
            },
        )
        CACHE[snapshot.pairId] = Pair(encrypted, normalized)
        metadata.edit().putLong(snapshot.pairId, snapshot.updatedAt).apply()
        preferences.edit().putString(snapshot.pairId, encrypted).apply()
        return true
    }

    private fun decode(pairId: String?, stored: String): WorkspaceSnapshot? {
        if (pairId != null) {
            CACHE[pairId]?.takeIf { it.first == stored }?.let { return it.second }
        }
        val decoded = runCatching {
            val json = JSONObject(String(SecretStore.decryptLocal(stored), Charsets.UTF_8))
            val projectsJson = json.optJSONArray("projects") ?: JSONArray()
            WorkspaceSnapshot(
                pairId = json.getString("pairId"),
                updatedAt = json.getLong("updatedAt"),
                projects = (0 until projectsJson.length()).map { projectIndex ->
                    val project = projectsJson.getJSONObject(projectIndex)
                    val terminalsJson = project.optJSONArray("terminals") ?: JSONArray()
                    RemoteProject(
                        id = project.getString("id"),
                        name = project.optString("name", "Project"),
                        path = project.optString("path"),
                        branch = if (project.isNull("branch")) null else project.optString("branch").takeIf { it.isNotBlank() },
                        color = if (project.isNull("color")) null else project.optString("color").takeIf { it.isNotBlank() },
                        icon = if (project.isNull("icon")) null else project.optString("icon").takeIf { it.isNotBlank() },
                        pinned = project.optBoolean("pinned"),
                        available = if (project.isNull("available")) null else project.optBoolean("available"),
                        terminals = (0 until terminalsJson.length()).map { terminalIndex ->
                            val terminal = terminalsJson.getJSONObject(terminalIndex)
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
                            RemoteTerminal(
                                id = terminal.getString("id"),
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
                                completionSeq = terminal.optLong("completionSeq"),
                                readCompletionSeq = if (terminal.isNull("readCompletionSeq")) null else terminal.optLong("readCompletionSeq"),
                                commands = (0 until commandsJson.length()).mapNotNull { commandIndex ->
                                    val command = commandsJson.optJSONObject(commandIndex) ?: return@mapNotNull null
                                    SlashCommandJson.read(command)
                                },
                                activity = parseAgentActivities(activityJson, json.optLong("updatedAt")),
                                conversation = (0 until conversationJson.length()).mapNotNull { messageIndex ->
                                    val message = conversationJson.optJSONObject(messageIndex) ?: return@mapNotNull null
                                    val role = message.optString("role")
                                    val text = message.optString("text").trim()
                                    if ((role != "user" && role != "assistant") || text.isEmpty()) {
                                        return@mapNotNull null
                                    }
                                    RemoteConversationMessage(
                                        id = message.optString("id", "remote-$messageIndex"),
                                        sentAt = message.optLong("sentAt", json.optLong("updatedAt")),
                                        role = role,
                                        text = text,
                                        streaming = message.optBoolean("streaming", false),
                                    )
                                },
                                permission = parseRemotePermission(permissionJson),
                                terminalOutput = terminalOutput,
                                experience = experienceJson?.toString(),
                                experienceAgent = experienceJson?.optString("agent")?.takeIf { it.isNotBlank() && it != "null" },
                                experienceSessionId = experienceJson?.optString("sessionId")?.takeIf { it.isNotBlank() && it != "null" },
                                experienceEpoch = experienceJson?.optString("conversationEpoch")?.takeIf { it.isNotBlank() && it != "null" },
                                experienceEffort = experienceJson?.optString("effort")?.takeIf { it.isNotBlank() && it != "null" },
                                experienceNextEffort = experienceJson?.optString("nextEffort")?.takeIf { it.isNotBlank() && it != "null" },
                                history = terminal.optJSONArray("history")?.toString(),
                                historyError = terminal.optString("historyError").takeIf { it.isNotBlank() && it != "null" },
                                historyRequestId = terminal.optString("historyRequestId").takeIf { it.isNotBlank() && it != "null" },
                                scheduled = terminal.optJSONObject("scheduled")?.toString(),
                            )
                        },
                    )
                },
                usageLimits = UsageLimitsJson.parse(json.optJSONArray("usageLimits")),
                rejectedCommands = Crypto.parseRejectedCommands(json.getString("pairId"), json),
                presenceAt = if (json.has("presenceAt") && !json.isNull("presenceAt")) {
                    json.optLong("presenceAt")
                } else {
                    null
                },
            )
        }.getOrNull()
        if (decoded != null) CACHE[decoded.pairId] = Pair(stored, decoded)
        return decoded
    }

    private fun withPresence(snapshot: WorkspaceSnapshot): WorkspaceSnapshot =
        snapshot.copy(presenceAt = maxOf(snapshot.lastSeenAt, presence.getLong(snapshot.pairId, 0L)))

    fun get(pairId: String): WorkspaceSnapshot? =
        preferences.getString(pairId, null)?.let { decode(pairId, it) }?.let(::withPresence)

    fun all(): List<WorkspaceSnapshot> = preferences.all.entries.asSequence()
        .mapNotNull { (key, stored) -> (stored as? String)?.let { decode(key, it) } }
        .map(::withPresence)
        .sortedByDescending { it.updatedAt }
        .toList()

    fun markPresence(pairId: String, at: Long): Boolean =
        synchronized(PRESENCE_LOCK) { markPresenceLocked(pairId, at) }

    private fun markPresenceLocked(pairId: String, at: Long): Boolean {
        // A heartbeat must not decrypt and re-encrypt every terminal and message
        // before an FCM callback can display an alert. This sidecar contains only
        // an opaque pairing identifier and a local receipt timestamp.
        val previous = presence.getLong(pairId, 0L)
        if (at <= previous) return false
        presence.edit().putLong(pairId, at).apply()
        return true
    }

    fun remove(pairId: String) {
        synchronized(STORE_LOCK) {
            CACHE.remove(pairId)
            metadata.edit().remove(pairId).apply()
            preferences.edit().remove(pairId).apply()
            PromptTemplateStore(context).remove(pairId)
            ExperienceStore(context).removePair(pairId)
            synchronized(PRESENCE_LOCK) { presence.edit().remove(pairId).apply() }
        }
    }

    companion object {
        // Firebase callbacks and WorkManager can update the same pairing on
        // different threads. Serialize their read-modify-write operations so
        // an older snapshot cannot win a race against a fresh heartbeat.
        private val STORE_LOCK = Any()
        private val PRESENCE_LOCK = Any()
        private val CACHE = ConcurrentHashMap<String, Pair<String, WorkspaceSnapshot>>()
    }
}
