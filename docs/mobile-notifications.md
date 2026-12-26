# Mobile notifications

Duckweed can notify an Android phone when a coding agent finishes or needs
attention, and the companion can send a follow-up back to any open terminal.
The desktop app and phone pair through a short-lived QR code. No Duckweed
account is required.

## Privacy model

- The QR code contains a random pairing secret and one-time registration token.
- The desktop encrypts the notification preview and full response locally with
  AES-256-GCM. Keys are derived with HKDF-SHA256 and every message uses fresh
  nonces.
- Cloudflare D1 receives only opaque ciphertext, routing identifiers, token
  hashes, and an FCM delivery token. Cloudflare cannot read the project, agent,
  response, or prompt templates.
- Firebase Cloud Messaging receives the encrypted preview and routing
  identifiers. It does not receive the plaintext project, agent, response, or prompt templates.
- The Android companion decrypts the preview before showing the agent and
  project. Its lock-screen public version is intentionally generic.
- The phone fetches the encrypted full response, decrypts it locally, saves it
  in the companion history, and removes it from the relay after acknowledgement.
  Unclaimed messages expire after seven days.
- Encrypted workspace snapshots group open threads by folder. They include the
  folder path, display name, icon, color, pins, branch, thread titles, Inbox
  membership, schedules and current agent state. Recent folders without open
  threads use up to 24 KB of space left after fitting the live workspace.
  Index descriptions, search vectors and other indexing metadata stay off the
  mobile relay.
- The paired phone can display recent messages, live assistant and tool
  activity, approvals and terminal output. Opening a thread
  requests its detailed conversation and available agent controls.
- Replies and terminal commands are encrypted on the phone with the same paired
  secret. The relay stores only their opaque ciphertext until the desktop polls,
  decrypts, applies, and acknowledges them. Updated phones include the intended
  mode with each message, including retries. A prompt intended for an agent is
  discarded if the same terminal has since switched to a shell.
- Approval decisions use that same encrypted queue. The desktop applies a
  decision only when its permission and option identifiers still match the
  currently pending approval.
- Desktop secrets use the operating system credential store. Android secrets
  and response history are encrypted with a non-exportable Android Keystore key.

Removing a phone in Duckweed invalidates its sender-side route. Disconnecting
inside the companion invalidates its receive token and clears local secrets.
The desktop reconciles that removal automatically, and removing an already
disconnected phone from desktop Settings always clears its local row.

## User flow

1. In Duckweed desktop, open **Settings > Agents > Mobile notifications** and
   choose **Download APK**. Scan the download QR code with the Android phone.
2. Install the APK, open the companion, and choose **Connections**.
3. Back on the desktop, choose **Pair a phone**, then scan its QR code in the
   companion.
4. Allow notifications when Android asks.
5. Use **Send test** to verify delivery.

The **Notifications** switch at the top of **Activity** controls Android
alerts without disabling the encrypted response history. Responses received
while alerts are off are still saved, but they are never replayed as alerts
when notifications are enabled again. **Activity** shows the newest response
from each currently open agent, up to 50 agents. A new response uses the same
red title as an unread desktop thread and loses it when its conversation is
opened. Completion and attention notifications also include **Mark as read**.
Using it clears the conversation on the phone immediately and sends an
encrypted read receipt through the relay, which removes the red unread marker
from the matching desktop terminal. If the phone is temporarily offline, the
companion keeps the receipt locally and retries it when connectivity returns.
Opening the notification or conversation performs the same synchronized read.
Explicit desktop reads also carry the completion sequence through workspace
sync. Android stores that sequence alongside the read timestamp, so a delayed
push cannot revive a response that was already read or clear a newer response
when the desktop and phone clocks differ. A delayed preview cannot overwrite
the full response already downloaded on the phone.
For a completion outside the visible desktop pane, Duckweed waits 30 seconds
before sending the phone notification. If the red unread title is cleared
during that interval, no notification is sent. Activity in a different pane
does not clear the notification.
For a completion in the selected pane, Duckweed waits one minute and sends the
notification only if there has been no focused app interaction since the
completion. Focusing Duckweed, hovering while its window is active, switching
threads, typing, clicking, or scrolling all count as activity. Both grace
periods run in the native desktop process, so minimizing Duckweed or putting its
WebView in the background does not suspend mobile delivery. The Android
companion suppresses the system alert when a thread is already visible. The
completion still enters Inbox as unread. Opening that thread explicitly clears
the red title. A reviewed item can remain in Inbox for 30 minutes after leaving
it on desktop. Sending a reply consumes the item immediately.

