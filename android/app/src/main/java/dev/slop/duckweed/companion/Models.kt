package dev.slop.duckweed.companion

data class PairCredentials(
    val pairId: String,
    val relayUrl: String,
    val masterKey: String,
    val receiveToken: String,
    val deviceId: String,
    val deviceName: String,
)

data class CompletionRecord(
    val id: String,
    val sentAt: Long,
    val agent: String,
    val project: String,
    val kind: String,
    val response: String?,
    val durationMs: Long?,
    val pairId: String? = null,
    val projectId: String? = null,
    val terminalId: String? = null,
    val terminalTitle: String? = null,
    val soundCue: Int? = null,
    val workspace: WorkspaceSnapshot? = null,
    val promptTemplatesPart: PromptTemplatesPart? = null,
    val experienceHistoryPart: ExperienceHistoryPart? = null,
    val readAt: Long? = null,
    val attachments: List<MobileImageAttachment> = emptyList(),
    val deliveryState: String? = null,
    val deliveryError: String? = null,
    val unreadOnDesktop: Boolean? = null,
    val completionSeq: Long? = null,
    val streaming: Boolean = false,
    val expectedMode: String? = null,
    val rejectedByDesktop: Boolean = false,
)

data class MobileImageAttachment(
    val id: String,
    val name: String,
    val mimeType: String,
    val dataUrl: String?,
    val size: Int,
    /** Small local copy that stays on the phone after the original is dropped. */
    val thumbnailDataUrl: String? = null,
)

data class EncryptedEnvelope(val nonce: String, val ciphertext: String)

data class RejectedCommand(
    val deviceId: String,
    val commandId: String,
    val reason: String,
)

data class WorkspaceSnapshot(
    val pairId: String,
    val updatedAt: Long,
    val projects: List<RemoteProject>,
    val usageLimits: List<RemoteUsageQuota> = emptyList(),
    val presenceAt: Long? = null,
    val rejectedCommands: List<RejectedCommand> = emptyList(),
    /** Images this desktop accepts in one prompt. */
    val maxImages: Int = 1,
) {
    val lastSeenAt: Long get() = presenceAt ?: updatedAt
}

data class RemoteUsageQuota(
    val agent: String,
    val label: String,
    val plan: String?,
    val limits: List<RemoteUsageLimit>,
)

data class RemoteUsageLimit(
    val id: String,
    val label: String,
    val percent: Double,
    val resetsAt: Long?,
    val usageHoursLeft: Double?,
    val perHour: Double? = null,
    val projectedPercent: Double? = null,
    val runsOutAt: Long? = null,
    val basis: String? = null,
)

data class RemoteProject(
    val id: String,
    val name: String,
    val path: String,
    val branch: String?,
    val color: String? = null,
    val terminals: List<RemoteTerminal>,
    val icon: String? = null,
    val pinned: Boolean = false,
    val available: Boolean? = null,
)

data class AgentModes(
    val fast: Boolean?,
    val persistent: Boolean?,
    val fastDisabled: Boolean,
    val persistentDisabled: Boolean,
)

data class RemoteTerminal(
    val id: String,
    val title: String,
    val shell: String,
    val agent: String?,
    val model: String?,
    val status: String,
    val mode: String = "terminal",
    val terminalColumns: Int? = null,
    val terminalRows: Int? = null,
    val unreadOnDesktop: Boolean? = null,
    val completionSeq: Long = 0,
    val readCompletionSeq: Long? = null,
    val commands: List<RemoteSlashCommand> = emptyList(),
    val activity: List<RemoteAgentActivity> = emptyList(),
    val conversation: List<RemoteConversationMessage> = emptyList(),
    val permission: RemotePermission? = null,
    val terminalOutput: String? = null,
    val experience: String? = null,
    val experienceAgent: String? = null,
    val experienceSessionId: String? = null,
    val experienceEpoch: String? = null,
    val experienceEffort: String? = null,
    val experienceNextEffort: String? = null,
    val modes: AgentModes? = null,
    val history: String? = null,
    val historyError: String? = null,
    val historyRequestId: String? = null,
    val scheduled: String? = null,
    val pendingAction: PendingMobileAction? = null,
    val pinned: Boolean = false,
    // Null means the paired desktop predates explicit Inbox membership.
    val inbox: Boolean? = null,
    // The reply is ready but the agent still waits on a background process.
    val backgroundWait: Boolean = false,
    // Unread because the user marked it by hand on the desktop.
    val markedUnread: Boolean = false,
    // Inbox countdown: wall clock deadline in ms, or null while the desktop has the thread open.
    val inboxReviewUntil: Long? = null,
    // Length of the desktop Inbox review window. Zero means no countdown.
    val inboxReviewSpanMs: Long = 0,
) {
    val isWorking: Boolean get() = status == "working" || status == "waiting"
}

data class PendingReadSync(
    val pairId: String,
    val terminalId: String,
    val completionSeq: Long?,
    val commandId: String,
)

data class RemoteSlashCommand(
    val name: String,
    val description: String,
    val options: List<RemoteCommandOption> = emptyList(),
)

data class RemoteCommandOption(
    val value: String,
    val label: String,
    val description: String,
    val current: Boolean = false,
)

data class RemoteAgentActivity(
    val id: String,
    val at: Long,
    val kind: String,
    val title: String,
    val detail: String?,
    val command: String? = null,
    val changes: List<RemoteFileChange> = emptyList(),
    val status: String,
    val planType: String? = null,
    val steps: List<RemotePlanStep> = emptyList(),
)

data class RemotePlanStep(
    val text: String,
    val status: String,
)

data class RemoteFileChange(
    val path: String,
    val insertions: Int,
    val deletions: Int,
    val diff: String?,
)

data class RemotePermission(
    val id: String,
    val title: String,
    val detail: String?,
    val command: String?,
    val options: List<RemotePermissionOption>,
    val kind: String = "approval",
    val questions: List<RemoteQuestion> = emptyList(),
)

data class RemotePermissionOption(
    val id: String,
    val label: String,
    val kind: String,
)

data class RemoteConversationMessage(
    val id: String,
    val sentAt: Long,
    val role: String,
    val text: String,
    val streaming: Boolean = false,
)

data class RemoteQuestion(
    val id: String,
    val header: String,
    val question: String,
    val multiSelect: Boolean,
    val options: List<RemoteQuestionOption>,
)

data class RemoteQuestionOption(
    val id: String,
    val label: String,
    val description: String,
    val preview: String?,
)

data class RemoteQuestionAnswer(
    val questionId: String,
    val labels: List<String>,
    val custom: String?,
)

data class ExperienceHistoryPart(
    val terminalId: String,
    val sessionId: String?,
    val conversationEpoch: String,
    val revision: String,
    val part: Int,
    val parts: Int,
    val itemsJson: String,
)

data class ConversationTarget(
    val pairId: String,
    val projectId: String,
    val projectName: String,
    val projectColor: String? = null,
    val terminal: RemoteTerminal,
    val unread: Boolean = false,
    val desktopOnline: Boolean = true,
    val projectIcon: String? = null,
    val projectPath: String = "",
    val projectBranch: String? = null,
    // Unread because the user marked it by hand on the phone.
    val markedUnread: Boolean = false,
)
