<div align="center">

<img src="duckweed_icon.ico" alt="Duckweed" width="112" />

# Duckweed

### A cross-platform local terminal workspace for vibe coding

Open a folder and start working. Duckweed keeps real shells, coding agents, Git
context, diffs, and conversations together across Windows, macOS, and Linux.
There is no Duckweed account to create, no cloud workspace to set up, and
nothing to sync before your first command.

Run several coding agents in parallel in one window. Duckweed gives
each one a dedicated interface for conversations, tool calls, plans,
permissions, and file changes, without taking away the terminal when you need
it.

<p>
  <a href="https://github.com/MusicMaster4/Duckweed/releases/latest">
    <img src="https://img.shields.io/badge/Download-stable-78dc50?style=for-the-badge&logo=github&logoColor=111511" alt="Download the latest stable release" />
  </a>
  &nbsp;
  <a href="https://github.com/MusicMaster4/Duckweed/releases/download/channel-testing/duckweed-beta-setup.exe">
    <img src="https://img.shields.io/badge/Try_the-beta-bca56a?style=for-the-badge&logo=github&logoColor=111511" alt="Download the latest beta release" />
  </a>
</p>

<sub>Windows x64 · macOS universal · Linux x64 · signed in-app updates</sub>

<br /><br />

<a href="docs/images/duckweed-threads.png">
  <img src="docs/images/duckweed-threads.png" alt="Duckweed thread sidebar and conversation" width="100%" />
</a>

<br /><br />

<a href="#download">Download</a> ·
<a href="#screenshots">Screenshots</a> ·
<a href="#workspace-tools">Workspace tools</a> ·
<a href="#what-it-does">What it does</a> ·
<a href="#statistics">Statistics</a> ·
<a href="#keyboard-shortcuts">Shortcuts</a> ·
<a href="#building-from-source">Build from source</a> ·
<a href="#contributing">Contributing</a>

</div>

## Screenshots

![Recent folders and project groups](docs/images/duckweed-start.png)

[Settings](docs/images/duckweed-thread-settings.png) opens a separate page. Use
**Back to workspace** or `Esc` to return to the current thread. The screenshots
use sample projects and simulated agent responses.

## Project search and privacy

**Settings > Projects** controls two independent features.

- **Index projects in the background** is on by default. Duckweed queues
  new folders and previously opened projects without a description. It
  processes one project at a time, starting with your
  most recent CLI and model at low effort when available. If it fails,
  Duckweed tries earlier combinations in order of use. Each attempt may
  consume agent quota. A bounded summary can include folder and module
  names, filtered README excerpts, dependency names and language counts.
  The process runs in a separate temporary folder. After all providers fail,
  Duckweed waits for a manual retry. You can retry or disable indexing in Settings.
- **Search by meaning across languages** is off by default. Enabling it
  sends descriptions and search phrases to Qwen3 Embedding 8B via
  OpenRouter. Charges may apply. The key stays in your system credential
  store. Remove it or turn the feature off at any time.

Duckweed caches descriptions and search vectors locally. Local search
matches names, paths, descriptions, programming languages and related terms
in English, Portuguese and Spanish. A filtered README excerpt can stand in
until an agent supplies a description. To update one folder, right-click it
and choose **Refresh description**.

## Thread view

**Projects** keeps every folder you open. Type a name, path or description
and press Enter, or click a folder. Once you send a message to an agent,
selecting a project starts a fresh conversation with the agent, model and
reasoning effort from your latest send in this app session. The same applies
to **New thread** in a project or worktree. Messages, attachments and elevated
permissions stay behind. If there is no available selection, a shell opens.

For a plain shell, right-click a project and choose **Open terminal**, use
**Open folder**, or drop a folder onto Projects. The **Open terminal** button
beside **Open folder** opens Duckweed's own reusable `experiments` folder in
the app data directory.

Deleted or unavailable folders turn gray and keep their place for a day. After
that they leave the list, but Duckweed keeps their name and description, so a
search still finds them and marks deleted folders. A folder that comes back returns to the
list. Right-click or press
`Shift+F10` on a folder to open the [project preview](docs/images/duckweed-project-preview.png).
It shows a description, file counts, open threads, local agent history
and token ranking. Counts depend on available local records. Antigravity reports conversations without token totals.