Conversation alert suppression also checks that the screen is interactive and
the keyguard is unlocked, so locking the phone cannot consume an unseen response
or send its read receipt before Activity lifecycle callbacks run. The relay sends
silent workspace and presence syncs at normal FCM priority and reserves high
priority for alerts. This avoids silent traffic causing FCM to deprioritize
alerts during Doze. Alert previews are decrypted and displayed directly in the
FCM callback without waiting for the full-response background fetch.

Open **Threads** to search by thread, project, folder, branch, model or agent
and filter the list by **All**, **Running**, **Inbox** or **Scheduled**.
**Projects** shows open and recent folders, including pinned folders. Opening a
folder lets you start a thread on the paired desktop. The desktop verifies the
project against its own known folders before it starts a session. **Activity**
lists recent responses. Connection management, sync health and updates live in
**Settings**. When an agent is blocked on an approval, the phone shows
the exact encrypted choices and can send the selected decision back securely.
Attention notifications also expose **Approve** and **Reject** when the pending
request offers one-time versions of those decisions. Supported Android versions
require the device to be unlocked before either action is delivered, and the
companion revalidates the current permission and option identifiers before
sending it.
Sending `codex`, `claude`, or another installed agent command to an idle terminal
starts it through the desktop in the same way as a local terminal submission.
Conversation drafts are encrypted locally and survive navigation or an app
restart. Agent conversations accept up to 10 PNG, JPEG, GIF, or WebP images per
message, the same limit as the desktop composer. Large images are resized on the
phone before encryption. A single image travels inside its prompt. Several
images go first in their own encrypted `image_part` commands, because one relay
envelope only fits one of them, and the prompt then lists their ids. The desktop
rebuilds the prompt and refuses it if an image is missing. Desktops that do not
report `maxImages` in their workspace snapshot keep the previous limit of one
image. Outgoing bubbles distinguish sending, relay acceptance, desktop
receipt, and failure. A retry after a network failure keeps the original
command ID to avoid duplicate delivery. If the desktop explicitly rejects a
command, only the requesting phone receives the reason. Retrying that message
replaces its failed bubble with a fresh command ID and preserves its attachment.
The composer paints outgoing messages before encryption or network submission.
Pairing credentials are resolved by the send queue, and encrypted draft reads,
writes, and clears use an ordered background queue that survives Activity
recreation. Long conversation lists calculate their updates off the UI thread;
rendered response Markdown is cached and outgoing text appears immediately at
full contrast. Returning to a conversation restores its saved draft without
blocking navigation.
Conversation history is read and decrypted off the UI thread, and sending uses
a separate queue from background refreshes and delivery checks. Delivery states
only advance after confirmation, even if network callbacks arrive out of order.
A received prompt is finished once it appears in the desktop chat. Slash commands
and prompts removed from the desktop queue never appear there, so the phone also
finishes them two minutes after sending while the desktop is online. Prompts the
desktop reports as queued stay visible until their turn. Finished sends are saved
as delivered and do not return in a later chat.
While a conversation is open, the companion checks the relay every three seconds
and downloads pending updates directly, without waiting for an FCM wake-up.
The desktop polls from native sync events so minimizing its window does not
suspend command pickup or queued workspace updates.
The desktop republishes the encrypted workspace periodically and whenever its
terminal state changes. Pull down on **Responses** or **Projects** to request an
immediate refresh from a running paired desktop.

Completion notifications use the same six bundled Duckweed cues as the desktop.
The desktop selects one cue for the completion and includes only its numeric cue
identifier inside the encrypted payload, so Android plays the exact same cue.
**Send test** explicitly includes the first sound cue to test audio as well as
delivery. Sound channels reference resource names instead of numeric IDs that
can change between APKs. New channels inherit the previous channel's importance,
muted state, and custom sound when migrating from an older build.

### Alerts with the screen off

The FCM callback displays the decrypted preview before fetching the response or
loading approval actions. Heartbeats update a small local timestamp separately
from the encrypted workspace, so a notification does not wait for every terminal
and conversation to be decrypted and re-encrypted. Only work triggered by an
actually high-priority push requests expedited background execution; silent
workspace traffic does not consume that quota. Relay recovery uses the same
notification/read checks as push delivery, including for completion messages,
and cannot replay an alert that has already been delivered or suppressed.

Opening the app keeps unrelated notifications available until their conversation
is read. An app hidden behind Duckweed's biometric lock cannot consume a response
as visible. Foreground polling stops when the Activity stops.

