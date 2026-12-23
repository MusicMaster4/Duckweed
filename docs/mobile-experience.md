# Mobile experience

The Android companion opens Threads with the last selected filter. Threads are grouped by project, with the same project names, colors and icons as desktop. Like the desktop, pinned projects come first, then the most recently used project, and inside each project pinned threads come first, then the newest thread. Leaving a thread or switching pages dismisses the keyboard and preserves the draft.

## Look and controls

The phone uses the desktop palette, surfaces and icons. `scripts/gen-android-glyphs.mjs` writes the Android drawables from the outlines in `src/lib/icons.ts`, `src/lib/tabIcons.ts` and the desktop provider marks, and a test fails while the two differ. Run it after changing an icon. The palette in `values/colors.xml` is checked against `src/styles.css` the same way.

Every menu, choice, confirmation and short input is one component, `MobileSheet`. It has the surface of a desktop menu and docks at the bottom of the screen. Back, a tap outside or a downward drag closes it, so menus have no Cancel row.

Text appears only when it adds something. A thread shows its provider mark, its title, and a state when it is not simply ready. Each screen has one title. An online desktop is a green dot; other connection states add a word. Empty pages show an ASCII scene and one line. Long press a navigation icon to see its name.

## Shared agent interface

Android bundles the desktop React timeline for Codex, Claude, Grok, Cursor, and OpenCode. Thinking, tool calls, plans, goals, subagent details, and provider animations use the same components and normalized session state as desktop. The native header, approvals, questions, composer, and image attachments surround that timeline.

The renderer loads packaged assets through WebViewAssetLoader, blocks network requests and navigation, and receives JSON data without pairing credentials. Its JavaScript bridge only sends and closes side chats and reports the state of the agent map. If the WebView renderer fails, the native transcript remains available. Connectivity changes pause the live state and disable unavailable controls.

Incoming updates preserve scroll position. Jump to latest follows new content again. Outgoing messages appear immediately. A desktop rejection replaces a relay acknowledgement with the reason and a retry action. The retry dialog shows the original text and checks the current destination. An agent prompt cannot be retried as shell input. When an older record lacks a mode, the dialog explicitly identifies the current destination before sending. A schedule clears the composer once the relay accepts it, and a failed schedule restores the draft.

## Agent map

Threads with subagents offer **Agent map** in the three-dot menu and in the subagent list. The phone draws the delegation tree as a single column that only scrolls down, using the desks and colors of the desktop map. Lines take the color of the agent that delegated, and a dotted end marks a queued worker. Status filters show a flat list, and the newest message stays at the bottom.

Tap an agent to see its status, who delegated to it, its own delegates, its transcript and its messages. Back returns to the previous agent, then to the map, then to the conversation. The composer and the model controls are hidden while the map is open; approvals stay visible. The map reads the history stored on the phone, so it stays available while the desktop is offline.

## Agent controls

- The model and effort sit under the message, like on desktop. They show the actual choices reported by the desktop provider and apply them to that desktop session.
- Stop takes the place of Send while the agent works and the message is empty. The three-dot menu always offers it as well, including during an approval, when the composer is hidden.
- The three-dot menu has the schedule, a new conversation, history, the Inbox actions and closing the thread. It is available for plain terminals too. History availability follows the desktop provider; Cursor currently has no saved-session browser.
- History responses carry their request ID so an earlier response cannot populate a newer request.
- Scheduling supports 5, 15, or 30 minutes, a custom date and time, or completion of another working agent on the same desktop. Confirmed schedules appear above the composer and can be cancelled. A schedule that sends the desktop draft is removed if the draft is empty when its time comes.
- Scheduling uses the desktop draft and delivery mechanism. Duckweed must remain open on desktop for delivery, including when its window is minimized.
- The slash-command picker continues to search names and descriptions, preserve its rows during updates, and offer real model and effort choices.

## Finding work

Search by thread, project, path, branch, agent or model. Swipe the filter bar to reach Needs you and Unread alongside All, Running, Inbox and Scheduled. Swipe the thread list left or right to move to the next or previous filter. Unread titles are red. Active titles shimmer when device animations are enabled.

Inbox includes unread results, approvals, errors and recently reviewed threads within the desktop grace period. In the Inbox filter, a reviewed thread shows the desktop countdown pie, which drains until the thread leaves the Inbox. A completion in the visible thread stays unread until you tap Mark read or explicitly open that thread again. Automatic navigation does not mark it read. Replying from Inbox advances to another pending thread, then a reviewed one, without jumping to new arrivals while sending. Navigation is skipped if you switch threads or start a new draft during delivery.

Start a thread from the pencil next to the search, or from the plus in a project heading. Projects lists the synced folders; a project heading in the thread list opens the same page. Each path offers Claude Code, Codex, Antigravity, a terminal or a custom command. A missing folder is muted and cannot start a thread. Availability, recent folders and review grace require an updated desktop.

List differences are calculated off the UI thread. Clearing a query cancels a pending filtered result. Renames update detail headers, and terminals closed on desktop become read-only on mobile. Threads and Projects both support pull to refresh.

## Synchronization

The companion uses the encrypted Cloudflare relay. Tailscale connectivity does not bypass this transport.

Workspace snapshots and presence messages replace older state in the relay instead of building a stale queue. Completions remain independently recoverable. Authenticated payloads survive Firebase push failures, and the Worker starts the push in the background after storing the payload. Push delivery is a wake-up hint rather than a prerequisite for synchronization.

Foreground recovery downloads up to eight encrypted payloads in one request, prioritizing the latest workspace. The open conversation is checked every second; other pages every three seconds. Each paired desktop recovers independently. Android announces stored updates before acknowledging them, so a slow acknowledgement cannot hide new content. Timestamp-qualified acknowledgements protect newer heartbeat revisions that reuse the same message ID.

Opening a conversation requests its focused snapshot immediately, including while another refresh is pending. Focused agents receive up to 125 KB of normalized transcript data; background agents receive up to 10 KB. The total workspace budget is 220 KB. Old tool output, diffs, and background history yield space first. The phone retains already received rich items as the bounded tail advances; it does not download an unlimited historical transcript.

Desktop publication coalesces streaming changes, uses native sync ticks while minimized, and sends to paired phones concurrently. Desktop command polling also runs per device so one pairing's error does not discard commands recovered for another.

Expired relay deliveries are removed every 15 minutes and before deployment migrations, preserving active pairings and unexpired deliveries.

Refresh requests keep per-desktop timestamp baselines. Returning connectivity triggers relay recovery without resending user input. Offline state retains conversations and drafts and provides an explicit retry action.

The protocol additions are optional. Older snapshots still load with the native timeline; shared rendering and the new controls require an updated desktop and Android app.

## Verification

Coverage includes transcript byte budgets, provider structure and streaming IDs, encrypted command validation, relay collapse and stale acknowledgement behavior, Firebase failure recovery, JSON compatibility, cross-desktop refresh baselines, and workspace filters.

Android instrumentation checks all five bundled provider renderers and streamed updates, Threads as the initial page, keyboard dismissal, search and filters, slash choices, closed-terminal handling, notifications, history, and optimistic sending. APK builds include the renderer assets.

Instrumentation uses emulator fixtures and a non-routable loopback relay endpoint. It does not measure physical phone-to-desktop latency against the production relay.