Use the **Terminal** selector under the input to choose an installed agent.
The **Resume a conversation** button searches local history by folder.
Sending a message to the main agent folds the thread into the sidebar and
returns you to Projects. The title shimmers while running and turns red when
an unread result arrives. Shell commands, slash commands and scheduled
messages keep the current view. Reduced motion skips the transition.

The sidebar remembers your last filter across launches. **Inbox** collects
approvals, errors and recent completions, including the thread you already
have open. Arrivals leave the current draft and selection alone. Clicking a
result clears its red title. Focusing the window or scrolling keeps it unread. If you leave without
replying, it stays in Inbox for 30 minutes by default. Sending a reply removes it
immediately and opens the next visible item, prioritizing unread results.
When nothing remains, you return to Projects.

A yellow triangle replaces the Inbox timer while the agent is waiting for
background work. Duckweed keeps the session awake, even under memory pressure.
If the agent resumes, its thread moves to **Running** and the next reply
returns to **Inbox** as unread. If the work ends without another turn, the
review timer starts again when you leave the thread or when the job ends,
whichever comes last. Keep Duckweed open to receive these updates.

Click the folder icon in the sidebar or the edit button in a project preview
to change its display name, icon and color. Renaming a project leaves the
folder on disk untouched. You can still search by its path. Hover over a project to
pin it or close all its open threads. Closing a project stops its sessions and
cancels linked schedules after one confirmation. Its folder stays in Projects.
Pinned projects stay first.

Individual thread pins appear above the project groups. Double-click a thread name or press `F2` to rename it.

In an agent conversation, `Ctrl+Shift+D` starts a blank thread using the same
CLI, model, effort and access settings in the same folder. The original
conversation keeps its messages, attachments, draft and schedules.
`Ctrl+Shift+E` opens a terminal in that folder. Both shortcuts also work
from Projects using the last selected thread. The clock in the title bar
manages scheduled messages and triggers for the current thread.

On the first launch after upgrading, each saved pane becomes an independent
thread. The previously focused one keeps the original checklist. Terminal IDs
stay the same so drafts and scheduled messages follow the right thread.

Use the [model menu](docs/images/duckweed-models.png) to change providers directly. Switching from an existing
conversation opens a fresh session in the same folder and keeps the original.
The new draft carries your unsent text and images. Expand **Continue from** to
review, edit or remove the excerpt before sending. It includes the first request
and up to four recent messages. Long messages are shortened. Past attachments,
tool results and reasoning stay out of the excerpt.

**Conversation actions** also offers **Hand off to another agent**. It defaults
to **Continue**. You can choose **Review** or **Implement**, or send to an open
conversation in the same folder without replacing its draft.

Choose **Create a Git worktree** in the command palette (`Ctrl+Shift+P`)
to start from the current commit on a fresh
`duckweed/<name>` branch in a sibling folder. This leaves uncommitted edits
in the original checkout. Closing a thread keeps its worktree on disk.

**Follow up** schedules a message for one or more established agent threads.
Choose when to start and how often to repeat. Enter a total number of sends
per thread or select **Repeat until canceled**. Delivery
waits for each conversation to become idle. Missed intervals do not cause a
burst after sleep. Keep Duckweed open and use **Scheduled** to inspect or
cancel pending messages. To keep the computer awake until the queue clears,
enable **Wait for scheduled messages** in **Power watch** before arming it.

![Scheduling a follow-up in two sample threads](docs/images/duckweed-follow-up.png)


## Workspace tools

Coding agents do not work in isolation. You still need to remember the finish
line, reuse good instructions, keep servers within reach, and decide what should
happen when a long-running job finishes. Duckweed keeps that surrounding work
inside a dock that shares the window with your terminals and agents. Open it
with `Ctrl+Shift+X`, switch tools without covering your conversation, and resize it to
fit the task.

The captures below use only built-in demo content. The project is intentionally
unattached, every prompt and checklist item is fictional, and the port IDs and
addresses are synthetic. No account, local path, repository content, credential,
or real public tunnel appears in these images.

### Give every agent its own checkout