**Settings > Phone** reports Android notification permission, muted
sound channels, phone volume, Do Not Disturb, background restrictions, and battery
optimization. It also records the last received high-priority alert locally and
reports when Firebase delivered it at a lower priority. No response content or
credentials are included in these diagnostics. **Alert settings** and **Battery
use** open Android settings; the app does not override the user's choices.

For a real-device check, use desktop **Send test** with the phone screen off and
again after the phone has remained idle. Keep network connectivity available and
check that report if delivery waits until wake-up. FCM attempts immediate
delivery of high-priority alerts during Doze, but Android/OEM restrictions and
FCM deprioritization can still delay delivery. A powered-off or force-stopped
phone/app cannot be used as an immediate-delivery test.

The priority policy runs on the Cloudflare relay, not in the APK. Updating the
companion alone cannot fix an older relay that sends silent syncs at high
priority. Deploy the relay from the branch containing the fix. Firebase evaluates
the previous seven days of delivery behavior per app installation, so an
installation already deprioritized by silent traffic may not recover immediately
after deployment. The same report shows whether received alerts are still
being delivered at a lower priority.

References: [FCM priority and Doze](https://firebase.google.com/docs/cloud-messaging/android-message-priority),
[Android channel sound persistence](https://developer.android.com/reference/android/app/NotificationChannel#setSound(android.net.Uri,%20android.media.AudioAttributes)).

The same companion can pair with either desktop channel. Its own update feed is
fixed by the APK that was installed: stable builds only pull stable updates and
beta builds only pull beta updates. Open **Settings > Version** in the companion to check,
download, verify, and install a newer APK. Android always shows its native
installation confirmation.

### Pairing continuity across updates

Normal in-place updates do not require pairing the phone again. The Android
package identity stays fixed, so Android retains the encrypted pairing in app
storage and its non-exportable Keystore key. On launch, the updated companion
also refreshes its Firebase delivery token for every retained desktop pairing.

Desktop updates keep the same application identifier, app-data location, and
operating-system credential-store service, so the device list and sender keys
survive an update there as well. Pairing is lost only when the user disconnects
or removes the device, clears app data, uninstalls the companion, or installs a
build with a different package identity or signing key.

## Free infrastructure

The production design uses two free services:

- Firebase Spark provides only Firebase Cloud Messaging for Android push
  delivery. FCM is a no-cost Firebase product and does not require a billing
  account.
- Cloudflare Workers and D1 provide the HTTPS relay and temporary encrypted
  storage on the Workers Free plan.

No Firebase Functions, Firestore, Cloud Run, or Blaze billing account is used.
If a Cloudflare free quota is exhausted, requests fail until the quota resets
instead of creating usage charges. Current limits are documented in the
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)
pages.

## Firebase Spark setup

The existing Firebase project is `duckweed-notify-jubarte-202608`.

1. Keep the project on the no-cost Spark plan.
2. Register the Android package `dev.slop.duckweed.companion`.
3. Download `google-services.json` and keep it out of Git.
4. Enable the Firebase Cloud Messaging HTTP v1 API.
5. Create a dedicated Google service account with only the Firebase Cloud
   Messaging API Admin role.
6. Generate one JSON key for that restricted account. Store the full JSON as
   the GitHub secret `FCM_SERVICE_ACCOUNT_JSON` and never commit it.

The Cloudflare Worker uses that restricted credential only to obtain short-lived
OAuth tokens and submit encrypted data messages to FCM. The credential cannot
decrypt Duckweed messages.

## Cloudflare setup

Use a Workers Free account. A payment method is not required.

1. Install dependencies and authenticate Wrangler:

   ```bash
   cd relay
   npm ci
   npx wrangler login
   ```

2. Create the free D1 database:

   ```bash
   npx wrangler d1 create duckweed-notification-relay
   ```

3. Save the returned UUID as the GitHub repository variable
   `CLOUDFLARE_D1_DATABASE_ID`.
4. Create a Cloudflare API token restricted to the selected account, with only
   Workers Scripts Edit and D1 Edit permissions. Save it as the GitHub secret
   `CLOUDFLARE_API_TOKEN`.
5. Save the account ID as the GitHub variable `CLOUDFLARE_ACCOUNT_ID`.
6. Run the **Deploy notification relay** GitHub Actions workflow. It tests the
   Worker, applies D1 migrations, uploads the FCM credential as an encrypted
   Worker secret, and deploys the relay. Select the branch containing the intended
   relay version when running it manually. Changes under `relay/` or to this
   workflow on `main` and `testing` also trigger deployment. Both app channels
   share this backend, so relay changes must remain compatible with installed
   clients. Desktop and APK releases alone do not deploy the relay.
7. Save the resulting endpoint as the repository variable
   `DUCKWEED_RELAY_URL`. This deployment uses
   `https://duckweed-notification-relay.idealmusic18.workers.dev`.

The committed `wrangler.jsonc` contains a zero UUID for local builds. The deploy
workflow generates an ignored config with the real D1 UUID so account-specific
identifiers are not required in source control.

## GitHub configuration

Set these Actions secrets before publishing:

| Secret | Purpose |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Account-scoped Worker and D1 deployment access |
| `FCM_SERVICE_ACCOUNT_JSON` | Restricted FCM sender credential |
| `FIREBASE_ANDROID_GOOGLE_SERVICES_JSON` | Base64-encoded Android Firebase configuration |
| `ANDROID_KEYSTORE_BASE64` | Base64-encoded Android release keystore |
| `ANDROID_KEYSTORE_PASSWORD` | Release keystore password |
| `ANDROID_KEY_ALIAS` | Release key alias |
| `ANDROID_KEY_PASSWORD` | Release key password |

Set these repository variables:

| Variable | Purpose |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Account that owns the free Worker and D1 database |
| `CLOUDFLARE_D1_DATABASE_ID` | Production D1 database binding |
| `DUCKWEED_RELAY_URL` | Production `workers.dev` relay endpoint |

The release workflow compiles the relay URL into official desktop builds. The
CI workflow always builds a debug APK. It uses
`android/app/google-services.example.json` only when the real Firebase secret
is unavailable, so pull requests can verify compilation without production
credentials. Release builds require the real configuration and signing secrets.

## Relay development

Run the production Worker code against a local D1 database:

```bash
cd relay
npm ci
npm test
npm run build
npx wrangler d1 migrations apply DB --local
npx wrangler dev
```

Tests run inside the Cloudflare Workers runtime with an isolated local D1
database. They cover pairing, authorization, long encrypted payloads, push
delivery, acknowledgement, provider failure cleanup, and rate limiting.

## Android development

Android Studio can open the `android` directory directly. The command-line
build requires JDK 17, Android SDK 36, and Gradle 8.13:

```bash
gradle -p android :app:testDebugUnitTest :app:assembleDebug
```

Use `-PduckweedChannel=testing` to build a companion that follows the beta
update feed. The default is `stable`.

The debug APK is written to
`android/app/build/outputs/apk/debug/app-debug.apk`.

With an Android emulator connected, run the device regression suite with
`gradle -p android :app:connectedDebugAndroidTest`. It exercises real SQLite and
Keystore storage, migration from the previous schema, delayed notifications,
out-of-order delivery confirmation, and immediate composer feedback with a
blocked network queue and 250 encrypted history entries. Use an isolated test
emulator because the suite replaces the companion's message database with fixtures.
The suite also exercises the FCM callback with the screen off, missed-push alert
recovery, named sound resources, lightweight heartbeat updates, and composer
feedback while both network submission and draft persistence are blocked. The
screen-off test checks that Android receives an unread notification with an
audible channel; it does not measure production FCM transport latency or physical
speaker output on a particular phone.

## Prompt templates on your phone

The companion's **Prompts** tab shows the reusable templates saved in desktop
**Tools > Prompts**. Search the title or body, open **View** to read the complete
prompt, or use **Copy prompt** to paste it into any chat app.

Pair the companion from desktop **Settings > Agents > Mobile notifications**.
Templates sync automatically on pairing and whenever you create, edit, or delete
one on the desktop. Opening or refreshing the companion requests a fresh copy.
Both devices need internet access to receive changes. After a successful sync,
the encrypted local library stays available when the desktop is offline.
Disconnecting a desktop removes its downloaded templates.

Templates use a separate end-to-end encrypted transfer, so terminal snapshots
cannot truncate their content. Large libraries are divided into whole-template
parts and committed on the phone only when every part of the same revision has
arrived. The previous complete library remains available during a transfer.
The relay retains the latest encrypted part for each position and sends silent
FCM wake hints at normal priority. A refresh replaces expired or missed parts.

This feature requires updated desktop and Android builds plus the relay version
that supports `prompt-templates:<pairId>:<part>` state keys. Deploy the updated
relay with the existing **Deploy notification relay** workflow before releasing
the clients. No new database migration or credentials are required. Existing workspace
and completion endpoints remain compatible. Update both clients together
to enable prompt template synchronization.
