# desktop-touch-mcp

A Windows computer-use MCP server for giving LLM agents a safer contract with the outside world.

---

## Hero

### Headline

**A safer way for LLM agents to touch the outside world**

### Subheadline

`desktop-touch-mcp` is a Windows computer-use MCP server that gives LLM agents eyes, hands, and a better safety contract with dynamic interfaces.

### Short lead

It runs on **Windows 10 and 11**, and lets LLMs interact with Windows applications through screenshots, keyboard, mouse, Windows UI Automation, and Chrome DevTools Protocol.

But the real goal is not just “look at a screenshot and click some coordinates.”  
This project is exploring how LLM agents can interact with changing interfaces in a way that is more semantic, more bounded, and less fragile.

For the public site, it is better to say this plainly:

> **Windows 10 and 11. On Apple Silicon Macs (macOS 14 or later), a limited preview with four tools — see [macOS (preview)](https://github.com/Harusame64/desktop-touch-mcp#macos-preview). Linux is not supported.**

### CTA ideas

- `Open client setup`
- `Read the RPG explainer`
- `Browse the repository`
- `Read the preprint draft`

### Hero figure

![Snapshot-and-Act versus RPG](./assets/figures/hero-accident.svg)

The left panel shows the classic failure mode: an agent trusts an old view of the world.  
The right panel shows the alternative: treat state as provisional and validate trust before acting.

---

## What This Project Is

`desktop-touch-mcp` is a Windows MCP server.  
It gives LLMs access to screenshots, keyboard and mouse input, Windows UI Automation, Chrome DevTools Protocol, and related desktop-control tools.

But this project is not mainly about building a bigger tool catalog.

The deeper question behind it is:

> **How should an LLM agent interact safely with an external world that may already have changed while it was thinking?**

---

## Current Scope

For the public-facing site, the simplest honest message is:

- Windows 10 and 11 — the full toolset, driving the desktop through Win32, UI Automation, and Chrome DevTools Protocol
- macOS 14 or later on Apple Silicon — a limited preview with four tools (`desktop_state`, `desktop_discover`, `desktop_act`, `screenshot`)
- examples and setup flow are written for Windows-first local usage

---

## Quick Start

If you want to try the project first, the shortest path is:

```bash
npx -y @harusame64/desktop-touch-mcp
```

On first run, the launcher downloads the runtime for your system (Windows, or the macOS preview) from GitHub Releases,
verifies it, and caches it locally.

If you want ready-to-paste client config examples, add a dedicated setup page:

- `site/articles/client-setup.md`

---

## Project Status

Stable enough for daily work, and still moving.

- **In daily use** — 32 tools, a native Rust engine, and regular releases; used every day to drive real Windows applications — Notepad, Excel, Chrome, Windows Terminal, and whatever else is on the machine
- **Evolving release to release** — discover-then-act targeting, browser semantic targeting, Key Locker, typing into Windows Terminal and Word, clicking a label by its text in games and canvas apps, and the macOS preview keep gaining capability; each release notes what changed for you (see the [latest release](https://github.com/Harusame64/desktop-touch-mcp/releases/latest))
- **Evaluation still open** — systematic benchmarking of the ideas behind the design is still being built out, and the evaluation plan is public rather than implied

---

## Milestones

As the project evolves, we document major architectural shifts and milestones here.

### v2: A Sense of Touch
The 2.x series gives the agent something like sensory nerves. Before an act, `desktop_act` checks whether the target can still be touched and refuses under a named `reason` instead of guessing (2.0), and reads UI Automation deep enough to reach browsers, Electron apps and Word (2.1). When something cannot be touched, it says so: a suspended app's last frame, a covered window and a truncated list are no longer reported as seen (2.2). After an act, it reports what happened, including "the press may already have happened", and `browser_click` checks which window would take the click before moving the cursor (2.3). A touch that would miss is refused with nothing done: typing that would not land, a paste into the wrong Windows Terminal tab, and a scroll or click that would reach DevTools or a side panel instead of the page (2.4). Later 2.4 releases press a page element past its own label or a sticky header, as a person would, and refuse when a dialog, banner or overlay covers it (2.4.4), and let `mouse_click` press a label by its text, read by OCR, in a window UI Automation cannot see into, such as a game or a canvas app (2.4.5).
- [Read the v2 Milestone Article](./articles/v2-milestone.html) · [v2.0.0 release notes](https://github.com/Harusame64/desktop-touch-mcp/releases/tag/v2.0.0)

### v1.16: Scrolling That Reaches WebView Apps, and Means What It Says
Apps built with Tauri, Electron, WebView2 and CEF host their page inside nested child windows, often in a separate process, so the wheel went to the outer window, which ignored it — `scroll` reported success and nothing moved. It now finds the window that actually receives the wheel, with no per-framework configuration, and never searches outside the window you targeted. One `amount` unit also finally means one wheel notch on every path: on windows that expose no scroll position it had been sending a fortieth of a notch, so the default `amount:3` moved about seven pixels and looked broken. Ten notches now move roughly one screenful — the exact distance is still the app's own decision, as it is for a real mouse. And on windows that draw their own scrollbar, `scroll` compares the window's pixels before and after, so a call can report `delivered` instead of always coming back `unverifiable`. The `amount` change is breaking: divide any value you had inflated to compensate by 40.
- [v1.16.0 release notes](https://github.com/Harusame64/desktop-touch-mcp/releases/tag/v1.16.0)

### v1.15: A Closed Window Stops Catching Your Clicks
When an app you had been working with went away, its last known rectangle stayed in the window cache and kept claiming clicks — so a click was either refused as "outside the target window" or quietly delivered to whatever now occupied that part of the screen, and restarting the server was the only reliable cure. Cached windows now expire, a window that stops reporting a position is dropped at that moment, and an expired entry means "check again" rather than "unreachable". A click that names a window is refused when the point turns out to be inside a different application's window, and the response says which window is actually there — it used to be delivered and reported as success. In the same release, `keyboard` writes (`type` / `press` / `sequence`) started requiring a destination: a call that names no window now stops with a typed error before any key is sent, instead of landing in whatever window happened to be in front. The launcher also stops waiting forever on an unreachable GitHub: the release lookup and the download now give up after 15 seconds of silence, and `DESKTOP_TOUCH_MCP_OFFLINE_FALLBACK=1` starts an already-installed release instead of failing.
- [v1.15.0 release notes](https://github.com/Harusame64/desktop-touch-mcp/releases/tag/v1.15.0)

### v1.14: An Emergency Stop You Can Trust, and Captures on Every Monitor
The failsafe corner had no lower bound, so on a desktop with a monitor left of or above the primary one the trigger zone silently expanded into a full-width or full-height band across it — parking the cursor on a title bar could kill the server. The corner is now the top-left of the primary monitor only; the stop exits the server only while a tool call is running, and an idle session refuses new calls instead of tearing down a connection that stdio cannot re-establish; and a trigger is always written to the diagnostic log, with a Windows notification whenever the server exits or refuses a call. The same series makes `screenshot(displayId=…)` and `screenshot(region=…)` work on every monitor, negative coordinates included, moves the clipboard onto a native path that is faster and no longer trips antivirus heuristics, and removes a hidden quadratic cost that made large payloads crawl.
- [v1.14.0 release notes](https://github.com/Harusame64/desktop-touch-mcp/releases/tag/v1.14.0)

### v1.13: Multi-Monitor, and Clicks That Refuse Rather Than Land Elsewhere
`desktop_act` stopped refusing visually-found elements just because their window was not the focused one — on a multi-monitor desktop that check compared the element against whatever happened to be in the foreground, so plainly visible elements came back `entity_outside_viewport`. A minimised or hidden window now reports `origin_window_not_visible`, whose recovery actually works, instead of advice to scroll that never could. Mouse input reaches every connected monitor, including ones placed left of or above the primary: the underlying library used to pull such a point into the primary monitor and click whatever sat there while reporting success. When a click genuinely cannot be delivered it now fails with `CoordinateOutsideReachableBounds` or `CursorPlacementBlocked`, and clicks nothing.
- [v1.13.0 release notes](https://github.com/Harusame64/desktop-touch-mcp/releases/tag/v1.13.0)

### v1.12: Key Locker — the Terminal Autofills Your Passwords
Running `ssh` or `sudo` normally stops at a hidden password prompt an agent can't safely type into. The new `key_locker` tool stores SSH key passphrases and sudo / login passwords encrypted on your machine (Windows DPAPI) and fills them in when a bound command reaches its prompt — the secret is entered once into the locker's own secure dialog and is never shown to the assistant. Autofill only fires in a console opened by `key_locker(action='launch_console')`, a classic visible console the human can take over at any prompt, and every fill asks for confirmation by default. The returned `paneId` also gives `terminal` a title-change-proof way to keep driving the same pane through an `ssh` login (32 tools total).
- [v1.12.0 release notes](https://github.com/Harusame64/desktop-touch-mcp/releases/tag/v1.12.0)

### v1.11: Screenshots That Cost Less and See More
Screenshots stop inlining their pixels into every response. `screenshot` — and the Set-of-Mark overlays, diff frames, scroll captures, workspace snapshots, and `desktop_act`'s changed-region crop — now hand back a cheap `screenshot://by-ref/{id}` link to an image saved on disk, so routine look-act-confirm loops cost a fraction of the tokens; the agent spends them on pixels only when it actually opens the link. The same release adds a Windows.Graphics.Capture path so GPU-rendered and occluded windows return real pixels instead of black (with a `captureBlocked` signal when content genuinely can't be captured), plus two new tools — `screenshot_query` and `screenshot_gc` (31 tools total) — to inspect and prune the self-bounding on-disk cache.
- [v1.11.0 release notes](https://github.com/Harusame64/desktop-touch-mcp/releases/tag/v1.11.0)

### v1.10: A Visual-Only Act That Confirms Itself
On a target the accessibility tree can't describe — an Electron or PWA app, a game, a custom-drawn canvas, a Remote Desktop window — a successful `desktop_act` can now bundle a `roiCapture`: a PNG crop of *just the region that changed* plus a lease-less preview of the controls now visible there. That folds the old "act → `desktop_state` → `screenshot`" confirmation loop into a **single call** — confirm the result and find the next target in the same response. Controlled by `returnCapture` (`on-change` / `always` / `never`); never attached on structured targets, where `desktop_state` and `desktop_discover` are cheaper and exact.
- [Read the v1.10 Milestone Article](./articles/v1.10-milestone.html)

### v1.9: Semantic Targeting Reaches the Browser
The browser tools stop leaning on brittle CSS selectors. `browser_click` and `browser_fill` can now target an element by what it *means* (`by:'text' | 'role' | 'ariaLabel'` + a `pattern`), resolving to a single actionable target and **stopping** — rather than guessing — when the match is ambiguous. The same release teaches the browser to tell a real modal dialog from a navigation drawer: `browser_overview` reports a machine-readable `modal` state, and `browser_click` refuses to click *through* a blocking dialog instead of landing on its backdrop. It is "see entities, not coordinates" applied to the web.
- [Read the v1.9–v1.10 Milestone Article](./articles/v1.10-milestone.html) · [v1.9.0 release notes](https://github.com/Harusame64/desktop-touch-mcp/releases/tag/v1.9.0)

### v1.8: From Delivery to Completion, and Reaching Deeper Into Apps
The v1.5–v1.8 series extend trustworthy *delivery* into trustworthy *completion*. `terminal(action='run')` can now wait for a command to actually finish and report its real exit code (`until:{mode:'exit'}`), the new `excel` tool runs VBA macros over COM where formula-only tools can't, and the act-and-observe loop is hardened with race-free visual verification, idle-aware CPU dormancy, a diagnostic event log, and a deliberate-dwell emergency stop.
- [Read the v1.8 Milestone Article](./articles/v1.8-milestone.html)

### v1.4: From Observation to Memory and Trustworthy Delivery
The v1.3 and v1.4 series add two things on top of v1.2's per-response context: four cognitive memory layers the agent can re-query (`working`, `episodic`, `semantic`, `procedural`), and delivery verification that closes the silent-failure paths in browser, terminal, and keyboard sends. Plus typed error codes for refusals and a new opt-in `foreground_flash` channel for Windows Terminal.
- [Read the v1.4 Milestone Article](./articles/v1.4-milestone.html)

### v1.2: Putting Meaning Into the Response
The same 28 tools, but every response can now carry its own sense of time (`as_of`), engine confidence, and causal context (`your_last_action`, `events`) — opt-in via the new `include` argument. Existing callers stay byte-for-byte compatible; agents that opt in stop guessing and start observing.
- [Read the v1.2 Milestone Article](./articles/v1.2-milestone.html)

### v1.0: Less Surface, More Meaning
A significant consolidation of the tool surface (65 → 28 tools) and the transition to World-Graph and Auto-Perception as the default interaction model.
- [Read the v1.0 Milestone Article](./articles/v1.0-milestone.html)

---

## Why This Exists

Many GUI agents implicitly follow a simple loop:

1. Look at the screen
2. Think for a moment
3. Act using that remembered view

That sounds reasonable.  
On a real desktop, it is often wrong.

While the LLM is thinking:

- another window may come to the front
- a modal dialog may appear
- a button may move
- the target element may disappear

So the problem is not only whether the model is intelligent enough.  
The problem is also whether it is acting on assumptions that are already stale.

---

## Beyond Coordinate Roulette

One of the design ideas behind this project is what I publicly describe as **Beyond Coordinate Roulette**.

The phrase points at a familiar failure mode in UI automation:
the interface is treated as a flat picture, and action becomes a positional guess.

That usually sounds like this:

- maybe click somewhere around here
- maybe this is the right control
- maybe the old screenshot is still good enough

This project pushes in the opposite direction.

- See entities, not just coordinates
- See affordances, not just pixels
- Compare before and after in semantic terms
- Treat trust in external state as temporary, not permanent

In one sentence:

> **UI automation should not be a hidden version of coordinate roulette.**

### Suggested figure

`site/assets/figures/04-beyond-coordinate-roulette-map.mmd`

This figure contrasts two mindsets:

- coordinate-driven interaction on the left
- entity, affordance, lease, and guard on the right

---

## Core Ideas

This project keeps returning to four ideas.

### Provisional state

Do not keep observed state as timeless truth.  
Keep it as something that is probably true for now.

### Leased trust

Do not trust a target forever.  
Trust it through a short-lived lease.

### Guarded action

Before acting, check whether the assumptions behind that action are still valid.

### Demand-driven perception

Do not spend expensive perception on every step.  
Escalate only when the situation actually demands it.

---

## One Concrete Example: RPG

One concrete expression of these ideas is the **Reactive Perception Graph (RPG)**.

RPG is a layer that keeps external state provisional, tracks when that state becomes dirty or stale, and evaluates safety checks before an action is allowed to fire.

The intuition is simple:

> **Screenshots are not truth.**

### Suggested figure

`site/assets/figures/01-snapshot-vs-rpg.mmd`

On the top page, this figure should do just one job:
show how a conventional loop differs from an uncertainty-aware one.

---

## What You Can Explore Here

### Client setup

Copy-paste configuration examples for Claude, GitHub Copilot CLI, VS Code / Copilot Chat, OpenAI Codex, ChatGPT Developer mode, Cursor, and Gemini CLI.

### RPG explainer

A more accessible, diagram-heavy explanation of `Reactive Perception Graph`.

### Beyond Coordinate Roulette

A short explainer for the design philosophy behind entity-based, meaning-first UI interaction.

### Preprint draft

A more research-oriented write-up centered on `provisional state`, `leased trust`, and `guarded action`.

### Planned evaluation

What we want to measure, which failure modes matter, and how results will be published.

### Repository

The implementation itself, including desktop automation, perception, guarded execution, and entity-lease mechanics.

---

## Get In Touch

For the public site, the safest and simplest contact path is:

- bugs: GitHub Issues
- integration questions: GitHub Issues
- ideas and discussion starters: GitHub Issues first

Do not publish a direct personal email on the page for now.  
If a private contact path becomes necessary later, it can be added separately.

Suggested copy:

> Questions, bugs, or ideas? Start with GitHub.

Suggested links:

- `https://github.com/Harusame64/desktop-touch-mcp/issues`
- `https://github.com/Harusame64/desktop-touch-mcp/issues/new/choose`

---

## Current Status

This project currently mixes:

- features that are stable and used daily
- newer surfaces that are still gaining capability release to release
- ideas that still need clearer evaluation

The work happens in public: releases, changelog, and design notes are all in the repository.

---

## What Comes Next

Things planned for this site:

- a failure-case gallery
- an evaluation dashboard
- more explainer articles
- stronger visual diagrams for Beyond Coordinate Roulette and RPG

### Planned additions

- `site/articles/planned-evaluation.md`
- `site/assets/eval/*.json`
- `site/assets/figures/failure-cases/*.svg`

---

## Footer Link Ideas

- `GitHub Repository`
- `Beyond Coordinate Roulette`
- `RPG Explainer`
- `Preprint Draft`
- `Planned Evaluation`
- `Figure drafts`