**Worktrees** shows each checkout's open threads and how many commits it is
ahead of or behind the main checkout. Filter by branch, path, commit or thread.
Click the changed file count to review that checkout's diff, or click the branch
to copy it. You can also open the folder, copy its path or start a new thread.
Close its threads before removing a checkout. Removal keeps the branch and asks
for confirmation before discarding changes.

### See what your agents are told

**Context** gathers what each provider reads before it answers: instruction
files such as `AGENTS.md` and `CLAUDE.md`, local skills, and configured MCP
servers. Filter by **Project** or **User**, search the list, and expand the
groups you need. Open a file or its relative imports in the editor, or copy
its path. Server arguments, URL paths and environment values stay hidden.

### Keep the instructions and the finish line close

Prompt templates hold the instructions worth using again. Search them, copy
them, or drag a card directly into any terminal or agent composer. Templates are
shared across the app, so a good review or release prompt is available wherever
you need it.

The checklist belongs to one thread. Write down what that thread
must accomplish, check off completed work, and keep the remaining count visible
even while another tool is open. Finished items stay visible for a day before
they clear themselves, and every list survives restarts and updates.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/duckweed-tools-prompts.png">
        <img src="docs/images/duckweed-tools-prompts.png" alt="Duckweed prompt template library with reusable review, release, and debugging prompts" width="100%" />
      </a>
      <br />
      <sub><strong>Reusable prompts.</strong> Save once, then copy or drag a prompt into any shell or agent.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/duckweed-tools-checklist.png">
        <img src="docs/images/duckweed-tools-checklist.png" alt="Duckweed per-thread checklist with active and completed development tasks" width="100%" />
      </a>
      <br />
      <sub><strong>Per-thread checklist.</strong> Keep the acceptance criteria beside the work and see progress at a glance.</sub>
    </td>
  </tr>
</table>

### Turn a local server into a shareable preview

Processes shows what the project's threads left running: servers, watchers,
builds and tests, grouped by thread, each with its command line, age and the
ports it listens on. Search by thread, command, PID or port. Filter to
**Listening** or **Shared**, click a thread name to jump to it, or expand
**Details** to inspect child processes. Open or copy a local address, stop a process tree, or
create a temporary public HTTPS link without leaving Duckweed. Shared servers remain
clearly marked, and their tunnels stop when you stop sharing, close the process,
or exit the app.

<a href="docs/images/duckweed-tools-ports.png">
  <img src="docs/images/duckweed-tools-ports.png" alt="Duckweed port sharing showing a local development server and a second server with a synthetic public preview link" width="100%" />
</a>

<sub><strong>Local and public addresses.</strong> See which thread owns a server, copy its URL, and control sharing from the same workspace.</sub>

> A public link lets anyone who has it reach that development server. Treat it
> as temporary access, do not expose secrets or production data, and stop
> sharing when the review is over.

### Let the agents finish, then power down

Power watch is built for long tests, builds, and unattended agent runs. Choose
sleep or shutdown, select an idle period, and arm the watch. Duckweed monitors
all threads, waits through the cooldown, and
gives you a visible countdown with time to cancel before the operating system
action runs. Restarting Duckweed always leaves the machine alone.

<a href="docs/images/duckweed-tools-power.png">
  <img src="docs/images/duckweed-tools-power.png" alt="Duckweed Power watch configured to shut down after every thread has been quiet for two minutes" width="100%" />
</a>

<sub><strong>Power watch.</strong> Start the long job, arm a cooldown, and walk away without leaving the computer running all night.</sub>

### Everything in the dock

| Tool | What it keeps within reach |
| --- | --- |
| **Files** | Browse the current project, search across open projects, open files in the built-in editor, and insert paths into a terminal or agent. |
| **Worktrees** | List the repository's checkouts, see their changes and threads, start a thread in one, and remove finished worktrees. |
| **Checklist** | Maintain a persistent task list for each thread, including progress and recently finished items. |
| **Prompts** | Search, edit, copy, and drag reusable instructions into any shell or agent composer. |
| **Context** | Read the instruction files, local skills, and MCP servers each agent is configured with, and open any of them. |
| **Processes** | See what each thread left running, open or copy server addresses, share a temporary public preview, and stop a process tree. |
| **Power** | Sleep or shut down the computer after every thread has stayed idle for the selected cooldown. |

