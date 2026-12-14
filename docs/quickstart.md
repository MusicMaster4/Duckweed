# Duckweed quick start

Start a project and run multiple threads in one window.

## Before you open Duckweed

You need:

- a project folder on your computer;
- a shell you already use; and
- any coding-agent CLI you want to run.

Duckweed provides the terminal workspace. It does not provide agent accounts,
subscriptions, or API credentials. Install and authenticate those tools using
their own instructions, then make sure each command works in a normal terminal
before launching it inside Duckweed.

## Install

Download the [latest stable release](https://github.com/MusicMaster4/Duckweed/releases/latest).

| Platform | What to download | First-launch note |
| --- | --- | --- |
| Windows x64 | `.exe` installer | The installer is per-user and does not need administrator access. SmartScreen may warn because the installer is not code-signed yet. |
| macOS | Universal `.dmg` | Move Duckweed to Applications. Gatekeeper may require right-clicking the app and choosing **Open** on the first launch. |
| Linux x64 | `.AppImage` or `.deb` | Run `chmod +x Duckweed_*.AppImage` before opening an AppImage. A `.deb` uses the system package installer. |

Stable is the recommended channel. The [beta release](https://github.com/MusicMaster4/Duckweed/releases?q=prerelease%3Atrue)
is for trying changes earlier and may be rougher.

## Make a first workspace

1. Click or drop a folder on **Projects** to start a terminal.
2. Run a command or choose your coding agent from **Terminal** below the input.
3. Send a message. Duckweed returns to Projects while the agent works.
4. Press `Ctrl+Shift+D` for a fresh conversation with the last settings or
   `Ctrl+Shift+E` for a terminal in that folder.
5. Open a red thread to read its result. Use `Ctrl+Shift+J` to search open
   threads, `Ctrl+Shift+G` to review changes or `Ctrl+Shift+N` to return to Projects.

Use **Inbox** to work through results. New arrivals leave your current thread
open. A read result stays for 30 minutes after you leave. Reply to move to
the next item right away.

To find a folder again, search **Projects** by name or purpose. Right-click
a folder to see its description and local usage. **Settings > Projects**
controls background descriptions, which use your agent quota by default.
Optional multilingual semantic search uses an OpenRouter key and may incur
charges. [See what data is sent](../README.md#project-search-and-privacy).

To change agents, click the model name in the composer. The original thread
stays available. Review or remove the attached context before sending the
next message.

Click a folder icon in the sidebar to choose its color. Use the clock in the
title bar to schedule a message or send a draft when another agent finishes.
Open **Power watch** to sleep or shut down the computer when work is done.

## Agent interface

Duckweed can show a native interface for supported local launches, including
Claude Code, Codex CLI, Antigravity, Cursor Agent, Grok CLI, and OpenCode. The original CLI
still runs on your computer and keeps its own authentication and provider
configuration.

If an agent opens as a normal terminal instead, first run its command outside
Duckweed. Then check that the custom agent interface is enabled in the command
palette. The [agent usage section](../README.md#agent-usage) lists the tools
Duckweed can scan locally even when it does not provide a custom interface.

## Next step

Read [troubleshooting](troubleshooting.md) if something is unclear, or open a
[bug report](https://github.com/MusicMaster4/Duckweed/issues/new?template=bug_report.yml)
with your platform, Duckweed version, shell, and reproduction steps.
