package dev.slop.duckweed.companion

import android.app.KeyguardManager
import android.content.Context
import android.os.PowerManager

data class MobileNotificationUiState(
    val appVisible: Boolean = false,
    val pairId: String? = null,
    val terminalId: String? = null,
)

fun shouldSuppressVisibleConversationNotification(
    state: MobileNotificationUiState,
    message: CompletionRecord,
    deviceInteractive: Boolean = true,
    keyguardLocked: Boolean = false,
): Boolean =
    state.appVisible && deviceInteractive && !keyguardLocked &&
        (message.kind == "completed" || message.kind == "attention") &&
        message.pairId != null &&
        message.terminalId != null &&
        state.pairId == message.pairId &&
        state.terminalId == message.terminalId

/**
 * Process-local view of the conversation the user can currently see.
 * FirebaseMessagingService runs in the same application process, so it can
 * avoid alerting for the exact response already visible in MainActivity.
 */
object MobileNotificationVisibility {
    @Volatile
    private var state = MobileNotificationUiState()

    @Synchronized
    fun activityStarted() {
        state = state.copy(appVisible = true)
    }

    @Synchronized
    fun activityStopped() {
        state = MobileNotificationUiState()
    }

    @Synchronized
    fun showConversation(pairId: String?, terminalId: String?) {
        state = state.copy(pairId = pairId, terminalId = terminalId)
    }

    @Synchronized
    fun hideConversation() {
        state = state.copy(pairId = null, terminalId = null)
    }

    fun isViewing(context: Context, message: CompletionRecord): Boolean =
        shouldSuppressVisibleConversationNotification(
            state,
            message,
            deviceInteractive = context.getSystemService(PowerManager::class.java)?.isInteractive == true,
            keyguardLocked = context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked != false,
        )

    // Visibility suppresses only the system alert. Reading is an explicit
    // action, even when the user already had the thread open at completion.
    fun consumeIfVisible(
        context: Context,
        store: MessageStore,
        message: CompletionRecord,
    ): Boolean {
        if (!isViewing(context, message)) return false
        store.markNotified(message.id)
        NotificationTools.cancelIds(context, listOf(message.id))
        return true
    }
}