## Why Duckweed exists

You can leave one agent working, review another agent's changes, and run
tests in a shell. Each thread keeps its own draft and scrollback. **Running**
and **Inbox** help you find work that needs attention across projects.

Duckweed does not host your repository or wrap your coding tools in another
service. It runs the shells and CLIs already installed on your computer. Prompts
and settings stay on your device. Duckweed records daily thread counts and
focused time locally.

## Try it in five minutes

1. [Download the latest stable release](https://github.com/MusicMaster4/Duckweed/releases/latest).
2. Open the folder for the project you are working on.
3. Choose a coding agent from the **Terminal** menu and send a message.
4. Press `Ctrl+Shift+D` for another conversation or `Ctrl+Shift+E` for a terminal.
5. Use `Ctrl+Shift+G` to review the uncommitted diff before you commit.

Duckweed does not install coding agents, create provider accounts, or provide
API credentials. Install and sign in to the CLIs you already use first, then
confirm each one works in a regular terminal. The [quick start](docs/quickstart.md)
has platform notes and a first-workspace walkthrough.

## Download

### Stable

**[Download the latest stable release](https://github.com/MusicMaster4/Duckweed/releases/latest)**

This is the normal install and the recommended choice. The link is permanent:
GitHub always sends it to the newest stable Duckweed release.

### Beta

**[Download the newest Windows beta installer](https://github.com/MusicMaster4/Duckweed/releases/download/channel-testing/duckweed-beta-setup.exe)**

Beta builds ship earlier and may be rough around the edges. They follow their own
update channel, so a beta install receives beta updates and a stable install only
receives stable ones. Install the other build manually whenever you want to
switch channels. The beta download URL stays the same while the file behind it is
replaced on every beta release. macOS and Linux beta packages are attached to
each [versioned beta release](https://github.com/MusicMaster4/Duckweed/releases?q=prerelease%3Atrue).

### Android companion

Install the [stable Android companion](https://github.com/MusicMaster4/Duckweed/releases/latest/download/duckweed-companion.apk)
or the [beta Android companion](https://github.com/MusicMaster4/Duckweed/releases/download/channel-testing/duckweed-companion-beta.apk)
to receive encrypted agent-completion notifications, read completed responses,
and access your prompt templates on your phone. The **Prompts** tab lets you
search and copy the full text into any chat. Templates sync automatically from
the desktop and stay available offline after they have been downloaded. Pair it from **Settings > Agents > Mobile
notifications**. See [mobile notifications](docs/mobile-notifications.md) for
the privacy model and deployment setup.

In [Threads](docs/mobile-experience.md), the phone remembers your filter and
shares the desktop Inbox. Open **Projects** to start a terminal or agent
without changing the desktop selection. Recent folders use the remaining
space in the encrypted sync message after open threads have been included.

The desktop download action displays a phone-scannable QR code. After install,
the companion checks its stable or beta feed from **Settings**, verifies the
APK checksum, and opens Android's installation confirmation.

The Windows installer is per-user. It does not ask for administrator access, and
later updates can be installed from the version chip in the status bar or from
**Check for updates** in the command palette.

> Windows SmartScreen may warn on the first install because the installer is not
> yet code-signed. Duckweed's built-in updater still verifies every update with
> the project's update signature.

If the first launch does not go smoothly, start with
[troubleshooting](docs/troubleshooting.md). For a reproducible bug, the
[bug-report form](https://github.com/MusicMaster4/Duckweed/issues/new?template=bug_report.yml)
asks for the small amount of platform and shell information that makes a fix
possible.

## Platform support and prerequisites

Official releases include:

| Platform | Package | Update behavior |
| --- | --- | --- |
| Windows x64 | NSIS `.exe` | In-app updater |
| macOS Intel and Apple Silicon | Universal `.dmg` | In-app updater |
| Linux x64 | `.AppImage` | In-app updater |
| Debian and Ubuntu x64 | `.deb` | In-app updater with an authentication prompt |

On macOS, open the DMG and move Duckweed to Applications. Until the optional
Apple Developer ID and notarization credentials are configured for releases,
Gatekeeper may require right-clicking Duckweed and choosing **Open** on first
launch.

On Linux, make the AppImage executable before its first launch:

```bash
chmod +x Duckweed_*.AppImage
```

The AppImage updates itself in place. The deb package uses the system package
installer for updates, so Linux asks for authentication before applying one.

Windows Explorer folder actions and the taskbar completion badge remain
Windows-only. Their settings stay hidden on macOS and Linux.

Duckweed runs shells and coding-agent CLIs that are already installed on your
computer. Before launching an agent in Duckweed, install its CLI, sign in or
configure its provider credentials, and confirm that its command works in a
regular terminal. Duckweed does not provide agent accounts, subscriptions, or
API credentials.

## What it does

- **Real terminal sessions.** Each thread owns a shell backed by ConPTY on
  Windows and `openpty` on Linux and macOS.
- **Project navigation.** Group conversations by folder and switch between
  running agents, scheduled requests and recent completions.
- **Diff review.** Use the changes button in the title bar or press `Ctrl+Shift+G`.
- **A useful command palette.** Projects, shells, threads, settings, and
  updates are available through `Ctrl+Shift+P`.
- **First-class coding agent interfaces.** Launch Claude Code, Codex, Cursor
  Agent, Antigravity, Grok, or OpenCode for a conversation with tools, plans,
  permissions and diffs. Other agents keep working in the background.
- **Search and readable output.** Search terminal scrollback and optionally
  highlight paths, URLs, flags, hashes, diffs, warnings, and errors.
- **Shell discovery.** Duckweed finds PowerShell, `cmd`, Git Bash, WSL, Nushell,
  Bash, Zsh, and Fish when they are installed.
- **Workspace tools.** A resizable dock (`Ctrl+Shift+X`) for files, presets,
  reusable prompts, per-thread checklists, session statistics, local and
  shared ports, and automatic sleep or shutdown. See every tool in
  [Workspace tools](#workspace-tools).
- **Explorer integration.** Per-user context-menu entries open a folder in a new
  Duckweed thread or window straight from Windows Explorer, without administrator
  rights. Both entries can be toggled in the settings.
- **Completion signals.** Finished agent turns and commands can play a
  completion sound and mark the taskbar icon. The sidebar shows which threads
  are running or need your attention.
- **Local persistence.** Projects, conversations, schedules and drafts can be
  restored after a restart.

## Coding agents

When the custom agent UI is enabled, launching `claude`, `codex`, `agent`,
`grok`, or `opencode` opens a focused interface inside the current thread. The
installed CLI still runs locally and keeps its own authentication and provider
configuration.

Each thread owns its agent session. Switch threads to check on a running
command, respond to a request, or try another model in the same project.

The interface presents streamed responses, reasoning, tool calls, file changes,
plans, permission requests, token usage, and session history in a consistent
timeline while preserving each provider's identity. When Claude Code stops to
ask you something, the question arrives as a card you can answer by clicking a
choice, by pressing its number, or by writing an answer of your own. The composer supports slash
commands, workspace file mentions, queued follow-ups, and image attachments
where the provider accepts them. Model and reasoning controls appear when the
agent protocol exposes those choices.

If Codex ends a turn because the combined audio input is too large, Duckweed
checks the saved error and continues once in a copy of the conversation.
The copy replaces audio clips with text markers and keeps the other messages,
images, and tool results. The original conversation remains in session history.
Use **Stop** to cancel the continuation.

In Codex sessions, delegated subagents appear as a live fleet above the
conversation. Open one to inspect its status, prompt, child conversation, tool
activity, plan, output, and file changes. When the child thread accepts input,
you can send it a follow-up or redirect it without leaving the parent session.

Click **Agents** in the thread header (or **Agent map** in the subagent list)
to see delegation and direct messages for that thread. The map is a staircase of
desks: the lead agent sits on the top step and each worker sits one step below
the agent that delegated to it, joined by an arrow in the delegator's color.
An open laptop means the agent is working, a closed one that it finished, and an
empty chair that it is queued. The paper stack grows with the steps taken. Only
the latest message flies between desks. Click outside the map to close it. Select a worker to read
its exchanges, open **Transcript**, or use **Open in thread** to focus it in the
conversation with the agent list beside it. Selecting a worker also draws its
direct messages and dims everyone outside its chain of delegation. Select an
arrow or a message line to see just that pair's exchanges.
The map shows the child's working folder when reported and otherwise identifies
the thread's project. Some providers report delivery without message text or
only expose a final result.

On Android, open the map from the subagent list or from **Agent map** in the
thread's three-dot menu, which appears when the thread has subagents. It lists
the same desks top to bottom, with each worker indented under the agent that
delegated to it. Filter by status, tap an agent for its transcript and
messages, or open **Messages** to follow every exchange. It uses the history
available on the device, so it also works while the desktop is offline.

The model picker reads the active CLI's catalog. Opening the model or effort
menu, using the corresponding slash commands, or returning to the app lets
Duckweed refresh Claude Code and Codex choices. ACP agents such as Antigravity,
Grok, Cursor, and OpenCode update when the provider sends a new catalog or
configuration. Some providers only do this on session start or resume.
Android uses the focused desktop thread's choices.

### Commands, skills, apps, and provider features

The agent composer uses different prefixes for different kinds of input:

- Type `/` to browse commands exposed by the CLI, such as `/model`, `/effort`,
  `/compact`, or `/rewind` when the active provider supports them.
- Type `$` to browse filesystem-backed skills from `.agents/skills` and the
  active provider's local skill directory, such as `.codex/skills` or
  `.claude/skills`. Plugin and app bundles stay in **Extensions** instead of
  crowding this picker.
- Type `@` to browse installed apps and connectors. Workspace file mentions
  continue to use `@` when no matching provider app is available.

Typing `$` scans local skill folders automatically. Shared `.agents/skills`
entries work with every custom agent: Codex receives its structured skill
reference, while other providers are directed to read and apply the selected
`SKILL.md`. Typing `@` loads the provider's installed app inventory. Use
**Refresh** under the three-line provider-features button after installing or
changing an extension during an existing session. The same panel contains:

- **Extensions**, for skills, apps, plugins, MCP servers, hooks, workflows, and
  provider agents reported by the running CLI.
- **Tasks**, for background workflows, tasks, and Codex background terminals.
- **Support**, for the capabilities negotiated with the provider, including
  accepted input types, questions, forms, extensions, and runtime features.

Choose **Open native interface** under Support when a feature is available only
in the provider's terminal UI. Duckweed closes the structured harness and, when
the provider supports it, resumes the same conversation in the native CLI.
Finish or stop the active turn before switching interfaces.

Extension availability depends on the installed CLI version, account, plugins,
MCP configuration, and workspace settings. If Duckweed was already running
while you installed an update or rebuilt it from source, restart the app before
testing the new interface. **Refresh** also asks Codex to reload MCP configuration
from disk before fetching fresh skills, apps, and plugins. The service queues
that configuration refresh for loaded threads without restarting the daemon.

Codex browser control (the Chrome plugin) and Computer Use run through the
ChatGPT desktop app's local access host. Keep the desktop app open, signed in to
the same ChatGPT account as Codex, with the Chrome extension installed and the
controls enabled under **Computer use** in its settings. When Duckweed opens,
resumes, or forks a Codex conversation, it reads the desktop app's current host
settings and gives them to that conversation's `node_repl` and `cua_repl` tools.
The desktop app still decides whether access is allowed. If the desktop app
starts or restarts later, Duckweed reconnects idle conversations automatically.
A saved conversation takes about twenty seconds to reconnect, and a message
sent meanwhile waits for it. If a tool still reports a missing connection, the
provider-features panel shows the reason.

See [Desktop connection diagnostics](docs/codex-desktop-connections.md) for the
root cause, the connection lifecycle, and how it was verified.

Supported custom interfaces currently include:

- Claude Code and compatible Claudex launches
- Codex CLI
- Cursor Agent
- Grok CLI
- OpenCode

Choose which agents use **Custom Agent UI** in **Settings → Agents**, or toggle
an individual agent from the command palette. Disabled agents open in their
original terminal interface on new launches. Existing sessions keep their
current interface and continue running until you exit them.

## Statistics

Open **Settings > Statistics** to compare threads, agent turns and focus time
over 7, 14 or 30 days, or choose **All time** for all available workspace history.
Longer ranges group the chart by week, month or year. Hover over a bar to see
its breakdown. Switch the model list to **Open now** to include sleeping threads
and see their current models.

**Weekly focus** maps focused time by weekday and local hour. **Daily records**
shows the most recent day to reach each peak. Averages use days with at least
one thread opening, agent turn or focus sample.

Each new or resumed project thread counts once under its first reported model.
Restoring an existing workspace or changing tabs does not add another opening.
Focused time excludes hidden windows, lockouts and long timer gaps during sleep.
Daily counters stay in the local workspace. Earlier versions kept only 30 days,
so **All time** starts with the oldest remaining data. Statistics never scan
old conversations or query provider quotas.

## Local data and public sharing

Duckweed stores workspace state and statistics locally. Background
indexing can send filtered project metadata to your agent provider. Optional
semantic search sends descriptions and queries to OpenRouter. Pairing a phone
syncs encrypted workspace metadata and conversation history through the relay.
Provider CLIs can contact their own services.

The Processes tool's **Share publicly** action creates a temporary HTTPS address
through an outbound SSH tunnel when OpenSSH is installed. Duckweed falls back
to Cloudflare Quick Tunnels or ngrok when needed. Anyone with that address can reach
the selected local HTTP server and the other ports of the thread it was shared
from. Enable **Public links also reach the other threads' ports** before
sharing when your frontend and backend run in separate threads of the project.
Public links are intended for
development and testing, not production. Duckweed shows the link only after an
browser-style HTTPS check reaches its local proxy using normal DNS, without
bypassing provider warning pages. It also checks that the selected local server
responds over HTTP. Responses, uploads, WebSockets, and event streams are forwarded
without buffering the whole body. HTML adaptation preserves the document structure
and handles gzip, deflate, and Brotli responses, local asset URLs, redirects, and
cookies. A server restart within the same thread has a 30-second grace period to
keep the existing link. Ownership is checked again for incoming requests.

Keep Duckweed and the servers running, and the computer awake and online. Stop
sharing revokes access and closes existing connections. Closing the process from
the Processes tool or exiting Duckweed also stops its tunnel. Links are temporary and
depend on the tunnel provider and the visitor's network. Cloudflare Quick Tunnels
[do not support SSE](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/);
Duckweed displays a notice when using that fallback. No tunnel can make every
development app portable automatically: OAuth redirect allowlists, local HTTPS
servers, URLs embedded in worker scripts or stylesheets, and apps with strict
deployment-origin settings can require configuration for the public URL. Only
ports belonging to the included threads are authorized.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+Shift+N` | Open Projects |
| `Ctrl+Shift+J` | Search open threads |
| `Ctrl+Shift+L` | Toggle the thread sidebar |
| `Ctrl+Shift+D` | Start a thread with the current or last settings |
| `Ctrl+Shift+E` or `Ctrl+Shift+T` | Open a terminal in the current directory |
| `Ctrl+C` twice | Exit an integrated agent with an empty input. Confirm within 1.8 seconds. |
| `Ctrl+Shift+W` or `Ctrl+Shift+Q` | Close the current thread |
| `Ctrl+Shift+[` / `]` | Focus the previous / next thread |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Cycle threads |
| `Ctrl+1` … `Ctrl+9` | Go to thread N |
| `Ctrl+Shift+O` | Open a project |
| `Ctrl+Shift+P` | Open the command palette |
| `Ctrl+Shift+G` | Review uncommitted changes |
| `Ctrl+Shift+X` | Toggle the workspace tools panel |
| `Ctrl+Shift+F` | Search terminal output |
| `Ctrl+Shift+K` | Clear the focused terminal |
| `Ctrl+Shift+H` | Toggle output highlighting |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Increase / decrease / reset font size |
| `F11` | Toggle fullscreen |

Right-click copies a selection. With no selection, it pastes from the clipboard.

## Building from source

You will need [Bun](https://bun.sh/), [Rust](https://www.rust-lang.org/tools/install),
and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for
your operating system. Duckweed's locked Rust crates require Rust 1.88 or newer.

```bash
git clone https://github.com/MusicMaster4/Duckweed.git
cd Duckweed
bun install
bun run app
```

`bun run app` starts Tauri without watching the Rust backend. During backend
development, use `bun run app:watch` to rebuild when Rust files change.

Build the native installer or application bundle with:

```bash
bun run app:build
```

## How it works

Duckweed has a React and TypeScript interface backed by Rust through Tauri 2.
Terminal instances live outside React. Switching threads keeps the process and scrollback intact.

```text
src/
├── components/       workspace UI, agent interfaces, settings, palette, search,
│                     diffs, tools panel, updates
├── hooks/            thread navigation, Git change polling, update checks
└── lib/              layouts, terminal registry, agent adapters, persistence,
                      IPC, highlighting

src-tauri/src/
├── main.rs                Tauri commands and IPC
├── pty.rs                 one PTY session per thread
├── shells.rs              installed-shell discovery
├── project.rs             project and Git branch detection
├── git.rs                 diff and change collection
├── launch.rs              coding agent launch detection
├── agent_proc.rs          agent process supervision
├── agent_sessions.rs      agent session storage
├── agent_activity.rs      agent turn and activity tracking
├── ports.rs               listening-port discovery and forwarding
├── watch.rs / power.rs    power watch and sleep or shutdown actions
├── process_tree.rs        thread process inspection
├── fs.rs                  project file browsing
├── shell_integration.rs   Windows Explorer context-menu entries
└── recovery_store.rs      incremental workspace recovery
```

The PTY stream is transported as base64 and decoded incrementally, which keeps
split UTF-8 characters intact during large bursts of output.

## Development checks

```bash
bun run typecheck
bun test
cd src-tauri && cargo check
```

GitHub CI runs the TypeScript check, Bun test suite, and `cargo check` on Linux,
macOS, and Windows. Native release packaging is also performed on the matching
operating system before a release can be published.

Port-sharing regression tests run with `cargo test --manifest-path
src-tauri/Cargo.toml ports::`. Two opt-in tests create temporary public tunnels:
`public_tunnel_is_reachable_end_to_end` checks HTTPS and backend routing;
`public_browser_app_works_end_to_end` uses Node and an isolated headless browser
to check uploads, cookies, redirects, XHR, SSE, WebSockets, assets, and compressed
HTML. Set `DUCKWEED_TEST_BROWSER` to a Chrome or Edge executable, then run:

```bash
cargo test --manifest-path src-tauri/Cargo.toml public_browser_app_works_end_to_end -- --ignored --nocapture
```

These tests serve synthetic fixtures only and stop their servers and tunnels
when finished. They require internet access and an available tunnel provider.

Release builds come from two branches: `main` publishes stable releases and
`testing` publishes beta releases. The full versioning, signing, and updater
setup is documented in [docs/releases.md](docs/releases.md).

The Android companion and encrypted notification relay live in `android/` and
`relay/`. Their free Cloudflare/FCM, signing, and release setup is documented in
[docs/mobile-notifications.md](docs/mobile-notifications.md).

## Current scope

Duckweed is an active project. Projects, threads, real shells, custom coding
agent interfaces, search, Git diffs, local statistics, workspace tools
(files, saved presets, prompt templates, checklists, statistics, ports, power
watch), completion signals, Explorer integration, updates, and workspace
persistence are implemented.

Command blocks group commands submitted through Duckweed's composer and raw
PowerShell input. Duckweed's OSC 133 shell integration preserves edited command
text, command boundaries, exit status, and duration for block navigation, copy,
and re-run.

## Contributing

Issues, ideas, and pull requests are welcome. For bug reports, please include the
operating system, shell, reproduction steps, and relevant terminal output.

Most contributions branch from `testing` and open a pull request back into
`testing`. A successful code merge publishes a beta for validation. Maintainers
later promote tested changes from `testing` to `main`, which publishes the
stable release.

Read [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, required checks,
branch conventions, pull request expectations, and the complete release flow.

## License

Duckweed is source-available under the
[Duckweed Source-Available License 1.0](LICENSE.md). You may use, study, modify,
fork, and share the source for free. Selling Duckweed, charging for access to it,
or offering it as a paid service is not permitted.

This is not an open-source license as defined by the Open Source Initiative.
Future Duckweed releases may use revised terms; a release you already received
remains under the license that accompanied it.
