package dev.slop.duckweed.companion

import android.content.Intent
import android.graphics.Bitmap
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.RecyclerView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/** Walks the pages and sheets the way a thumb does, and keeps a picture of each. */
@RunWith(AndroidJUnit4::class)
class MobileDesignTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val pairId = "00000000-0000-4000-8000-000000000031"
    private var now = 0L

    private val commands = listOf(
        RemoteSlashCommand("/new", "Start a new conversation"),
        RemoteSlashCommand("/model", "Choose a model", listOf(
            RemoteCommandOption("default", "Default (recommended)", "default"),
            RemoteCommandOption("opus", "Opus", "claude-opus-5-6"),
            RemoteCommandOption("sonnet", "Sonnet", "claude-sonnet-5-6", true),
            RemoteCommandOption("haiku", "Haiku", "claude-haiku-5-5"),
        )),
        RemoteSlashCommand("/effort", "Change reasoning effort", listOf(
            RemoteCommandOption("low", "low", "Reasoning effort"),
            RemoteCommandOption("high", "high", "Reasoning effort", true),
        )),
    )

    private fun experience(id: String) = JSONObject().put("termId", id).put("agent", "claude").put("program", "claude")
        .put("label", "Claude Code").put("mark", "CC").put("accent", "#d97757").put("status", "idle").put("started", true)
        .put("sessionId", "design").put("conversationEpoch", "user").put("cwd", "C:/duckweed").put("model", "Sonnet").put("effort", "high")
        .put("items", JSONArray()
            .put(JSONObject().put("id", "user").put("at", now - 60_000).put("kind", "user")
                .put("text", "Check the new conversation shortcuts and make sure switching projects preserves the draft."))
            .put(JSONObject().put("id", "answer").put("at", now - 30_000).put("kind", "assistant").put("streaming", false)
                .put("text", "The draft stays in the original thread.\n\n- **Ctrl+Shift+D** starts another conversation.\n- **Ctrl+Shift+E** opens a terminal here.\n\nThe checks passed at both window sizes.")))
        .toString()

    private fun agent(id: String, title: String, name: String, status: String = "idle", edit: (RemoteTerminal) -> RemoteTerminal = { it }) =
        edit(RemoteTerminal(id, title, "PowerShell", name, "Sonnet", status, mode = "conversation", commands = commands))

    private fun snapshot(at: Long = now) = WorkspaceSnapshot(pairId, at, listOf(
        RemoteProject("duckweed", "duckweed", "H:/projects/duckweed", "main", "#f0c052", listOf(
            agent("shortcuts", "Keyboard shortcuts", "Claude Code") { it.copy(experience = experience(it.id), experienceAgent = "claude", experienceEpoch = "user") },
            agent("docs", "Rewrite the release notes", "Codex") { it.copy(scheduled = "{\"at\":${now + 3_600_000}}") },
            RemoteTerminal("shell", "PowerShell", "PowerShell", null, null, "idle", terminalOutput = "PS H:\\projects\\duckweed> bun test\n 1184 pass\n 0 fail\nPS H:\\projects\\duckweed> "),
        ), pinned = true),
        RemoteProject("atlas", "atlas", "H:/projects/atlas", "feature", "#f08a60", listOf(
            agent("review", "Review the feature branch", "Claude Code") {
                it.copy(inbox = true, unreadOnDesktop = true, completionSeq = 3, conversation = listOf(
                    RemoteConversationMessage("done", now - 4_000, "assistant", "Two findings, both in the retry path.")))
            },
            agent("migrate", "Migrate the settings store", "Grok Build") {
                it.copy(status = "waiting", permission = RemotePermission("run", "Run a command?", "The agent wants to apply the migration.",
                    "bun run migrate --write", listOf(RemotePermissionOption("yes", "Allow", "allow"), RemotePermissionOption("no", "Reject", "reject"))))
            },
        )),
        RemoteProject("orbit", "orbit", "H:/projects/orbit", null, "#7b8cf0", listOf(
            agent("ports", "Watch the dev server", "OpenCode") { it.copy(backgroundWait = true) },
        ), icon = "rocket"),
        RemoteProject("docs", "docs", "H:/projects/docs", null, "#3dd6e8", emptyList()),
        RemoteProject("billing", "billing", "H:/projects/billing", null, "#e05ab8", emptyList(), icon = "bolt"),
        RemoteProject("archive", "archive", "H:/projects/archive", null, "#7be05a", emptyList(), available = false),
    ))

    @Before fun seed() {
        now = System.currentTimeMillis()
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, android.Manifest.permission.POST_NOTIFICATIONS)
        }
        SecretStore.loadAll(context).forEach { WorkspaceStore(context).remove(it.pairId) }
        SecretStore.clear(context)
        context.deleteDatabase("duckweed-messages.db")
        SecretStore.save(context, PairCredentials(pairId, "https://127.0.0.1:1", "A".repeat(43), "B".repeat(43), "design", "Pixel 9"))
        WorkspaceStore(context).put(snapshot())
        PromptTemplateStore(context).put(pairId, PromptTemplatesPart(10, "v1", 0, 1, listOf(
            RemotePromptTemplate("review", "Review implementation", "Review this implementation. Check correctness, cover edge cases, and suggest concrete fixes.", 1, 2),
            RemotePromptTemplate("release", "Release checklist", "Run tests and review the release notes.", 1, 2))))
        MessageStore(context).use { store ->
            listOf(Triple("Claude Code", "atlas", "review"), Triple("Codex", "duckweed", "docs")).forEachIndexed { index, (name, project, terminal) ->
                val message = CompletionRecord(id = "design-$index", pairId = pairId, sentAt = now - index * 3_600_000L, agent = name, project = project,
                    kind = "completed", response = "Two findings, both in the retry path. The first one drops the draft when the desktop refuses a schedule.",
                    durationMs = null, projectId = project, terminalId = terminal, completionSeq = 3L, readAt = if (index == 0) null else now)
                store.put(message)
                store.markNotified(message.id)
            }
        }
    }

    @After fun clean() {
        WorkspaceStore(context).remove(pairId)
        SecretStore.remove(context, pairId)
    }

    @Test fun pagesUseOneTitleAndTheDesktopRows() = launch { scenario ->
        awaitThreads(scenario)
        scenario.onActivity { activity ->
            assertEquals("Duckweed", activity.text(R.id.header_title))
            val first = activity.row(0)
            assertTrue(first.findViewById<View>(R.id.thread_group).isShown)
            assertEquals("duckweed", first.findViewById<TextView>(R.id.thread_project).text.toString())
            // A ready thread is its icon and title. It does not repeat the agent or the state.
            assertFalse(first.findViewById<View>(R.id.terminal_status).isShown)
            assertFalse(first.findViewById<View>(R.id.terminal_preview).isShown)
            assertTrue(first.contentDescription.contains("Claude Code"))
            assertFalse(activity.row(1).findViewById<View>(R.id.thread_group).isShown)
            // Online is the quiet state.
            assertEquals(View.GONE, activity.findViewById<View>(R.id.header_connection_status).visibility)
        }
        picture("design-threads.png")
        for ((nav, title) in listOf(R.id.nav_projects to "Projects", R.id.nav_prompts to "Prompts", R.id.nav_responses to "Activity")) {
            scenario.onActivity { it.findViewById<View>(nav).performClick(); assertEquals(title, it.text(R.id.header_title)) }
            picture("design-${title.lowercase()}.png")
        }
        scenario.onActivity {
            it.findViewById<View>(R.id.settings_button).performClick()
            assertEquals("Settings", it.text(R.id.header_title))
        }
        picture("design-settings.png")
        scenario.onActivity {
            it.findViewById<View>(R.id.header_back).performClick()
            assertEquals("Activity", it.text(R.id.header_title))
        }
    }

    @Test fun threadMenuIsASheetThatBackCloses() = launch { scenario ->
        awaitThreads(scenario)
        open(scenario, 0)
        picture("design-conversation.png")
        scenario.onActivity { it.findViewById<View>(R.id.conversation_more).performClick() }
        await { find("New conversation") != null }
        assertNotNull(find("Schedule message"))
        assertNotNull(find("Close thread"))
        assertNull("Outside taps and Back already cancel", find("Cancel"))
        picture("design-thread-menu.png")
        back()
        await { find("New conversation") == null && find("Close thread") == null }
        scenario.onActivity { assertTrue("Back only closed the sheet", it.findViewById<View>(R.id.conversation_detail).isShown) }

        scenario.onActivity { it.findViewById<View>(R.id.conversation_model).performClick() }
        await { find("Haiku") != null }
        picture("design-model.png")
        back()
        await { find("Haiku") == null }

        scenario.onActivity { it.findViewById<View>(R.id.conversation_more).performClick() }
        await { tap("Close thread") }
        await { find("Close thread?") != null && find("Close") != null }
        picture("design-close.png")
        await { tap("Cancel") }
        await { find("Close thread?") == null }
        scenario.onActivity { assertTrue(it.findViewById<View>(R.id.conversation_detail).isShown) }

        scenario.onActivity {
            it.findViewById<EditText>(R.id.conversation_input).setText("Run it again tomorrow")
            it.findViewById<View>(R.id.conversation_more).performClick()
        }
        await { tap("Schedule message") }
        await { find("15 minutes") != null }
        picture("design-schedule.png")
        back()
    }

    @Test fun newThreadStartsFromTheListInTwoTaps() = launch { scenario ->
        awaitThreads(scenario)
        scenario.onActivity { it.findViewById<View>(R.id.new_thread).performClick() }
        await { find("New thread in") != null && find("billing") != null }
        assertNull("A missing folder cannot start a thread", find("archive"))
        picture("design-new-thread.png")
        await { tap("billing") }
        await { find("Claude Code") != null && find("Antigravity") != null }
        picture("design-agents.png")
        await { tap("Command") }
        await { find("Run in billing") != null }
        picture("design-command.png")
        // Back first closes the keyboard, where one is showing.
        await { (find("Run in billing") == null).also { closed -> if (!closed) back() } }
        // The plus in a project's heading skips the first step.
        scenario.onActivity { it.row(0).findViewById<View>(R.id.thread_new).performClick() }
        await { find("Antigravity") != null && find("New thread in") == null }
        await { tap("Codex") }
        await { var title = ""; scenario.onActivity { title = it.text(R.id.conversation_title) }; title == "duckweed" }
        scenario.onActivity { assertTrue(it.text(R.id.conversation_status).startsWith("Codex")) }
    }

    @Test fun approvalsTerminalsAndEmptyFiltersStayQuiet() = launch { scenario ->
        awaitThreads(scenario)
        open(scenario, 4)
        scenario.onActivity {
            assertTrue(it.findViewById<View>(R.id.conversation_approval).isShown)
            assertFalse(it.findViewById<View>(R.id.conversation_composer).isShown)
        }
        picture("design-approval.png")
        // The composer took its stop button along, so the menu offers it.
        scenario.onActivity { it.findViewById<View>(R.id.conversation_more).performClick() }
        await { find("Stop") != null }
        back()
        await { find("Stop") == null }
        scenario.onActivity { it.findViewById<View>(R.id.conversation_back).performClick() }

        open(scenario, 2)
        scenario.onActivity {
            assertFalse(it.findViewById<View>(R.id.conversation_controls).isShown)
            assertTrue(it.findViewById<View>(R.id.conversation_send).isShown)
            assertEquals(LinearLayout.HORIZONTAL, it.findViewById<LinearLayout>(R.id.conversation_composer_body).orientation)
        }
        picture("design-terminal.png")
        scenario.onActivity {
            it.findViewById<View>(R.id.conversation_back).performClick()
            it.findViewById<LinearLayout>(R.id.conversation_filters).getChildAt(ConversationFilter.RUNNING.ordinal).performClick()
            it.findViewById<EditText>(R.id.conversation_search).setText("nothing here")
        }
        await { find("No matching threads.") != null }
        picture("design-empty.png")
        scenario.onActivity {
            it.findViewById<EditText>(R.id.conversation_search).text.clear()
            it.findViewById<LinearLayout>(R.id.conversation_filters).getChildAt(ConversationFilter.ALL.ordinal).performClick()
        }
    }

    @Test fun questionsCommandsAndProjectsShareTheSameSurfaces() {
        val seeded = snapshot()
        val question = RemotePermission("ask", "", null, null, emptyList(), kind = "question", questions = listOf(
            RemoteQuestion("scope", "Scope", "Which sizes should I check?", false, listOf(
                RemoteQuestionOption("both", "Both", "Compact and wide windows", null),
                RemoteQuestionOption("compact", "Compact only", "", null)))))
        WorkspaceStore(context).put(seeded.copy(updatedAt = now + 1, projects = seeded.projects.map { project ->
            project.copy(terminals = project.terminals.map { if (it.id == "migrate") it.copy(permission = question) else it })
        }))
        launch { scenario ->
            awaitThreads(scenario)
            open(scenario, 4)
            await { tap("Both\nCompact and wide windows") }
            picture("design-question.png")
            scenario.onActivity { it.findViewById<View>(R.id.conversation_back).performClick() }

            open(scenario, 0)
            scenario.onActivity { it.findViewById<EditText>(R.id.conversation_input).setText("/") }
            await { find("/model") != null }
            picture("design-commands.png")
            scenario.onActivity {
                it.findViewById<EditText>(R.id.conversation_input).text.clear()
                it.findViewById<View>(R.id.conversation_back).performClick()
            }
            // A project heading opens the same page as its folder.
            await { var hidden = false; scenario.onActivity { hidden = !it.findViewById<View>(R.id.conversation_detail).isShown }; hidden }
            scenario.onActivity { it.row(0).findViewById<View>(R.id.thread_project).performClick() }
            await { var shown = false; scenario.onActivity { shown = it.findViewById<RecyclerView>(R.id.terminal_list).childCount == 3 }; shown }
            scenario.onActivity { assertEquals("duckweed", it.text(R.id.project_detail_title)) }
            picture("design-project.png")
        }
    }

    private fun launch(run: (ActivityScenario<MainActivity>) -> Unit) =
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use(run)

    private fun MainActivity.text(id: Int) = findViewById<TextView>(id).text.toString()
    private fun MainActivity.row(index: Int) =
        findViewById<RecyclerView>(R.id.conversations_list).findViewHolderForAdapterPosition(index)!!.itemView

    private fun awaitThreads(scenario: ActivityScenario<MainActivity>) {
        scenario.onActivity { it.findViewById<LinearLayout>(R.id.conversation_filters).getChildAt(ConversationFilter.ALL.ordinal).performClick() }
        await {
            var ready = false
            scenario.onActivity { activity ->
                val list = activity.findViewById<RecyclerView>(R.id.conversations_list)
                ready = list.adapter?.itemCount == 6 && list.findViewHolderForAdapterPosition(4) != null
            }
            ready
        }
    }

    private fun open(scenario: ActivityScenario<MainActivity>, index: Int) {
        await {
            var opened = false
            scenario.onActivity { activity ->
                activity.findViewById<RecyclerView>(R.id.conversations_list).findViewHolderForAdapterPosition(index)
                    ?.let { it.itemView.performClick(); opened = true }
            }
            opened
        }
        await { var shown = false; scenario.onActivity { shown = it.findViewById<View>(R.id.conversation_detail).alpha == 1f }; shown }
    }

    private fun find(text: String): AccessibilityNodeInfo? = instrumentation.uiAutomation.rootInActiveWindow
        ?.findAccessibilityNodeInfosByText(text)?.firstOrNull { it.text?.toString() == text }

    private fun tap(text: String): Boolean {
        var node = find(text) ?: return false
        while (!node.isClickable) node = node.parent ?: return false
        return node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
    }

    private fun back() = instrumentation.uiAutomation.executeShellCommand("input keyevent 4").close().also { Thread.sleep(400) }

    private fun await(condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + 12_000
        while (System.currentTimeMillis() < deadline) { if (condition()) return; Thread.sleep(100) }
        fail("Mobile UI did not settle")
    }

    private fun picture(name: String) {
        Thread.sleep(700)
        val bitmap = instrumentation.uiAutomation.takeScreenshot() ?: return
        File(context.getExternalFilesDir(null), name).outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
    }
}
