import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

describe("mobile pairing continuity", () => {
  test("updates keep the Android package and encrypted credential locations stable", () => {
    const build = read("android/app/build.gradle.kts");
    const secrets = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/SecretStore.kt",
    );

    expect(build).toContain('applicationId = "dev.slop.duckweed.companion"');
    expect(secrets).toContain('ALIAS = "duckweed-companion-pairing"');
    expect(secrets).toContain('PREFERENCES = "duckweed-secure-pairing"');
    expect(secrets).toContain('VALUE = "credentials"');
  });

  test("desktop updates keep the application data and keyring identities stable", () => {
    const config = JSON.parse(read("src-tauri/tauri.conf.json"));
    const push = read("src-tauri/src/mobile_push.rs");

    expect(config.identifier).toBe("dev.slop.duckweed");
    expect(push).toContain(
      'const KEYRING_SERVICE: &str = "dev.slop.duckweed.mobile";',
    );
    expect(push).toContain('dir.join("mobile-notifications.json")');
  });

  test("the companion refreshes push routing from the retained pairing on launch", () => {
    const activity = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MainActivity.kt",
    );

    expect(activity).toContain("refreshPushRegistration()\n        refreshRemoteState()");
    expect(activity).toContain("RelayClient.refreshFcmToken(pairing, token)");
  });

  test("opening the companion preserves alerts until their conversation is read", () => {
    const activity = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MainActivity.kt",
    );
    const visibility = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MobileNotificationVisibility.kt",
    );

    const resume = activity.split("override fun onResume() {")[1]?.split("override fun onNewIntent")[0];
    expect(resume).toBeDefined();
    expect(resume).not.toContain("NotificationTools.cancelAll");
    expect(resume).not.toContain("dismissPendingNotifications");
    expect(activity).toContain("NotificationTools.cancelIds(this, cleared)");
    expect(visibility).toContain("if (!isViewing(context, message)) return false");
    expect(visibility).not.toContain("markConversationRead(");
    expect(visibility).not.toContain("ReadSyncScheduler.enqueue(");
    expect(visibility).toContain("store.markNotified(message.id)");
    expect(visibility).toContain("NotificationTools.cancelIds(context, listOf(message.id))");
    expect(activity).toContain("markConversationRead(target.pairId, target.terminal.id, readCompletionSeq");
  });

  test("logging responses is independent from notification delivery", () => {
    const service = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/DuckweedMessagingService.kt",
    );
    const activity = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MainActivity.kt",
    );
    const store = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MessageStore.kt",
    );
    const notifications = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/NotificationTools.kt",
    );

    const stored = service.indexOf("store.put(preview, previewOnly = true)");
    const delivered = service.indexOf("NotificationTools.deliverPending(this, store, preview)");
    expect(stored).toBeGreaterThanOrEqual(0);
    expect(delivered).toBeGreaterThan(stored);
    expect(notifications).toContain(
      "if (!NotificationPreference.isEnabled(context) || message.unreadOnDesktop == false)",
    );
    expect(notifications).toContain("store.markNotified(message.id, message.sentAt)");
    expect(activity).toContain("store.dismissPendingNotifications()");
    expect(activity).toContain("latestForOpenAgents(openAgentTerminals, 50)");
    expect(store).toContain("fun latestForOpenAgents(");
    expect(store).toContain(".take(limit.coerceIn(1, 50))");
  });

  test("workspace state can refresh automatically and on a phone gesture", () => {
    const desktop = read("src/App.tsx");
    const native = read("src-tauri/src/mobile_push.rs");
    const main = read("src-tauri/src/main.rs");
    const activity = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MainActivity.kt",
    );
    const relay = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/RelayClient.kt",
    );
    const build = read("android/app/build.gradle.kts");

    expect(desktop).toContain('window.addEventListener("duckweed:mobile-refresh", paired)');
    expect(desktop).not.toContain("refreshUsageLimits");
    expect(main).not.toContain("usage_scan");
    expect(main).not.toContain("project_usage");
    expect(desktop).toContain('listen("mobile:sync-tick", () => { void poll(); })');
    expect(native).toContain('tick_app.emit("mobile:sync-tick", ())');
    expect(desktop).not.toContain("mobileSendPresence()");
    expect(native).toContain("pub fn start_presence_monitor(app: AppHandle)");
    expect(native).toContain("PRESENCE_INTERVAL.saturating_sub(started.elapsed())");
    expect(main).toContain("mobile_push::start_presence_monitor(app.handle().clone())?");
    expect(desktop).toContain('command.kind === "refresh"');
    expect(activity).toContain("setOnRefreshListener { requestRemoteRefresh() }");
    expect(relay).toContain('put("kind", "refresh")');
    expect(build).toContain("androidx.swiperefreshlayout:swiperefreshlayout:1.2.0");
  });

  test("authenticated desktop traffic renews presence using the phone clock", () => {
    const service = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/DuckweedMessagingService.kt",
    );
    const worker = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MessageFetchWorker.kt",
    );
    const store = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/WorkspaceStore.kt",
    );

    expect(service.indexOf("Crypto.decrypt(")).toBeLessThan(
      service.indexOf("markPresence(pairId, System.currentTimeMillis())"),
    );
    expect(worker).toContain("workspaceStore.markPresence(pairId, receivedAt)");
    expect(worker).toContain("workspaceStore.put(message.workspace, receivedAt)");
    expect(store).toContain("currentState?.second ?: 0L");
    expect(store).toContain("receivedAt,");
  });

  test("the phone recovers relay payloads when an FCM wake-up is missed", () => {
    const activity = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MainActivity.kt",
    );
    const relay = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/RelayClient.kt",
    );
    const worker = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MessageFetchWorker.kt",
    );

    expect(activity).toContain("recoverPendingRelayMessages()\n        requestRemoteRefresh");
    expect(activity).toContain("RelayClient.pendingMessages(pairing)");
    expect(relay).toContain("fun pendingMessages(credentials: PairCredentials)");
    expect(worker).toContain("object MessageFetchScheduler");
  });

  test("settled agent state bypasses suspended animation frames", () => {
    const sessions = read("src/lib/agents/session.ts");
    const desktop = read("src/App.tsx");
    const ipc = read("src/lib/ipc.ts");

    expect(sessions).toContain('event.type === "turn-end"');
    expect(sessions).toContain("notifyNow(session)");
    expect(desktop).toContain("agentSessions.subscribeTurnEnd(() => publish(true))");
    expect(ipc).toContain("mobileWorkspaceSendQueue");
  });

  test("completion delays keep running while the WebView is suspended", () => {
    const desktop = read("src/App.tsx");
    const ipc = read("src/lib/ipc.ts");
    const native = read("src-tauri/src/mobile_push.rs");
    const main = read("src-tauri/src/main.rs");

    expect(desktop).toContain("mobileScheduleCompletion(");
    expect(desktop).not.toContain("mobileCompletionTimers");
    expect(ipc).toContain('invoke<void>("mobile_schedule_completion"');
    expect(native).toContain("tokio::time::sleep(Duration::from_millis(delay_ms)).await");
    expect(native).toContain("cancel_terminal(&terminal_id)");
    expect(native).toContain("cancel_selected()");
    expect(main).toContain("mobile_push::mobile_schedule_completion");
  });

  test("workspace snapshots retain compact readable conversation history", () => {
    const desktop = read("src/App.tsx");
    const worker = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MessageFetchWorker.kt",
    );
    const store = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MessageStore.kt",
    );

    expect(desktop).toContain("MOBILE_WORKSPACE_CONVERSATION_BUDGET_BYTES");
    expect(desktop).toContain("fitMobileWorkspaceSnapshot(snapshot");
    expect(desktop).toContain("utf8ByteLength(text)");
    expect(desktop).toContain("mobileRecentMessages(session?.items ?? [], isFocused ? 6 : 2)");
    expect(desktop).toContain('item.kind === "assistant"');
    expect(desktop).toContain('streaming: item.kind === "assistant" && item.streaming');
    expect(desktop).toContain("mobileAgentActivity(");
    expect(desktop).toMatch(/commands:\s*isFocused\s*\?\s*mobileSlashCommands\(session\)\s*:\s*\[\]/);
    expect(worker).toContain("putSyncedConversation(message.workspace)");
    expect(store).toContain("fun putSyncedConversation(snapshot: WorkspaceSnapshot)");
  });

  test("only explicit desktop removal can erase a paired phone", () => {
    const settings = read("src/components/MobileNotificationsSettings.tsx");
    const push = read("src-tauri/src/mobile_push.rs");

    expect(settings).toContain("window.setInterval(refresh, 5_000)");
    expect(push).toContain("Only the explicit remove command may erase");
    expect(push).toContain("Local removal is authoritative and idempotent");
    expect(push).toContain("Keep the local credential until the user");
  });

  test("temporary credential failures never erase the desktop pairing", () => {
    const push = read("src-tauri/src/mobile_push.rs");

    expect(push).toContain("A temporary keyring failure must not turn into an implicit unpair");
    expect(push).toContain("StatusCode::NOT_FOUND | StatusCode::GONE");
    expect(push).not.toContain(
      "StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND | StatusCode::GONE",
    );
  });

  test("mobile activity keeps unread responses distinct until they are opened", () => {
    const store = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MessageStore.kt",
    );
    const adapter = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/MessageAdapter.kt",
    );

    expect(store).toContain('read_at INTEGER');
    expect(store).toContain("fun markRead(messageId: String");
    expect(adapter).toContain("message.readAt == null -> R.color.duckweed_unread");
  });

  test("notification read actions clear mobile and desktop unread state", () => {
    const notifications = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/NotificationTools.kt",
    );
    const receiver = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/ReadActionReceiver.kt",
    );
    const worker = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/ReadSyncWorker.kt",
    );
    const relay = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/RelayClient.kt",
    );
    const desktop = read("src/App.tsx");
    const manifest = read("android/app/src/main/AndroidManifest.xml");

    expect(notifications).toContain('Action.Builder(0, "Mark as read", pending)');
    expect(receiver).toContain("store.markConversationRead(");
    expect(receiver).toContain("message.completionSeq");
    expect(worker).toContain("RelayClient.sendRead(");
    expect(relay).toContain('.put("kind", "read")');
    expect(desktop).toContain('command.kind === "read"');
    expect(desktop).toContain("acknowledgeTermFromMobile(command.terminalId, command.completionSeq)");
    expect(manifest).toContain('android:name=".ReadActionReceiver"');
  });

  test("mobile approvals are encrypted and revalidated against the live permission", () => {
    const desktop = read("src/App.tsx");
    const relay = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/RelayClient.kt",
    );

    expect(relay).toContain('.put("kind", "approval")');
    expect(relay).toContain('Crypto.encrypt(credentials, commandId, "command", plain)');
    expect(desktop).toContain('permission?.id === command.permissionId');
    expect(desktop).toContain(
      'permission.options.some((option) => option.id === command.optionId)',
    );
  });

  test("attention notifications expose authenticated approve and reject actions", () => {
    const notifications = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/NotificationTools.kt",
    );
    const receiver = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/ApprovalActionReceiver.kt",
    );
    const manifest = read("android/app/src/main/AndroidManifest.xml");

    expect(notifications).toContain('.setAuthenticationRequired(true)');
    expect(notifications).toContain('"Approve" to it');
    expect(notifications).toContain('"Reject" to it');
    expect(receiver).toContain("check(permission.id == permissionId)");
    expect(receiver).toContain("RelayClient.sendApproval(");
    expect(manifest).toContain('android:name=".ApprovalActionReceiver"');
    expect(manifest).toContain('android:exported="false"');
  });

  test("mobile chat keeps encrypted drafts and end-to-end image prompts", () => {
    const draft = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/DraftStore.kt",
    );
    const relay = read(
      "android/app/src/main/java/dev/slop/duckweed/companion/RelayClient.kt",
    );
    const desktop = read("src/App.tsx");

    expect(draft).toContain("SecretStore.encryptLocal");
    expect(relay).toContain('"images",');
    expect(relay).toContain('.put("expectedMode", expectedMode)');
    expect(desktop).toContain("images: command.images, expectedMode: command.expectedMode");
    expect(desktop).toContain("agentSessions.submit(term, input.text, input.images,");
  });

  test("a background wait under Running notifies the phone only when the work ends", () => {
    const desktop = read("src/App.tsx");

    expect(desktop).toContain("current.completionSeq > previous.completionSeq && !quietBackgroundWait");
    expect(desktop).toContain("if (!previousWaits.has(id)) cancelPendingMobileCompletionsForTerm(id);");
    expect(desktop).toContain("schedulePhoneCompletion(id, receipt, cue,");
  });

  test("mobile primary navigation leaves connection and updates inside settings", () => {
    const layout = read("android/app/src/main/res/layout/activity_main.xml");

    // The bar shows icons only, so its names must reach screen readers and long presses.
    for (const page of ["Threads", "Projects", "Prompts", "Activity"]) {
      expect(layout).toContain(`android:contentDescription="${page}"`);
      expect(layout).toContain(`android:tooltipText="${page}"`);
    }
    expect(layout).toContain('android:id="@+id/settings_button"');
    expect(layout).not.toContain('android:id="@+id/nav_connections"');
    expect(layout).not.toContain('android:id="@+id/nav_updates"');
  });
});
