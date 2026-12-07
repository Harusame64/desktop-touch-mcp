# desktop-touch-mcp — System Overview

MCP (Model Context Protocol) server that lets Claude CLI drive any Windows desktop application.

> This document is the canonical overview of the **current implementation**. For the
> user-facing quick start and per-tool tables, see the top-level [README.md](../README.md);
> for design notes and remaining work, see the files under [`docs/`](./).

---

## Architecture

```
MCP client (Claude CLI / Cursor / VS Code / …)
    │  stdio or Streamable HTTP (MCP protocol)
    ▼
desktop-touch-mcp (Node.js / TypeScript)
    ├── Layer 0: Rust Native Engine (.node addon — @harusame64/desktop-touch-engine)
    │   │  Loaded automatically; transparent PowerShell fallback if unavailable
    │   │
    │   ├── UIA Engine (napi-rs + windows-rs 0.62)
    │   │   ├── Dedicated COM thread: OnceLock<Sender<UiaTask>> singleton, MTA initialized
    │   │   ├── UiaContext: IUIAutomation + TreeWalker + CacheRequest (7 props + 6 patterns)
    │   │   ├── Batch BFS: FindAllBuildCache(TreeScope_Children) — 1 RPC per tree level
    │   │   ├── 13 napi exports: tree(2) + focus(2) + actions(3) + search(2) + text(1) + scroll(3)
    │   │   └── AsyncTask: compute() on libuv worker thread → non-blocking Promise
    │   │
    │   ├── Image Engine (SSE2 SIMD)
    │   │   ├── computeChangeFraction — 8×8 block pixel diff (0.26 ms @ 1080p)
    │   │   ├── dHash — 64-bit perceptual hash (0.09 ms)
    │   │   └── hammingDistance — bitwise comparison
    │   │
    │   ├── Screen Capture Engine (GDI — ADR-031)
    │   │   └── gdi.rs — BitBlt of any virtual-screen rectangle (signed coords, multi-monitor) + PrintWindow
    │   │
    │   └── Image Processing Engine (SoM pipeline — v0.15.4)
    │       ├── preprocessImage() — grayscale (BT.601 u8) + bilinear upscale (2×/3×, Q16 fixed-point) + contrast stretch
    │       └── drawSomLabels()  — red bounding boxes + 5×7 bitmap-font ID badges ([1],[2],…) on RGBA buffer
    │
    ├── Layer 1: Engine (TypeScript)
    │   ├── nutjs.js        — mouse / keyboard (nut-js) + screen capture fallback (primary monitor only)
    │   ├── win32.ts        — Win32 API via koffi: window enum, DPI, PrintWindow, SetWindowPos,
    │   │                     getForegroundHwnd, getWindowClassName, isWindowTopmost, getWindowOwner
    │   ├── uia-bridge.ts   — UIA bridge: routes to Rust native → PowerShell fallback
    │   │                     13 functions: getUiElements, clickElement, setElementValue, etc.
    │   │                     detectUiaBlind(): sparsity guard (< 5 elements, nothing but the title bar, or the title bar and one element with no name and no pattern; OR single giant Pane ≥ 90% with < 5 other actionable elements)
    │   ├── ocr-bridge.ts   — Windows OCR runner + SoM pipeline (v0.15.4)
    │   │                     runSomPipeline(): Hybrid Non-CDP pipeline (8 stages)
    │   │                       capture → preprocess (Rust) → OCR → cluster → drawSomLabels (Rust)
    │   │                     clusterOcrWords(): 2-stage merge (char→word→element) via proximity heuristics
    │   ├── uia-diff.ts     — UIA snapshot diff (appeared / disappeared / valueDeltas / nameDeltas)
    │   ├── image.ts        — image encode (sharp): PNG / WebP 1:1 / crop
    │   │                     + screen-capture choke point (native GDI default, nut-js fallback — ADR-031)
    │   ├── layer-buffer.ts — per-window layer buffer: frame-diff detection (MPEG P-frame style)
    │   │                     Uses Rust SSE2 engine for computeChangeFraction / dHash when available
    │   ├── cdp-bridge.ts   — Chrome DevTools Protocol: WebSocket sessions + DOM→screen coords
    │   ├── window-cache.ts — window-position cache used by the homing-correction path (dx,dy)
    │   ├── event-bus.ts    — Win32 window-state event bus used by perception sensors
    │   ├── identity-tracker.ts — processStartTimeMs-based window identity; detects restarts
    │   ├── poll.ts         — shared pollUntil utility
    │   └── perception/     — Reactive Perception Graph (drives the Auto-Perception layer)
    │       ├── types.ts            — pure types: Observation / Fluent / PerceptionLens / GuardResult / PerceptionEnvelope
    │       ├── evidence.ts         — makeEvidence / isStale / confidenceFor (win32=0.98, image=0.60, inferred=0.50)
    │       ├── fluent-store.ts     — FluentStore: TMS-lite reconcile (newer seq wins; higher confidence wins)
    │       ├── dependency-graph.ts — fluentKey → Set<lensId> reverse index
    │       ├── lens.ts             — compileLens / resolveBindingFromSnapshot / expandFluentKeys
    │       ├── guards.ts           — 4 pure guards: identityStable / keyboardTarget / clickCoordinates / stable.rect
    │       ├── envelope.ts         — projectEnvelope: attention derivation + token-budget trimming
    │       ├── sensors-win32.ts    — only impure module; piggybacks event-bus 500 ms tick
    │       └── registry.ts         — central coordinator; max 16 lenses (LRU evict)
    └── Layer 2: 32 public MCP tools (30 stub catalog + 2 dynamic v2)
        See the catalogue below and [CHANGELOG.md](../CHANGELOG.md) for per-version history.
```

### Surface status

- **Current public surface**: 32 tools — 30 stub catalog + 2 dynamic v2 (`desktop_discover` / `desktop_act`)
- **Tool surface reduction (Phase 1–4) — shipped**: naming redesign, family merge dispatchers, browser rearrangement, privatize/absorb. Pre-Phase-1 surface was 65 tools.
- Phase design references (all Implemented):
  - [tool-surface-phase1-naming-design.md](./tool-surface-phase1-naming-design.md)
  - [tool-surface-phase2-family-merge-design.md](./tool-surface-phase2-family-merge-design.md)
  - [tool-surface-phase3-browser-rearrangement-design.md](./tool-surface-phase3-browser-rearrangement-design.md)
  - [tool-surface-phase4-privatize-absorb-design.md](./tool-surface-phase4-privatize-absorb-design.md)

### Rust Native Engine — Data Flow

```
[MCP Tool call]
    │
    ▼
uia-bridge.ts
    │  nativeUia?.uiaGetElements(opts)    ← existence check
    │  ├── Success → return result
    │  └── Error / null → runPS(script)   ← PowerShell fallback
    │      (not after a native TIMEOUT when no window the read could mean answers WM_NULL: internal #144)
    │
    ▼ (Rust path)
lib.rs  #[napi] uia_get_elements(opts) → AsyncTask<UiaGetElementsTask>
    │
    ▼ (libuv worker thread)
AsyncTask::compute()
    │  execute_with_timeout(8s, |ctx: &UiaContext| { ... })
    │
    ▼ (crossbeam channel → COM thread)
UIA Dedicated Thread (MTA)
    │  ctx.automation / ctx.walker / ctx.cache_request
    │  FindAllBuildCache(TreeScope_Children, ControlViewCondition, CacheRequest)
    │
    ▼ (bounded(1) reply channel)
Result<Vec<UiElement>> → napi Promise → JavaScript
```

### Performance (v0.15)

#### UIA Bridge — Rust Native vs PowerShell

| Operation | Rust Native | PowerShell | Speedup |
|---|---|---|---|
| `getFocusedElement` | **2.2 ms** | 366 ms | **163.9×** |
| `getUiElements` (Explorer ~60 elements) | **106.5 ms** | 346 ms | **3.3×** |
| **UIA weighted average** | | | **~82×** |

#### Image Diff Engine — Rust SSE2 vs TypeScript

| Operation | Rust SSE2 | TypeScript | Speedup |
|---|---|---|---|
| `computeChangeFraction` (1920×1080) | **0.26 ms** | 3.8 ms | **~15×** |
| `dHash` (perceptual hash) | **0.09 ms** | 1.2 ms | **~13×** |

---

## Structured replies (`structuredContent`)

A reply that is one JSON text block also carries that object as `structuredContent` (public #1068), made from the final text, so a script can read the data without parsing text meant for the model.

Other replies get no `structuredContent`. Claude Code (measured on 2.1.332) passes a reply's `structuredContent` to the model instead of its content, so an image, prose, or a second block would not reach the model. Image replies from `screenshot` (window, display, full screen and `mode='background'`) carry the capture's geometry as one JSON text block in the content instead; `detail='som'`, `diffMode` frames and `scroll(action='capture')` do not include it yet:

```json
{ "capture": { "width": 862, "height": 752, "mimeType": "image/webp", "captureId": "…", "uri": "screenshot://by-ref/…",
  "dotByDot": true, "origin": { "x": 100, "y": 80 }, "scale": 1,
  "window": { "hwnd": "4242", "title": "Ruffle - game.swf", "rect": { "x": 100, "y": 80, "width": 862, "height": 752 } },
  "frameRect": { "x": 100, "y": 80, "width": 862, "height": 752 }, "captureSource": "printwindow" } }
```

- `origin` is the coordinates the text gives, and `null` where it gives none. A full-screen dot-by-dot capture (the text says "no origin offset") is the primary monitor, at `(0, 0)`; a capture that is not dot-by-dot has `null`.
- `frameRect` is the rect the image starts at: the window's rect, or its visible frame for a composition-surface (WGC) capture, which excludes the invisible resize border; `origin` = `frameRect` + the crop. Compare `origin` with `frameRect`, not with `window.rect`.
- `scale` is `1` for a 1:1 dot-by-dot capture, less than 1 when `dotByDotMaxDimension` downscaled it (screen = origin + image / scale; unrounded in the JSON, rounded to 4 decimal places in the text), and `null` for a capture that is not dot-by-dot.
- `captureId` can be passed to `mouse_click` / `mouse_drag` instead of `origin` and `scale` (see Mouse).
- A reply that carries `structuredContent` sends its JSON twice, as text and as `structuredContent`. On Claude Code (as measured) the model sees one of the two; a client that forwards both to its model spends tokens on both.

---

## Action response shape (the `post` block)

Every action tool (`mouse_click`, `keyboard(action='press')`, `click_element`, …) returns a `post` block on success.

```json
{
  "ok": true,
  "post": {
    "focusedWindow": "Notepad",
    "focusedElement": { "name": "Text editor", "type": "Document", "hasValuePattern": true, "value": "memo" },
    "windowChanged": false,
    "elapsedMs": 42,
    "rich": {
      "diffSource": "uia",
      "appeared":  [{ "name": "Save dialog", "type": "Dialog" }],
      "disappeared": [],
      "valueDeltas": [{ "name": "File name", "before": "", "after": "memo.txt" }]
    },
    "perception": {
      "lens": "perc-1",
      "seq": 7,
      "attention": "ok",
      "guards": { "target.identityStable": true, "safe.keyboardTarget": true },
      "latest": {
        "target": { "title": "Untitled - Notepad", "foreground": true, "rect": {"x":78,"y":78,"width":976,"height":618} }
      },
      "changed": []
    }
  }
}
```

| Field | Meaning |
|---|---|
| `focusedWindow` | Foreground window title after the action. When a modal dialog (one that disabled its owner, or a standard dialog with no owner in the window list, such as a message box) was in front before or right after a successful action, the read waits about 120 ms at most for another window to come to the front: the window left in front after a dialog the action closed, or the dialog itself, after the wait, when it stays open. `null` with `focusedWindowUnread` when no listed window is in front |
| `focusedWindowUnread` | Present only when `focusedWindow` is `null`: `foreground_not_listed` (no window in front, or one the window list leaves out: untitled, such as the desktop after Win+D or the taskbar, invisible, tiny, or the key locker) or `foreground_unreadable` (the read failed) |
| `focusedElement` | UIA focused element: control type, `automationId`, and `hasValuePattern` — whether UIA exposes a value on it, an empty one included (unlike `browser_form`'s `hasValue`, which means a non-empty value). `value` and `name` are returned **only when this call named the window the focus ended up in** — by the window handle in any spelling the resolver accepts (`"4242"`, `"0x1092"`, zero-padded, spaced), or by the title argument THAT TOOL declares (`windowTitle`, and `title` for `focus_window` / `window_dock`) contained in that window's title; `"@active"` names nothing here, and neither do the window arguments of a call whose target came from elsewhere — `terminal`'s `paneId`, which the handler prefers, or a `fixId` the handler adopts. The focused element is otherwise whatever holds keyboard focus when the tool returns, which need not be what the tool acted on: `clipboard`, `notification_show` and a coordinate `mouse_click` were each measured carrying the whole value of a field they never touched. `name` rides with `value` because the advisory never reads it, while `type`, `hasValuePattern` and `automationId` always come back — withholding those would kill the success-path advisory. Naming the window narrows whose field, not what is in it — an acted-on field still comes back in full (UIA caps it at 4,096), CSS-masked ones in cleartext. `DESKTOP_TOUCH_POST_FOCUSED_VALUE` is gone; it was the way back to carrying the value everywhere. `null` when UIA is unavailable |
| `windowChanged` | Whether the foreground window changed between before and after |
| `elapsedMs` | Wall-clock duration of the action, including the wait after a modal dialog (above) |
| `hints.focusedElementWindowUnconfirmed` | **The road that left the reported element unconfirmed as belonging to a window this call named** — the same five words `postValueWithheld` uses, present on every such response, including one whose element has no value at all (where `postValueWithheld` is silent). It says *unconfirmed*, not *elsewhere*: `call_named_no_window` is the caller's to act on (name the window next time), while `could_not_verify_the_window` and `foreground_moved_during_read` mean the server could not tie the element to any window at all. The row is always whatever held keyboard focus when the tool returned, which is not always what the call acted on: measured with the window as witness, a coordinate click on a control that takes focus reports it exactly, and a click on a label or on the background reports the *previously* focused element, `type` included. This hint is the only thing that separates the two, because the read that would answer "what is under the point" is unusable where it matters — a vendor overlay covering the work area answers "desktop" for every point inside its rectangle |
| `hints.postValueWithheld` | **Why `focusedElement.value` is not there** — present only when it was withheld from a field that had one, absent on every call that carries its value. `call_named_no_window` (the call named none: `clipboard`, `notification_show`, a coordinate `mouse_click`, `"@active"`), `not_the_window_you_named` (a window was named and focus ended in another — including the modal-dialog road, where the resolver prefers a blocked owner's popup), `target_came_from_elsewhere` (a selector the handler prefers decided the target: `terminal`'s `paneId`, `scroll`'s `selector` / `target`, an adopted `fixId`), `foreground_moved_during_read` (the foreground changed identity while the element was being read), `could_not_verify_the_window` (the server could not tell where focus was — the enumeration answered nothing, or the process identity was unreadable, which on Windows means a service/system-account process or one that has already exited; measured, every window on a normal desktop answers). An empty field says the same thing a full one does: the reason answers the rule, not the contents |
| `rich` | **Opt-in** — present only when the caller passed `narrate:"rich"`. UIA diff block |
| `perception` | **Opt-in** — present only when the caller passed a `lensId`. Perception envelope (see below) |

### `narrate` parameter

Mouse / keyboard / UI-element tools take a `narrate` parameter.

| Value | Behaviour |
|---|---|
| `"minimal"` (default) | Just the `post` block; zero added cost |
| `"rich"` | Diffs a UIA snapshot before and after the action; result lands in `post.rich`. Lets callers skip the confirmation screenshot |

For `keyboard(action='press')`, rich mode only fires for state-transitioning keys (Enter / Tab / Esc / F5). Single-character keys silently downgrade to minimal.

---

## Tool catalogue

The 32 public tools group into six families. The **World-Graph V2** pair is the
recommended dispatch path; the coordinate / UIA / browser tools remain for
fallback and specialised work.

### 🌐 World-Graph V2 — discover-then-act (primary path)

The recommended way to operate any window, browser tab, or terminal. Instead of
guessing screen coordinates, you *discover* interactive entities (each carrying a
short-lived lease) and then *act* on an entity by its lease.

#### `desktop_discover`
Observe a target and return interactive entities with leases — no raw screen
coordinates (`view:"debug"` or `debug:true` adds each entity's rect). One surface spans four lanes: UIA (native windows / dialogs), CDP
(Chrome / Edge tabs), terminal, and a visual GPU lane (Set-of-Marks) for windows
UIA cannot see. Each entity carries a lease (`expiresAtMs` is the correctness
wall; `softExpiresAtMs` ≈ 60 % of TTL is the soft re-discover hint). TTL adapts
to `view` mode (`action` / `explore` / `debug`), entity count, and payload size,
capped at 60 s. Warnings (`visual_provider_unavailable`, `visual_provider_warming`,
`cdp_provider_failed`, …) tell the caller when a lane is degraded.

#### `desktop_act`
Act on an entity returned by `desktop_discover` (`click` / `type` / `drag`, …).
`select` is accepted by the schema and **refused on every target** — `action_not_offered`,
internal #154: nothing here offers that verb and no road performs it, so it used to fall
through to a press. Click the item instead. `type` / `setValue` on a control UI Automation
reports as a button, check box, radio button, hyperlink or menu item is refused the same way
(it used to go out as keystrokes and answer `ok:true`). The lease is validated before execution, and the response carries a
semantic diff (`entity_disappeared`, `modal_appeared`, `focus_shifted`, …) plus
the `attention` signal — so the caller can decide the next step without another
screenshot. On `ok:false` read `reason` and follow the recovery path:

> **`roiCapture` (visual-only targets).** On a UIA-blind target (Electron / PWA /
> game / custom canvas / RDP), a successful act can additionally bundle a
> `roiCapture: { roi, somImageRef, entities, source }` — the PNG crop of *just the
> region that changed* delivered **by-ref** (`somImageRef` is a `screenshot://by-ref/`
> resource the act also attaches as a `resource_link`; the inline `somImage` is
> `null` by default — open the ref only when you need the pixels) plus a lease-less
> preview of the entities now visible
> there — so the caller confirms the result and finds the next target in one call
> instead of a follow-up `desktop_state` + `screenshot`. The preview `entities`
> carry no lease (re-run `desktop_discover` to act on one). Controlled by the
> `returnCapture` input: `on-change` (default for visual-only targets — attaches
> only on a visible change), `always`, or `never`. Never attached on structured
> targets (browser/CDP, UIA-rich native), where `desktop_state` / `desktop_discover`
> are cheaper and exact. The semantic `diff` stays correct independently: it carries
> the discovered entities forward rather than re-reading text from the crop.

| `reason` | Recovery |
|---|---|
| `lease_expired` / `lease_generation_mismatch` / `lease_digest_mismatch` / `entity_not_found` | re-call `desktop_discover` |
| `modal_blocking` | `response.blockingElement` names the blocker. `role: "dialog"`: a separate dialog window has disabled the target's window (read from the OS at the moment of the act, not from the discover snapshot) — `desktop_discover` with `target.hwnd = blockingElement.hwnd`, answer it, then retry. Any other role: a window the discover snapshot holds (a UIA `Window`), used only when the OS could not say — `desktop_discover` with `target.hwnd = blockingElement.hwnd` when `hwnd` is present, otherwise `click_element(name=…)`; then re-discover the original target and act on the new lease (the refusal came from that snapshot, so the same lease is refused again). With no `blockingElement` and `response.detail` naming a dialog in a browser page, the element is behind that dialog and nothing was clicked; `detail` lists what the dialog offers: answer it with one of those (`desktop_discover` lists them) or Escape, then re-call `desktop_discover` |
| `entity_outside_viewport` | `scroll(action='to_element' | 'raw')` then re-call `desktop_discover` (re-discover instead when the window itself moved or closed) |
| `origin_window_not_visible` | the element's window is minimised / hidden → `focus_window(windowTitle)` to restore it, then re-call `desktop_discover` |
| `coordinate_outside_reachable_bounds` | the element is off the primary monitor, which coordinate-based mouse input cannot reach yet → move its window to the primary monitor and re-call `desktop_discover`, or use `click_element` (UIA invoke, cursor-free; not on a list, tree or grid item, whose Invoke opens, runs or edits it). `browser_click` is refused by the same guard — it clicks through the OS cursor |
| `keyboard_target_unsafe` | nothing was typed: the background write would have gone to a different control or window, or to a read-only control, or the field named (or its window) is disabled (`if_unexpected.detail` names which; for disabled, wait out whatever disabled it and re-discover) → put the focus on the field you named, then type again; `if_unexpected.detail` names the way back for the road the act took (on a window named by title, `desktop_act` with `action='click'` does it; on a window named by handle nothing here focuses a text field yet — re-discover by title, which a common dialog's title does not allow either; for another window, `focus_window` first); a field with no window of its own that did not take the value is refused `other_control` when the keyboard focus was then outside it, and if that refusal repeats after clicking the field, the field does not take the keyboard focus and cannot be typed into from here; never a foreground `keyboard` type. A `type` that took the background write route without being confirmed to have reached the field named answers `ok: true` with `landing: { confirmed: false, why }` — that landing is a report, not a state that can be resolved here, and it does not say the characters were sent (an empty `text` sends none and can still carry one). `DESKTOP_TOUCH_KEYBOARD_RUNG_UNCHECKED=1` turns the check off, and the background write goes wherever the focus is, as before; a comma-separated list of `other_control`, `other_window`, `read_only` and `disabled` turns only those grounds into marked successes |
| `foreground_not_allowed` | the paste into Windows Terminal did not go through (it needs the foreground): the user declined, dismissed or did not answer the question, the client cannot ask, the terminal is the window in front, split into panes, not a terminal tab, on another virtual desktop, closed, or changed or unreadable while the user answered; the text or title cannot be shown in full; or the paste itself failed (`if_unexpected.detail` says which, and whether anything was typed). Do not type into the terminal another way after a no |
| `value_not_applied` | a `type` / `setValue` went through the native UI Automation client to a control that is not a text field (not `Edit` or `Document`), the control accepted it, and its value read back unchanged for 300 ms after the write (measured on a WinForms NumericUpDown); nothing else was tried → do not retry it or type into the same control another way (on that control a keystroke landed at its caret); re-call `desktop_discover` and check the field before writing again. The PowerShell client does not make this check. Also a `type` / `setValue` into a WinForms editable combo box whose text then read back different from the text asked for (an AutoComplete may have completed it) → the detail says what the box held; nothing was undone, and the application takes that text when the focus leaves — set it again only if that is not the value you want. Also a `type` / `setValue` whose native UI Automation write failed after the field's value had changed to another value → part of it may have been written and nothing else was tried; look at the field before writing again. The PowerShell client does not make this check either |
| `executor_failed` | if `if_unexpected.detail` begins "Nothing was typed" or "Nothing was pressed", nothing was typed or pressed — do what detail says. When detail says the act may have taken effect or the item may be selected, look at the window first and do not press it again (`click_element` included). Otherwise the road this act took failed: a click falls back to `click_element` / `mouse_click` / `browser_click`; a type focuses the field and uses `keyboard(action='type', method='foreground')` |

> **Kill switch:** `DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1` hides `desktop_discover` /
> `desktop_act` from the catalogue and re-registers three V1 fallback tools
> (`get_windows` / `get_ui_elements` / `set_element_value`) for troubleshooting.
> The legacy `DESKTOP_TOUCH_ENABLE_FUKUWARAI_V2` opt-in is now ignored (V2 is
> default-on) and can be removed from your config.

### 📸 Screenshot family

#### `screenshot`
The most important tool. Three orthogonal modes.

| Parameter | Meaning |
|---|---|
| `windowTitle` | Narrow to a specific window |
| `displayId` | Target a monitor |
| `region` | Rectangle on the screen (with `windowTitle`, this becomes window-relative — handy to exclude the browser chrome) |
| `maxDimension` | Upscale cap (default 768 px, PNG mode) |
| `dotByDot` | **1:1 pixel mode** — WebP, no coord conversion needed |
| `dotByDotMaxDimension` | Long-edge cap under dotByDot. When set, the response carries `scale`; recover a screen coord via `screen_x = origin_x + image_x / scale` |
| `grayscale` | Grayscale cuts image size by ~50% — good for text-heavy captures |
| `webpQuality` | WebP quality 1–100 (default 60) |
| `diffMode` | **Layer diff mode** — only windows that changed are sent |
| `detail` | `"image"` / `"text"` / `"meta"` |
| `ocrFallback` | `"auto"` (default: OCR when UIA is sparse/empty or the foreground is Chromium) / `"always"` / `"never"` |

**Picking `detail`:**

```
detail="image"  — pixel image. Use when you need visual confirmation.
detail="text"   — UIA element-tree JSON. Inspect and operate on buttons / fields.
detail="meta"   — title + rectangle only. Cheap layout orientation.
```

When `detail` is omitted: `image` if `dotByDot`, `region` or `displayId` is given, else `meta`. `mode:"background"` and `diffMode:true` return images either way.

**Coordinate modes at a glance:**

| Mode | Tokens | Coord math |
|---|---|---|
| Default (768 px PNG) | ~443 | `screen = window_origin + img_px / scale` |
| `dotByDot=true` (WebP) | ~800–2765 | `screen = origin + img_px` (no conversion) |
| `diffMode=true` | ~160 (deltas only) | Only changed windows are sent |
| `detail="text"` | ~100–300 | Coords arrive as `clickAt` — no math at all |

**Recommended workflow:**
```
# Kick-off: see the whole desktop
workspace_snapshot()                     → I-frame + actionable elements for every window

# Efficient operate loop
screenshot(detail="text", windowTitle=X) → click via actionable[].clickAt
mouse_click(clickAt.x, clickAt.y)
screenshot(diffMode=true)                → only the windows that changed (~160 tok)

# Reach for pixels only when you really need them
screenshot(dotByDot=true, windowTitle=X) → 1:1 WebP, no coord conversion
```

A minimized target window is refused with `WindowMinimized` on the image, background, `text`, `ocr` and `som` roads (a terminal's `text` is still read through TextPattern): a capture of it would be only its caption buttons, and its UI Automation tree is the caption buttons or the controls as they were before it was minimized (public #1067). Restore it with `focus_window` (or `window_dock`) first. `desktop_discover` is not refused: it still reads UI Automation for apps that keep their tree while minimized, such as Chrome.

#### `screenshot(mode='background')`
A capture of the window itself rather than of the screen, retained for back-compat and explicit selection. The default `mode='normal'` window-targeted route already uses PrintWindow; when PrintWindow returns no data or an all-black frame it tries the window's composition surface (WGC, for a window visible on the current desktop — not minimised or cloaked) and falls back to a BitBlt of the screen region last, so most callers no longer need this flag. Use it to capture the window itself — its composition surface, or PrintWindow when that is not available or comes back blank — without the BitBlt layer, when the target window is legitimately all-black (terminal / dark editor / video frame).
- With `fullContent` (the default), a window visible on the current desktop (not minimised or cloaked) is captured from its composition surface (WGC) when it can be, and PrintWindow is the fallback; `fullContent=false` uses PrintWindow only.
- `dotByDot=true` emits 1:1 WebP. A WGC frame starts at the window's visible frame (DWM's extended frame bounds, inside the invisible resize border), and its origin is that frame's corner; when the visible frame cannot be read, it gives no origin — use `desktop_discover` for coordinates. A PrintWindow frame covers the whole window rect, and its origin is the rect's corner.
- `PW_RENDERFULLCONTENT` is the default flag (set `fullContent=false` for the legacy flag-0 mode when a GPU game / video window hangs PrintWindow).

> Word-level Windows OCR (`Windows.Media.Ocr`) is reached through `screenshot`
> itself — `detail="text"` with `ocrFallback="auto"` (default) fires OCR when UIA
> is sparse/empty or the foreground is Chromium; `ocrFallback="always"` forces it.
> The standalone `screenshot_ocr` / `get_screen_info` tools were absorbed during
> the Phase 1–4 surface consolidation.

- The OCR language is `DESKTOP_TOUCH_OCR_LANG` when set (a BCP-47 tag such as `en-US`), for every OCR read whose call gives no language (`ocrLanguage`, or `language` for `scroll(action='read')`); unset, malformed, or once an OCR shows Windows has no pack for it (win-ocr read with another engine), the locale's primary language (internal #460). While it is set but not in use, a read that gave no language says why (`ocr_language_config_ignored`): `mouse_click(text)`, `screenshot`'s OCR, `desktop_discover`'s OCR lane, `scroll(action='read')` and a `terminal` read over OCR (in `hints.warnings`), and `terminal(action='run')` passes it on from its read in its top-level `warnings`. `desktop_act`'s reads, before and after an action, do not. A pack added later takes a server restart.
- `detail:'ocr'` (and the `ocrFallback` read) maps a WGC frame's words through the visible frame too. When that frame cannot be placed (unreadable, or the window moved between the capture and the read), the words go through the rect and `hints.warnings` says they may be off by the border, about 7 px at 100% scaling (internal #457; win2 found no such case on normal or maximised windows at 96 dpi).

#### `screenshot(detail="text")` — SoM fallback
When `detectUiaBlind()` fires (fewer than 5 UIA elements, nothing but the window's title bar, the title bar and one element with no name and no pattern (a drawn canvas), or a single Pane covering ≥ 90% of the window with fewer than 5 other actionable elements), `screenshot(detail="text")` automatically activates the Hybrid Non-CDP pipeline instead of returning an empty element list:

1. Capture window via PrintWindow → RGBA buffer
2. Rust `preprocessImage()`: grayscale (BT.601 u8) + bilinear 2×/3× upscale + contrast stretch. Auto-clamps to scale=1 at >8 MP or ≥144 DPI.
3. Windows OCR → word list with bounding boxes
4. Two-stage clustering within each engine line: char→word merges (gap ≤ max(12px, 0.5× glyph height)) then word→element merges (gap ≤ 35px). When the left word ends in a CJK glyph or a Japanese access key (ファイル(F)) and the right one starts with a CJK glyph, either stage joins only up to 0.7× the line's height, since Japanese sets no word spaces: a wider gap there is two items (a menu bar read as one line). Two engine lines on one row join only where a CJK glyph almost touches a CJK glyph across them (gap ≤ 0.35× the shorter height, overlapping vertically by ≥ 0.7 of it): the engine sometimes splits one label over two lines, while an icon and its label sit a word space or more apart
5. Rust `drawSomLabels()`: red 2px bounding boxes + white badge with black ID number
6. Returns `somImage` (base64 PNG) + `elements[]` with `{ id, text, clickAt, region }`

Sharp library is the transparent fallback for `preprocessImage` if the native `.node` engine is unavailable (no feature loss, only performance difference). When `drawSomLabels` is unavailable (Rust engine not built), `somImage` is `null` — the `elements[]` list with `clickAt` coords is still returned, but without the visual annotation PNG. If the SoM pipeline fails at any stage, `screenshot(detail="text")` transparently falls back to the regular OCR word-list path.

#### `screenshot_query`
Read-only listing of the on-disk screenshot cache that backs the `screenshot://by-ref/{id}` links — **without re-reading any pixels**. Returns each capture's `captureId`, by-ref `uri`, dimensions, byte size, timestamp, and tag/window, plus whole-cache totals (`totalCaptures` / `totalBytes`). Filter by `tag` (case-insensitive) / `windowUuid` / `since` / `until`; page with `limit` (default 50, max 500) / `offset`; results are newest-first. Never returns a filesystem path (opaque-ref model). Opening a capture's bytes still costs tokens, so resolve a `uri` only when you actually need the pixels.

#### `screenshot_gc`
Reclaim disk space from cached screenshots by retention policy. **Dry run by default**: returns the captures that *would* be deleted plus a count/size of orphan files, and deletes nothing; a real delete needs BOTH `dryRun:false` AND `confirm:true`. Caps (all optional): `maxCount` (keep newest N), `maxTotalBytes` (keep newest under a byte budget), `maxAgeMs` (delete older than). With no caps the env defaults apply (newest 200 / 256 MiB). Scope to a single `tag`; `includeOrphans` (default true) also reclaims leftover on-disk files with no index entry. The newest capture is always kept by the count/byte caps, and only files inside the screenshot cache are ever touched.

#### Screenshot cache — storage & env
The cache lives under the per-user runtime dir by default. On a locked-down host where that dir can't be created or written, `getScreenshotCacheRoot` walks a write-probe ladder — `DESKTOP_TOUCH_SCREENSHOTS_DIR` (explicit) → runtime dir → `os.tmpdir()/desktop-touch-mcp/screenshots` — and uses the first writable dir (warned once to stderr); if every candidate fails the image emitters degrade to inline pixels rather than erroring. The chosen dir is still `realpathSync`'d and remains the anchored trust boundary, so a shared tmpdir is as safe as the per-user dir (the captureId ownership gate keeps foreign files un-addressable).

| Env var | Default | Effect |
|---|---|---|
| `DESKTOP_TOUCH_SCREENSHOTS_DIR` | *(per-user cache dir)* | Pin the cache dir; also the first rung of the write-probe fallback ladder. |
| `DESKTOP_TOUCH_SCREENSHOT_MAX_COUNT` | `200` | Keep at most N captures. |
| `DESKTOP_TOUCH_SCREENSHOT_MAX_BYTES` | `256 MiB` | Cap total cache bytes. |
| `DESKTOP_TOUCH_SCREENSHOT_MAX_AGE_MS` | *(off)* | Drop captures older than this (opt-in). |
| `DESKTOP_TOUCH_SCREENSHOT_AUTOPRUNE` | `on` | Auto-trim on each persist; `0` disables. |
| `DESKTOP_TOUCH_SCREENSHOT_MIN_EVICT_AGE_MS` | `60000` | Eviction floor (ms): never auto-evict a capture younger than this, protecting a just-handed by-ref link under multi-process use; `0` disables. |

---

### 🖥️ Window management

> The Z-order window list and active-window info that `get_windows` /
> `get_active_window` used to return are now part of `desktop_state.windows`
> (and `desktop_discover`). The two standalone getters were privatized in the
> Phase 1–4 consolidation.

#### `focus_window`
Bring a window to the foreground by partial title match.
```
focus_window(title="Notepad")
focus_window(title="Chrome", chromeTabUrlContains="github.com")  # activate a specific tab first
```
`chromeTabUrlContains` activates the matching Chrome/Edge tab by URL substring before focusing the HWND. If CDP is unavailable, the parameter is silently skipped and `hints.warnings` surfaces `"cdpUnavailable"`.

#### `window_dock(action='pin')` / `window_dock(action='unpin')`
Toggle always-on-top; `duration_ms` for an auto-release timer.

#### `window_dock(action='dock')`
Parks any window in a screen corner while keeping it topmost. Handy for keeping the Claude CLI visible while other tools work.
```
window_dock(action='dock')({title:'Claude Code', corner:'bottom-right', width:480, height:360, pin:true})
```
Parameters: `corner` (top-left / top-right / bottom-left / bottom-right), `width` / `height`, `pin`, `monitorId`, `margin`. Minimized / maximized windows are restored before docking.

**MCP-startup auto-dock via environment:**

| Env var | Meaning |
|---|---|
| `DESKTOP_TOUCH_DOCK_TITLE` | Required. `"@parent"` walks the MCP process's parent tree to auto-detect the terminal (title-independent; recommended) |
| `DESKTOP_TOUCH_DOCK_CORNER` | Default `bottom-right` |
| `DESKTOP_TOUCH_DOCK_WIDTH` / `HEIGHT` | `"480"` (px) or `"25%"` (workArea ratio). Auto-follows on 4K/8K |
| `DESKTOP_TOUCH_DOCK_PIN` | Default `true` |
| `DESKTOP_TOUCH_DOCK_MONITOR` | Monitor ID (default primary) |
| `DESKTOP_TOUCH_DOCK_SCALE_DPI` | `true` scales px values by `dpi/96` (opt-in) |

---

### 🖱️ Mouse

All mouse tools take `speed` plus `homing` / `windowTitle` / `elementName` / `elementId`. Success responses carry the `post` block (`narrate:"rich"` adds a UIA diff).

#### `mouse_click`
Click (`left` / `right` / `middle`). `doubleClick=true` for a double-click; `tripleClick=true` for a triple-click (selects a full line of text). If both are set, `tripleClick` wins.

**Homing correction (traction control):** compensates for window movement / occlusion that happens between the screenshot and the click.

| Tier | Trigger | Latency | Effect |
|---|---|---|---|
| 1 | Always (if cache) | <1 ms | `GetWindowRect` delta → (dx,dy) correction |
| 2 | `windowTitle` given | ~100 ms | `restoreAndFocusWindow` if the target went behind |
| 3 | `elementName`/`Id` + `windowTitle` + resize detected | 1–3 s | Re-query fresh coords via UIA `getElementBounds` |

```
mouse_click(x, y, windowTitle="Notepad")    # Tier 1 + 2
mouse_click(x, y, homing=false)             # correction off
```

The cache is refreshed automatically by `screenshot` / `desktop_discover` / `focus_window` / `workspace_snapshot`. A 60-second TTL keeps HWND reuse from steering the wrong window.

**Clicking in a capture (`captureId`, public #1070):** pass a screenshot's `captureId` (or its `screenshot://by-ref/` uri) and pixels of that image. The server places them from the origin and scale saved with the capture, in the window it was taken of, which is brought forward by handle (not by title). If that window has moved or resized since, the point is carried with its corner and the reply says so:

```json
{ "ok": true, "action": "click", "at": { "x": 220, "y": 340 },
  "capture": { "captureId": "…", "image": { "x": 40, "y": 60 }, "windowMoved": { "dx": 30, "dy": -10 }, "corrected": true } }
```

- `windowMoved: {dx, dy}` is added when the window's corner moved, and `windowResized: {from, to}` when its size changed; with a resize, `hints.warnings` also says the contents may have scaled or reflowed, so check the result. With either, `corrected` says whether the offset was applied: `false` with `homing:false`. `windowRectUnread: true` means the window's rectangle could not be read, so nothing was corrected.
- `atPoint` says whether the window's pixels around the point still look like the capture's, compared just before the click: `{changed, similarity}` (similarity 0–1). `changed: true` means the contents there were scrolled or replaced since the capture, so what was clicked may not be what the capture showed; the click is made either way and `hints.warnings` asks for a new screenshot. `{unread: …}` when the comparison could not be made. It compares the window's own pixels (PrintWindow or WGC), so a window covering the point is not seen; and a selected row that turns from grey to blue when homing activates the window can read as changed. Not read with `verifyDelivery:false`, for a display capture, or by `mouse_drag`.
- Refused before anything is clicked: `CaptureWindowGone` (the window was closed, or its handle now names a window of another process or a restarted one), `CaptureWindowMinimized` (still minimized when the click would be made: `homing:false`, or restoring was refused), `CaptureNotFound` (pruned or mistyped), `CaptureHasNoOrigin` (the capture's reply gave no origin: take it with `dotByDot:true`), and `InvalidArgs` for a pixel outside the image, `captureId` with `origin` or `scale`, or, for a window capture, an `hwnd` that is not the capture's window. A `windowTitle` that names another window, and `elementName` / `elementId`, are not used and are reported in `hints.warnings`; `narrate:'rich'` withholds its diff (`capture_target_unknown`).
- A display or full-screen capture has no window: its pixels are placed from its origin alone.
- **A Set-of-Marks element by its number:** `screenshot(detail:'som')` gives a `captureId`, and `mouse_click({captureId, element: 3})` clicks that reply's element 3 at its centre, following the window as above. The number names that one read, so a later OCR read that spells the text differently does not change what it points at. `atPoint` is `{unread: "annotated"}` for it: the image carries the drawn marks.

**Clicking by text (`text`, public #1068 / #1070):** `mouse_click({windowTitle | hwnd, text, nth?})` reads the window now by OCR (the pipeline discover's OCR lane uses) and clicks the label that reads `text`. It is for windows UI Automation cannot see into (games, Flash/Ruffle, canvas apps); a control UIA can see is clicked by `click_element`.
- The whole label must match: a SoM element, or a word span the element pass joined with its neighbour (`[OK] [Cancel]`). Width, case and spaces are ignored on both sides and every kind of dash is taken as `-`, so `Start` matches `Ｓｔａｒｔ` and `S t a r t` but not `Press Start to begin`.
- When the first read finds no label reading the text, the window is read once more with the aggressive preprocess (adaptive binarisation), inside the same call: a WinForms dialog's 9 px `OK` / `Cancel` are read only so (internal #451). The second read only adds: a label where the first saw nothing (not inside a first-read label, nor on its row close enough to have been joined to it). It never re-reads what the first read saw, so `Start` read out of a first-read `Press Start to begin` is not added and the whole-label rule holds. Nothing the second read found is clicked (the user's choice after an A/B on win2): an added label reading the text is listed first in `context.near` with its number (`context.rereadMatched`), added labels nearly reading it after the first read's near candidates, and the caller clicks one by number — one more call on these misses only. A refusal lists the first read, those added labels, and up to 10 others by confidence (`context.rereadUnlisted` counts the rest; past 50 labels in all, the added ones near names are kept first). `nth` past the first read's matches is not read again. No second read without the native preprocess or a placed window; one that fails, or of a window that moved or changed size, is not used and `context.rereadFailed` says why. It costs about 250 ms on win2's dialog, more on a large window at high DPI. `desktop_discover`'s OCR lane does not read twice.
- Nothing near is guessed. When no label matches, nothing is clicked and `TextNotFound` lists every label read (`context.read`: element number, text, clickAt, region and OCR confidence): stylised fonts read as `STRRT` or `Sta`, and the caller can call again with the text that was read. Labels equal to the text but for the OCR's o/0, l/1/i or a dash read as `ー`/`・`, or but for a Japanese label's access key (`ヘルプ(H)`, `開く(O)...`, `ファイル名(N):` for `ヘルプ`, `開く`, `ファイル名`), and labels that are the text with one or two characters more at one end (an icon read as a letter: `Å120 個の言語版` for `120 個の言語版`), are listed in `context.near` and are never clicked: call again with the text as read. When several match, nothing is clicked and `TextNotUnique` lists them (`context.matches`) beside every label read (`context.read`), so a match is told apart by what is around it; `nth` (1-based, top to bottom then left to right) picks one. A refusal saves the read as a capture (`context.captureId`) whose numbers are the labels' `element`: `mouse_click({captureId, element})` clicks one in the next call, chosen by its place or despite garbled text. No captureId when nothing was read or the read has no SoM image; then the labels carry no number. The lists stop at 50 and say how many more were read (on TextNotUnique, the read keeps the labels nearest the matches).
- A window on another virtual desktop is refused before it is read: bringing it forward would switch the user's desktop. `WindowOnOtherDesktop` names it (`context.hwnd`, `context.windowTitle`), and `context.sameTitleOnScreen` says whether another window on this desktop has a title containing the one searched for (case ignored). A window named by `hwnd` is not compared by title, so it answers `false`.
- `narrate:'rich'` withholds its diff (`text_target_unknown`): the window is found as the OCR finds it, which a diff by title cannot follow.
- The reply carries `clickedText: {text, read, nth, of}`. The point is read now, so the window cache's offset is not applied; the window is brought forward by handle as with `captureId`.
- Not with `x`/`y`, `captureId`, `origin`, `scale`, `element` or `fixId`, nor with `homing:false` (the window has to come to the front). One OCR read costs about 0.3–0.5 s.

#### `mouse_drag`
Drag (startX,startY) → (endX,endY). When homing is active, the end-point gets the same delta as the start. With `captureId`, both ends are pixels of that capture (reply `capture.from` / `capture.to`). Both endpoints are guarded; cross-window / desktop drags are blocked unless `allowCrossWindowDrag:true`.

#### `scroll`
The unified scroll dispatcher. `scroll(action='raw')` takes `direction` (`up` / `down` / `left` / `right`) and `amount` (step count, internally multiplied by 3 because nut-js's single step is tiny). The richer `action='to_element'` / `'smart'` / `'capture'` modes are documented under **Macro / scroll** and **SmartScroll** below.

---

### ⌨️ Keyboard

Responses carry the `post` block; `narrate:"rich"` attaches a UIA diff (state-transitioning keys only).

#### `keyboard(action='type')`
Text input.
- `use_clipboard=true` pastes the text from the clipboard instead of typing it, so it is **not run through IME conversion**. Required when typing URLs / paths under an active IME. Two things to know: it does not help while an IME **composition is already in progress** (the paste keystroke is consumed by the IME and nothing is inserted, though the call still answers ok — commit or cancel the composition first; `hints.clipboard.imeOpen` says when the IME was on at the paste), and your clipboard is replaced for the duration of the call and put back afterwards. The transaction runs inside the native addon; builds without it fall back to `powershell.exe` and are capped at about 12 000 characters. `hints.clipboard` reports which backend served the paste and whether the restore ran.
- Also required for text that contains em-dash (`—`), en-dash (`–`), smart quotes, or other non-ASCII punctuation — these can be intercepted as keyboard accelerators by Chrome/Edge. `keyboard(action='type')` detects these characters automatically and upgrades to clipboard mode (`method:'clipboard-auto'`). Opt out with `forceKeystrokes=true`.
- `replaceAll=true` sends Ctrl+A before typing to replace any existing content (requires the field to already be focused).

#### `keyboard(action='press')`
Key combos.
```
keyboard(action='press')(keys="ctrl+c")
keyboard(action='press')(keys="alt+f4")
keyboard(action='press')(keys="ctrl+shift+s")
keyboard(action='press')(keys="space", holdMs=400)   # a long press, e.g. a charged jump
```

In the foreground the keys stay down at least 80 ms by default (about 80–110 ms in practice: the wait rounds up to the 15.6 ms timer tick), about a person's keypress (people hold a key 80–150 ms, Dhakal et al., CHI 2018), before they are released. A game that reads key state once per frame needs a hold of about one frame: measured over 20 runs, 80 ms was seen every time at 12 fps (a frame is 83.3 ms), 40 ms at 24 fps. `holdMs` (0–1000) sets it per call; it applies to the foreground road only; when `holdMs` is passed and the background road is taken, `hints.warnings` says the hold was not applied. A hold made this way does not auto-repeat.

#### `keyboard(action='sequence')`
Runs ordered key steps inside a single keyboard lock — use it for Alt+letter / letter-mnemonic chains (e.g. classic menu navigation) where an intermediate tool call between presses would close the menu. The steps execute atomically so the menu state survives across the chord.

> **⚠️ Input routing gotcha (when `window_dock(action='dock')` is pinned)**
> `keyboard(action='type')` / `keyboard(action='press')` send to **whichever window is currently focused**. If `window_dock(action='dock')(pin=true)` has pinned the Claude CLI topmost, keystrokes can land on the CLI instead of the target app.
> Always call `focus_window(title=…)` first, then verify with `screenshot(detail='meta')` that `isActive=true` on the target. Canonical pattern: `focus_window → keyboard(action='press')/type → screenshot(diffMode=true)`.

---

### 🔍 UI Automation (UIA)

> **v0.15:** All UIA operations route through the Rust native engine by default (direct COM calls, 2–100 ms). PowerShell fallback activates automatically if the native engine is unavailable.

`click_element` returns the `post` block; `narrate:"rich"` adds a UIA diff.

#### `screenshot(detail="text")` ← recommended
Action-oriented element extraction. Every entry carries `clickAt` coords.

```json
{
  "window": "Notepad",
  "actionable": [
    { "action": "click", "name": "Settings", "type": "Button",
      "clickAt": {"x": 1025, "y": 136}, "id": "SettingsButton" },
    { "action": "type", "name": "Text editor", "type": "Document",
      "clickAt": {"x": 566, "y": 405}, "value": "Current text…" }
  ],
  "texts": [
    { "content": "Ln 1, Col 1", "at": {"x": 100, "y": 666} }
  ]
}
```

#### `click_element`
Click by name / ID via UIA `InvokePattern` — no coords needed.
```
click_element(windowTitle="Notepad", name="Settings", controlType="Button")
```

> The raw UIA tree (`get_ui_elements`), direct field setter (`set_element_value`),
> and single-element zoom (`scope_element`) were privatized in the Phase 1–4
> consolidation. `get_ui_elements` / `set_element_value` are re-registered as V1
> fallback tools only when `DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1` is set. For
> normal automation, `desktop_discover` (entity tree with leases) and
> `screenshot(detail="text")` (`actionable[]` with `clickAt` + `automationId`)
> cover the same ground.

---

### 🚀 Workspace

#### `workspace_snapshot`
The whole desktop in one call.
- Thumbnails (WebP) of every window
- `uiSummary.actionable` — interactive elements + `clickAt` per window
- Resets the layer buffer → becomes the I-frame for subsequent `screenshot(diffMode=true)` calls

```json
{
  "windows": [{
    "title": "Notepad",
    "region": {"x":78,"y":78,"width":976,"height":618},
    "uiSummary": {
      "actionable": [
        { "action": "click", "name": "Settings", "clickAt": {"x":1025,"y":136} },
        { "action": "type",  "name": "Text editor", "clickAt": {"x":566,"y":405}, "value": "…" }
      ],
      "texts": [{ "content": "UTF-8", "at": {"x":913,"y":666} }]
    }
  }]
}
```

#### `workspace_launch`
Launch an app + auto-detect the new window (diffs the window set before and after — handles localized UWP titles).

---

### 📊 Context & history

#### `desktop_state`
Lightweight OS + app context. See the current state without a screenshot.

```json
{
  "focusedWindow": "Notepad — Untitled",
  "focusedElement": { "name": "Text editor", "type": "Document", "value": "Hello" },
  "cursorPos": {"x": 523, "y": 401},
  "cursorOverElement": { "name": "Text editor", "type": "Document" },
  "windows": [...]
}
```

| Field | Meaning |
|---|---|
| `focusedElement` | UIA `GetFocusedElement` — the element with keyboard focus (name / type / value) |
| `cursorOverElement` | UIA `ElementFromPoint` — the UIA element directly under the cursor |
| `windows` | Z-ordered window list (the same `{title, region, isActive, …}` shape `desktop_discover` reports) |

On Chromium windows UIA is sparse, so `focusedElement` / `cursorOverElement` can be `null` — reach for the CDP tools there.

> The standalone `get_history` (recent-action ring buffer) and
> `get_document_state` (active CDP tab state) tools were privatized in the
> Phase 1–4 consolidation. The same data is now opt-in on any response via the
> `include` argument (`your_last_action` / `events` / the `working` /
> `episodic` memory layers, since v1.2/v1.3), and active-tab state comes back
> from `browser_open` / `browser_eval`.

---

### ⏱️ wait_until

#### `wait_until`
Server-side polling until a condition is met — no round trips from the LLM.

```
wait_until(condition="window_appears",           target={windowTitle:"Save complete"}, timeoutMs=10000)
wait_until(condition="window_disappears",        target={windowTitle:"Loading…"})
wait_until(condition="focus_changes",            target={fromHwnd:"132456"})
wait_until(condition="element_appears",          target={windowTitle:"Notepad", elementName:"Save"})
wait_until(condition="value_changes",            target={windowTitle:"Notepad", elementName:"File name"})
wait_until(condition="ready_state",              target={windowTitle:"Notepad"})
wait_until(condition="terminal_output_contains", target={windowTitle:"PowerShell", pattern:"Done"})
wait_until(condition="element_matches",          target={by:"text", pattern:"ready", scope:"#status"})
wait_until(condition="url_matches",              target={pattern:"/dashboard"})
wait_until(condition="file_contains",            target={path:"C:\\Users\\me\\AppData\\Local\\app\\log\\app.log", pattern:"avm_trace"})
wait_until(condition="process_exited",           target={windowTitle:"Ruffle"})
```

| Condition | Target fields | Answers when |
|---|---|---|
| `window_appears` | `windowTitle` | a window matching the title is open |
| `window_disappears` | `windowTitle` | no window matches the title |
| `focus_changes` | `fromHwnd` (optional; default: the foreground window when the wait starts) | another window is in front |
| `element_appears` | `windowTitle`, `elementName` | the UIA element is in the window |
| `value_changes` | `windowTitle`, `elementName` | the element's value differs from its first read (an element that disappears reads as empty, so it counts as a change) |
| `ready_state` | `windowTitle` | the window is visible and not minimized |
| `terminal_output_contains` | `windowTitle`, `pattern`, `regex?` | the terminal's output contains the pattern |
| `element_matches` | `by` (`text` / `regex` / `role` / `ariaLabel`), `pattern`, `scope?`, `port?`, `tabId?` | a browser element matches |
| `url_matches` | `pattern`, `regex?`, `port?`, `tabId?` | the browser tab's URL matches |
| `file_contains` | `path` (absolute), `pattern`, `regex?`, `fromOffset?` | a new line in the file matches |
| `process_exited` | `pid`, or `windowTitle` for the process owning that window | the process is gone |

`element_appears`, `value_changes` and `terminal_output_contains` poll at most once every 500 ms (a smaller `intervalMs` is raised to 500).

`file_contains` answers the first line written after `target.fromOffset` (default: the file's end when the wait starts) that matches, cut to 500 characters, with the byte offset after it; it reads and never writes. `process_exited` answers when the process is gone; there is no exit code, since this server did not start it.

| Parameter | Meaning |
|---|---|
| `condition` | One of the 11 values above |
| `target` | Condition-specific fields (table above). **Also accepts a JSON-stringified object** (see *Param coercion*) |
| `timeoutMs` | Default 5000, 100–60000 |
| `intervalMs` | Poll interval. Default 200, 50–5000 |

---

### 🖥️ Terminal

`terminal` is a unified dispatcher over `run` / `read` / `send`.

#### `terminal(action='run')`
Sends a command, waits for it to complete, and reads the output in one call. How
"complete" is decided is controlled by `until`:

| Mode | Waits for | Best for |
|---|---|---|
| `quiet` (default) | output to fall silent for `quietMs` | short interactive commands |
| `pattern` | a string/regex you expect in the output (optional `quietMs` settle fallback) | long commands with a known final marker |
| `exit` | the command to actually **finish** — returns the real process exit code | when you need completion or the exit code |

`mode:'exit'` appends a completion marker whose *printed* form differs from its
*typed* form, so it never matches the echoed command line (even for multi-line
input). Pass `shell` explicitly (`'bash'` / `'powershell'`) — `shell:'auto'` reads
the shell from the window, but it cannot see a shell running *inside* SSH / WSL and
returns `ExitModeShellAmbiguous` when the process is genuinely unidentifiable (e.g.
Windows Terminal). `cmd.exe` is not yet supported. Unsafe input (unterminated quote
/ here-doc / `$(…)` / trailing `\` or backtick) is rejected up front rather than
hanging.

```js
terminal({ action:'run', windowTitle:'pwsh', input:'npm run build',
           until:{ mode:'exit', shell:'powershell' } })
// → completion: { reason:'exited', exitCode:0, elapsedMs:… }, output: real output only
```

#### `terminal(action='read')`
Reads the current buffer of PowerShell / cmd / Windows Terminal via UIA `TextPattern`, falling back to OCR.

```json
{ "text": "PS C:\\> echo hello\nhello\nPS C:\\> ", "source": "uia" }
```

#### `terminal(action='send')`
Sends raw input to a terminal. `waitForPrompt` blocks until the next prompt reappears.

> **Targeting by `paneId`.** `read` / `send` accept an optional `paneId` (the decimal
> window handle returned by `key_locker(action='launch_console')`) as an alternative to
> `windowTitle` — provide one of the two; `paneId` takes precedence. `send` binds
> directly to that exact window even after its title changes (e.g. an `ssh` login
> renaming the window to `user@host`). `read` resolves the pane's current title under
> the hood and declines — rather than risk reading a same-title sibling — when that
> title is no longer unique among open windows.

---

### 📊 Office (Excel)

#### `excel`
Author and run Excel VBA macros over COM late binding — the headline differentiator
against formula-only assistants that cannot execute VBA.

- `action='run_vba'` writes a `Sub` into a managed Trusted Location
  (`%LOCALAPPDATA%\desktop-touch-mcp\trusted-vba`), opens it, and `Application.Run`s
  the macro. `macroName` must appear as `Sub <name>(…)` in `code` (else
  `VbaMacroNotFound`). A runtime error in the macro fails the call with its VBA error
  number and text. A hidden run still running after `timeoutSeconds` (default 30) has its
  Excel ended and fails the call: a compile error, a MsgBox, `End` or an endless loop
  would otherwise never return. A visible run is timed only when `timeoutSeconds` is given.
- `action='check_access_vbom'` is a read-only preflight returning
  `{ trusted, lockedByPolicy, scope }` — run it first so the remediation hint
  pre-empts an opaque COM failure inside `run_vba`.
- One-time setup: `node scripts/enable-access-vbom.mjs` registers the Trusted
  Location and the required HKCU trust keys; Excel must be restarted afterwards.
  Excel COM is single-threaded, so calls serialise through the bridge's worker
  thread.

```js
excel({ action:'check_access_vbom' })                       // → { trusted:true, scope:'hkcu' }
excel({ action:'run_vba',
        code:'Sub Demo()\n  Range("A1").Value = "Hello"\nEnd Sub' })
```

---

### 🔐 Credentials

#### `key_locker`
Manage credentials the terminal autofills for you (SSH key passphrases, sudo / login
passwords). The secret is entered once into the locker's own secure dialog (a separate
helper process) and stored encrypted on this machine (Windows DPAPI, current user); it
is **never** shown to the assistant or sent through this tool. Autofill then happens
automatically when a bound command reaches its credential prompt — a saved secret is
never filled by hand. But autofill **only fires in a console opened by `launch_console`** — a
pre-existing terminal is never autofilled.

- `action='launch_console'` launches (or reuses) an autofill-capable anchored console
  and returns `{ paneId, windowTitle }`. Run the `ssh` / `sudo` command into it with
  `terminal({ action:'send', paneId })`. The console is a classic visible Windows
  console the human can watch and type into — you can take over at any prompt. Pass
  `fresh:true` to force a new console instead of reusing the current one.
- `action='save'` enrolls a credential for a binding URI (`ssh://user@host:22`,
  `sudo://host/user`, `https-cred://host:443`, `sshkey:SHA256:…`): it opens the secure
  dialog and stores the secret. The first `save` (or `launch_console`) also shows a
  one-time enable confirmation (first-run consent). An `ssh` save needs the host key
  already in `known_hosts` — connect to the host once first.
- `action='fill_once'` (`paneId`, `reason`) is for a prompt autofill does not handle — an
  `ssh` run inside another `ssh` session, or a login you do not want saved. The user types
  the secret into the locker's dialog (which shows the assistant's `reason`), it is typed
  once into that `launch_console` pane's current password prompt, and it is forgotten.
  It types only while the pane's console is not selecting text (Mark, or a mouse selection: `console_selecting`),
  and while an `ssh` / `sudo` runs in front in that pane (a process there is waiting for it; one
  started in the background is declined as `other_reader`, unless a script opened its process handle itself)
  with the console not echoing input,
  and only if the pane shows the same prompt after the dialog closes. The prompt check reads the English
  `password` prompt forms and ssh's key-unlock prompt (`Enter passphrase for key …:`); a
  Japanese prompt is declined for now.
  With `tag` (letters, digits, `.` `_` `-`, up to 32; at most 8 per pane) the typed secret is
  instead kept in the locker's memory for that pane until the pane closes; a later `fill_once`
  with the same tag shows the user a one-click **Fill / Cancel** (with the tag and the `reason`)
  instead of the typing dialog, and every check above still runs. Its **Don't ask again** box (off by default)
  makes later fills of that tag in that pane skip the confirm at a prompt with the same text (the prompt's rows and the row above them)
  (`tagAlways:true` in the reply, `paneTagsNoConfirm` in `list`); it is recorded only when that fill goes in.
  Other tags and other prompt text still ask, and a retype or `forget_tag` ends it. A remote prompt that copies
  the text exactly is not caught. `retype:true` types it again;
  `action='forget_tag'` (`paneId`, `tag`) erases it. A kept secret is never written to disk.
  The locker's password and confirm windows close by themselves within about 3 minutes (inside the server's
  wait); `fill_once` then answers `dialog_timeout`, and `save` answers `captured:false` with `timedOut:true`.
- `action='list'` shows saved bindings (metadata only) and `paneTags`, the kept tag names per pane. `action='forget'` deletes a
  binding and its secret. `action='set_policy'` toggles per-binding autofill
  confirmation (every autofill asks by default). `action='status'` reports whether the
  locker is enabled and the binding count.
- Windows-only. Disable the whole feature with `DESKTOP_TOUCH_DISABLE_KEY_LOCKER=1`.
  The helper executable is currently unsigned, so Windows SmartScreen / antivirus may
  show an "unknown publisher" warning on first run (expected; code signing is planned).

```js
key_locker({ action:'save', uri:'ssh://user@host:22' })     // opens the secure dialog → { captured:true }
key_locker({ action:'launch_console' })                     // → { paneId:'12345678', windowTitle:'dtm-locker-console-…' }
terminal({ action:'send', paneId:'12345678', input:'ssh user@host' })  // password fills at the prompt
```

---

### 🩺 Diagnostics

#### `server_status`
Reports native-engine health and feature activation — whether the Rust UIA / image
engine loaded, which fallbacks are active, and version / capability flags. Use it to
confirm the native path is live (vs the PowerShell fallback) when latency looks off.
`engine.nativeUia` says why UIA is on PowerShell: `disabled` when `DESKTOP_TOUCH_DISABLE_NATIVE_UIA=1` —
a diagnostic switch that takes the native UIA engine out and keeps the rest of the native addon, used
to test the fallback road: UIA calls that have a PowerShell version go through it, the two scroll reads
that have none are skipped, and `foreground_flash` skips its paste-warning dialog scan — or
`unavailable` when the addon has no UIA engine. The aim probe's first row
(`DESKTOP_TOUCH_AIM_PROBE=1`) records the same field.
`engine.nativeUiaEvidence` says whether the native UIA engine actually ran in the process. The engine
and the OS answer it, not the switch:
- `comThreadStarts` and `tasksSent` are the engine's own counts.
- `uiaCoreLoaded` says whether Windows has `UIAutomationCore.dll` loaded.

Under the switch, a thread start or a task means native UIA ran anyway. The field is read on every
call, so a `server_status` taken after an act sees what that act did. `null` means the addon cannot
say. The probe's first row records it too.
- The counts are attempts: a task that failed to reach the thread is still counted. So 0 means "never
  tried", and in normal running a thread start comes with at least one task.
- The counts are the primary evidence. `uiaCoreLoaded` only supports them, because another component
  (an IME, an assistive tool) can load the DLL into the process for its own reasons. Take its baseline
  in a fresh process before relying on it.
- The counts are per process. `health.pid` says which process a reading came from, so a server that
  restarted between two readings is not mistaken for one in which native UIA never ran.

#### Diagnostic log — resolution and dispatch trail
`%USERPROFILE%\.desktop-touch-mcp\logs\diagnostic.log` (JSONL, on by default; rolls to
`diagnostic.log.1` above 64 MiB with two generations kept — grep `diagnostic.log*` for older
records) carries a `resolve`
record for every title→window lookup — match count, chosen window, runners-up, and a
`fallback:"process-name"` flag when `terminal` fell back to matching by image name — and a
`dispatch_sink` record immediately before every `keyboard` / `terminal` / `scroll` write and
`desktop_act`'s BACKGROUND writes (its UIA / CDP / mouse executors are not instrumented), naming the
channel, the addressed handle and the foreground window at that instant. "Immediately before" is
load-bearing: each event sits at the native call boundary, past every guard, validation and early
return, and a character-payload sink writes nothing when the payload is empty — so the log does not
claim a dispatch that did not happen. Records from one tool call
share a `callId`, so a resolution and the write it produced stay joined when calls overlap. Window
titles are hashed (`sha256` truncated to 8 hex + UTF-16 length); `DESKTOP_TOUCH_RESOLVE_LOG_RAW=1`
adds the raw text alongside the hash. Nothing is written when the log is disabled — no hashing, no
Win32 read.

---

### 🌐 Browser CDP (Chrome / Edge)

Available once Chrome / Edge is running with `--remote-debugging-port=9222`.

```bash
chrome.exe --remote-debugging-port=9222 --user-data-dir=C:\tmp\cdp
```

#### `browser_open`
Connect to CDP and list tabs. The returned `tabId` pins subsequent calls to a specific tab. Each tab carries an `active` flag, and the top-level response surfaces the currently-focused tab.

Pass `launch:{}` (or `launch:{browser, userDataDir, url, waitMs}` overrides) to auto-spawn Chrome / Edge / Brave in debug mode when no CDP endpoint is live on the target port. The launch step is **idempotent**: if an endpoint is already live, the spawn is skipped and connect proceeds. Omit `launch` for pure connect (fail if no endpoint).

#### `browser_locate`
CSS selector → physical pixel coords.
Formula: `physX = (screenX + chromeW/2 + rect.left) * dpr`, with the browser chrome (tab strip + address bar) and `devicePixelRatio` already baked in.
`inViewport` is judged from the element's centre point, so a 1-pixel overflow does not flip it to `false`.

#### `browser_click`
`getElementScreenCoords` + `ensureBrowserFocused` + nut-js click in one step. If the element is out of the viewport, returns a message telling the caller to scroll it into view instead of guessing.

#### `browser_eval`
Discriminated dispatcher with three actions:
- **`action:'js'`** — Evaluate JS via `Runtime.evaluate` (CDP). `awaitPromise=true`, so `await` works. Exceptions from the page surface as `JS exception in tab: …`.
- **`action:'dom'`** — Return `outerHTML` of an element (or `document.body`), truncated to `maxLength`. Missing-element errors come back as a structured `{"__cdpError":"…"}` so the caller can distinguish "no match" from "empty HTML".
- **`action:'appState'`** — One CDP call that scans the well-known places SPAs stash their hydration payloads (see `appState` section below).

All three actions share the dispatcher's `withPostState` wrap, so guards run and `post.perception` is attached when a `lensId` is supplied.

> **Caveat — React / Vue / Svelte controlled inputs:** Setting `element.value = ...` via `browser_eval(action:'js')` does **not** update the framework's internal state. Use `browser_fill(selector, value)` instead — it uses the native prototype setter + `InputEvent` which does trigger React/Vue/Svelte state updates.

#### `browser_overview`
Enumerates interactive elements with `clickAt` coords — the browser analogue of `screenshot(detail="text")`. `scope` lists within every element it matches; a scope that matches nothing answers `ScopeNotFound` rather than listing the whole page. Each element includes `viewportPosition` (`'in-view'|'above'|'below'|'left'|'right'`) — use it to decide whether `scroll(action='to_element')` is needed before clicking.
Also **ARIA-aware**: surfaces `role=switch` / `checkbox` / `radio` / `tab` / `menuitem` / `option` custom controls with a `state` block carrying `checked` / `pressed` / `selected` / `expanded` derived from the matching `aria-*` attributes. Use this when a page (Radix / shadcn / MUI / Headless UI / GitHub) renders toggles as ARIA buttons instead of native `<input>`.

**Form-state verification (preferred over screenshot for button/toggle state):** Call this after form submission to check button, checkbox, and ARIA toggle states — structured JSON, no image tokens. For inputs, `text` is the field's name — from `aria-labelledby`, `aria-label`, its `<label>`, `title`, then `placeholder` — and never what is typed in it; read values with `browser_form`, which withholds the value of a field the page masks (a password).

#### `browser_fill`
Fill a React/Vue/Svelte controlled input via CDP without breaking framework state. Uses native prototype setter + `InputEvent` dispatch (not `execCommand`). Obtain `selector` from `browser_form` / `browser_overview` / `browser_locate` first. `actual` in the response reflects what the element's `value` property reads after fill — verify it matches. For a field the page masks (a password), neither the value passed nor the one read back is echoed (`valueWithheld: "masked"`); the comparison is still made, in the page. Either road also writes a `contenteditable` region; an element that holds no value and no editable text (a `div` widget's box) is refused rather than reported filled. A native `<select>` (either road) takes the option whose value is `value`, else the one option showing that text (`chose` names it); a value no option has, an ambiguous one, a disabled or multiple-choice select, or one a widget stands in for is refused untouched. A read-only `<input>` of a choice widget (Ant Design's Select, Vuetify's `v-select`) is not typed into on either road: the answer points at pressing the widget and its option. Like a person, neither road types into a field (or a `<select>`) that is disabled, a native control not shown, in a part of the page marked `inert`, or outside an open modal dialog: it is refused unwritten, before it is focused or, if its focus handler opened a modal dialog, once focused (`BrowserNoActionableTarget`; for inert and the modal, `context.focusAt` names where focus is, a field by its name). A modal dialog or an inert part inside a closed shadow root is not seen, nor which of several is on top when focus is in none of them: a field there is written as before. A focus handler that opens a modal dialog later (a microtask, a framework update) or only on a second focus is seen by the selector road, which focuses in each of its two evaluates, not by the by-axis road, which focuses once.

#### `browser_form`
Inspect every form field (`input` / `select` / `textarea` / `button`) inside a CSS-selector container and return each field's name, type, id, current value (withheld for a field the page masks, such as a password — `value: null`, `valueWithheld: "masked"`, and `hasValue` says whether it holds one), hint text, disabled / readOnly state, and resolved label (via `for[id]` → ancestor `<label>` → `aria-labelledby` → `aria-label`). Call this *before* `browser_fill` to discover exact selectors and avoid targeting the wrong input (e.g. a global search bar). `type=hidden` fields are excluded unless `includeHidden:true`.

#### `browser_eval(action:'appState')`
One CDP call that scans the well-known places SPAs stash their hydration payloads:
`__NEXT_DATA__` / `__NUXT_DATA__` / `__NUXT__` / `__REMIX_CONTEXT__` / `__APOLLO_STATE__` / GitHub react-app `[data-target$="embeddedData"]` / JSON-LD / `window.__INITIAL_STATE__`. Returns `{found:[{selector, framework, sizeBytes, truncated, payload}], notFound:[…]}`.
Use this *before* `action:'js'` / `action:'dom'` on SPA pages where the HTML is sparse but the state is rich. Override with `selectors:['script#my-data', 'window:__MY_KEY__']`.

#### `browser_navigate`
`Page.navigate` (CDP). Only `http://` / `https://` are accepted (`javascript:` / `file:` rejected). `waitForLoad:true` (default) blocks until `document.readyState === "complete"` and returns `{title, url, readyState, elapsedMs}`. On timeout the call stays `ok:true` with `hints.warnings:["NavigateTimeout"]` so callers can continue. When the page did not answer by then (a script holding it), the warnings add `"PageNotAnswering"`, and the title and URL come from the browser's tab list, with the last readyState the page gave (`loading` if it gave none).

#### `browser_search`
Grep the DOM by text / regex / role / ariaLabel / CSS selector with confidence ranking. `role` and `ariaLabel` match the role and accessible name the browser computes (a checkbox named by its `<label>`, a name from `aria-labelledby`), added to the `role` and `aria-label` attributes they matched before; `browser_click` prefers what the browser computes. `text` and `regex` leave out a script's or style's source, a noscript's content while scripts run, a template's and `<head>`'s (`scope:'head'` with `visibleOnly:false` reaches the title), and hidden text follows `visibleOnly`; read a page's embedded JSON with `browser_eval(action:'appState')`. `scope` limits the search to every element it matches (`"#s1, #s2"` searches both); `offset` / `maxResults` paginate.

**Response annotations shared by the DOM-touching tools**
(`browser_eval` (any action) / `browser_locate` / `browser_overview`)
- On success the response ends with `activeTab:{id,title,url}` + `readyState:"complete"` so callers can detect tab drift.
- Pass `includeContext:false` to drop those two trailing lines (saves ~150 tokens per call when chaining invocations in one tab).
- Even at `includeContext:true`, consecutive calls within 500 ms reuse one internal `getTabContext` round-trip.

**Session management**
`sessions: Map<"port:tabId", CdpSession>` caches live sessions. `connecting: Map` deduplicates concurrent connects to the same tab. On error / close the session flips `_closed=true`, blocking further commands.

---

### 📜 Macro / scroll

#### `run_macro`
Runs up to 50 tools sequentially in a single MCP call. A `sleep` pseudo-command waits up to 10 000 ms. No recursion.

```json
{
  "steps": [
    { "tool": "focus_window",    "params": {"title": "Notepad"} },
    { "tool": "sleep",           "params": {"ms": 300} },
    { "tool": "keyboard(action='type')",   "params": {"text": "Hello!", "use_clipboard": true} },
    { "tool": "screenshot",      "params": {"windowTitle": "Notepad", "detail": "text"} }
  ]
}
```

#### `scroll(action='capture')`
Scrolls a window top-to-bottom and stitches a full-height screenshot — useful for **whole-page content overview** (long pages / documents).

Output is size-guarded to fit the MCP 1 MB envelope: PNG is tried first; if the raw bytes exceed 700 KB, the image falls back to WebP (q70 → q55 → q40) and then iterative ×0.75 downscaling. When compression is applied, the `summary` object includes a `sizeReduced` field (e.g. `"webp_q55"`) and a `tip` suggesting `maxScrolls` reduction or `grayscale=true`.

> **When not to use:** For partial verification or locating a specific element, prefer `scroll` + `screenshot(detail='text')` — you get `actionable[]` with `clickAt` coords and pay only per-viewport token cost. `scroll(action='capture')` returns a stitched image (not clickable elements) that is expensive in tokens regardless of the 1 MB guard.

---

### 📋 Clipboard

#### `clipboard(action='read')`
Return the current Windows clipboard text.
```json
{ "ok": true, "text": "Hello, clipboard!" }
```
Non-text payloads (images, file paths copied as shell objects) return `text: ""` — not an error.

#### `clipboard(action='write')`
Place text on the Windows clipboard. Full Unicode / emoji / CJK support via UTF-16LE base64 encoding.
```
clipboard(action='write')(text="Hello — smart quotes: "test"")
```
Overwrites any existing clipboard content; non-text formats (images, files) are cleared.

---

### 🔔 Notification

#### `notification_show`
Show a Windows system tray balloon notification. Useful to alert the user when a long-running automated task finishes without them needing to watch the screen.
```
notification_show(title="Build complete", body="All 42 tests passed in 18s")
```
Uses `System.Windows.Forms.NotifyIcon` — no external modules or WinRT dependency. Fire-and-forget: returns immediately; the balloon stays visible for ~6 s.
**Caveat:** Focus Assist (Do Not Disturb) suppresses balloon tips. The tool still returns `ok:true` in that case.

---

### 🎯 Scroll to Element

#### `scroll(action='to_element')`
Scroll a named element into the visible viewport without computing scroll amounts manually.

Two paths:

| Path | Required args | Mechanism |
|---|---|---|
| Chrome/Edge (CDP) | `selector` | `el.scrollIntoView({block, behavior:'instant'})` — coords stabilize immediately |
| Native (UIA) | `name` + `windowTitle` | `ScrollItemPattern.ScrollIntoView()` |

```
scroll(action='to_element')({selector: '#submit-btn'})                    # Chrome path
scroll(action='to_element')({name: 'OK', windowTitle: 'Settings'})        # native UIA path
scroll(action='to_element')({selector: '.hero', block: 'start'})          # align to top of viewport
```

`block` controls vertical alignment (`start` / `center` / `end` / `nearest`, default `center`) — Chrome path only.

Returns `scrolled:true` on success; `scrolled:false` if the element doesn't expose `ScrollItemPattern` (fall back to `scroll` + `screenshot`). Pairs well with `browser_overview` / `screenshot(detail='text')` to confirm `viewportPosition:'in-view'` after scrolling.

---

### 🚀 SmartScroll

#### `scroll(action='smart')`

Unified scroll dispatcher that handles the cases where `scroll(action='to_element')` falls short:

| Situation | What `scroll(action='smart')` does |
|---|---|
| Virtualised list (TanStack, React Virtualized) | TanStack API → `data-index` DOM → proportional bisect (≤6 iterations) |
| Nested scroll containers | Walks ancestor chain (CDP or UIA), scrolls outer → inner |
| A fixed or sticky band at the window's edge (a site's top bar, a cookie banner) covering the target's top or bottom edge | Scrolls the target's nearest scroller that has room just far enough to clear it; `occludedBy` names the band, the box, the px it moved and whether the band still covers it. A full-window veil is left alone |
| `overflow:hidden` box in the way | Returns `OverflowHiddenAncestor` only when none of the target is in the view of a hidden box with room to scroll, of `body` as the page's own scroll box, or of a page locked by `html`/`body` `overflow:hidden` (judged where the auto scrollers below would bring it), so one of them would have to scroll (internal #437). The answer names the box (`context.box`, `boxKind` box/body/page, `axis`) and the next step: close an open dialog, use the page's own control, or pass `expandHidden:true`, which scrolls anyway without changing the page's CSS. A hidden box that clips nothing, or shows part of the target, is not refused. On a page locked up and down, `scrollIntoView` aligns `nearest` (with a warning), so a target the window shows does not move it |
| Ancestor that cuts the target off (`overflow:clip`, `clip-path`, `contain:paint`, or a box not scrolled far enough) | Returns `TargetClipped` instead of `in-view` when the target is inside the window but none of it is on screen (the browser's IntersectionObserver decides) |
| Target left outside the window (in an `overflow:clip` box, placed outside by `position:fixed` or a transform, or the page too short to scroll that far) | Returns `TargetOutOfView`; `context.scrolled` says whether anything on the page moved. On each axis a target counts as in view when at least half of it is shown, or half the window for a target larger than it, so a target taller than the window that fills it is in view |
| No CDP/UIA (image-only) | Win32 `GetScrollInfo` + scrollbar-strip pixel sampling + dHash binary-search |

**Scroll verification:** `verifyWithHash:true` (auto-enabled for image path) computes a 64-bit perceptual hash before and after each attempt — if Hamming distance < 5, the page didn't move (virtual scroll boundary or swallowed input). Reported as `scrolled:false`.

**Unified response:** `{ ok, path:"cdp"|"uia"|"image", attempts, pageRatio, scrolled, ancestors[], viewportPosition, occludedBy?, warnings? }`

On the CDP path, `scrolled` compares the scroll offsets of the target's boxes and the window before and after; it is `true` with a warning when that cannot be read.

`pageRatio` (0..1): normalised vertical position of the target element on the full page (0 = top, 1 = bottom). The page is, of the document and the boxes holding the target that scroll on y and show at least half the window's height (an app shell such as `#app{overflow:auto}`; body as its own scroll box, overflow:hidden included), the one with the most room to scroll (internal #437).

**Scroll resolution priority:** `strategy:"auto"` (default) tries CDP → UIA → image in order, falling through on failure or no-op.

```
# CDP: nested scroll + virtualised list
scroll(action='smart')({target: '[data-index]', virtualIndex: 500, virtualTotal: 10000})

# UIA: native app
scroll(action='smart')({target: 'Create Release', windowTitle: 'File Explorer', strategy: 'uia'})

# Image: binary-search with LLM hint
scroll(action='smart')({target: 'readme section', windowTitle: 'MyApp', strategy: 'image', hint: 'below'})

# Sticky-header-compensated CDP scroll
scroll(action='smart')({target: '#footer-nav'})  # detects and compensates automatically
```

`pageRatio` is also emitted per-element by `browser_overview`, from the element's centre, against the same page (`src/tools/_page-frame-js.ts`). `desktop_state` `includeDocument` keeps `scroll` as the document's and adds `pageScroll {box, y, maxY}` when the content at the window's centre scrolls in such a box instead (an overflow:hidden box only once scrolled; internal #439).

---

### 👁️ Auto-Perception — attention signal & guards

Low-cost situational awareness for repeated desktop actions. This is an **always-on
internal layer**, not a tool family: every `desktop_state` and `desktop_act`
response carries an `attention` signal, and action tools auto-guard whenever you
pass a `windowTitle` / `tabId`. The server verifies target identity, focus,
readiness, modal obstruction, and click safety *before* the action, then attaches
a compact `post.perception` envelope *after* it — without forcing another
`screenshot` or `desktop_state` round trip.

The internal unit of tracking is a `PerceptionLens`: a live state tracker for one
task-relevant target. It is not a screenshot cache and not a raw event stream — it
maintains only the structured state needed to decide whether the next action is
still safe.

> **Retired tools:** the explicit `perception_register` / `perception_read` /
> `perception_forget` / `perception_list` tools were privatized in the Phase 1–4
> consolidation — manual lens registration is no longer needed. The registry, hot
> target cache, and sensor loop are unchanged; they are now driven automatically.
> The `perception://lens/{id}/...` MCP resources remain available for inspection:
> the `summary` / `guards` views behind `DESKTOP_TOUCH_PERCEPTION_RESOURCES=1`, and
> the `debug` / `events` views behind the additional
> `DESKTOP_TOUCH_PERCEPTION_DEBUG_RESOURCES=1`.

#### Fluents tracked per target

| Fluent | What it tracks |
|---|---|
| `target.exists` | Is the HWND still visible? |
| `target.title` | Current window title |
| `target.foreground` | Is the window in the foreground? |
| `target.zOrder` | Z-order index (0 = topmost) |
| `target.rect` | Window bounding rect (pixels) |
| `target.identity` | `{ hwnd, pid, processName, processStartTimeMs }` |
| `modal.above` | Is a topmost/dialog-class window above the target? |
| `browser.url` | Current browser tab URL for `browserTab` lenses |
| `browser.title` | Current browser tab title for `browserTab` lenses |
| `browser.readyState` | Current document readiness for `browserTab` lenses |

#### Guards

| Guard | Blocks when |
|---|---|
| `target.identityStable` | `pid` or `processStartTimeMs` differs from registration time (app restarted / different process) |
| `safe.keyboardTarget` | Window is not foreground, OR a modal is above it, OR identity is unstable |
| `safe.clickCoordinates` | Click point is outside the target rect (or rect is stale >500 ms) |
| `stable.rect` | Rect changed in the last 250 ms (window moving / resizing) |
| `browser.ready` | Browser tab is not yet ready for DOM-oriented actions |

#### Perception envelope shape (`post.perception`)

```json
{
  "lens": "perc-1",
  "seq": 12,
  "attention": "ok",
  "guards": { "target.identityStable": true, "safe.keyboardTarget": true },
  "latest": {
    "target": {
      "title": "Untitled - Notepad",
      "foreground": true,
      "rect": { "x": 78, "y": 78, "width": 976, "height": 618 },
      "identity": { "hwnd": "...", "pid": 1234, "processName": "notepad.exe" }
    },
    "modal": { "above": false }
  },
  "changed": []
}
```

`attention` values: `"ok"` / `"changed"` / `"dirty"` / `"settling"` / `"stale"` / `"guard_failed"` / `"identity_changed"` / `"needs_escalation"`

#### Usage example

```
# Auto guard: just pass windowTitle. Guards + envelope are automatic.
keyboard(action='type')({text:"hello", windowTitle:"Notepad"})
→ post.perception: {attention:"ok", guards:{...}, latest:{target:{title, rect, foreground}}}

# When the app restarts (different pid), the identity guard fires closed:
keyboard(action='type')({text:"x", windowTitle:"Notepad"})
→ {ok:false, code:"GuardFailed", suggest:[...]}
```

For advanced pinned-target workflows the `lensId` parameter is still opt-in on:
`keyboard(action='type')`, `keyboard(action='press')`, `mouse_click`, `mouse_drag`,
`click_element`, `browser_click`, `browser_navigate`, `browser_eval`, `desktop_act`.
Omitting `lensId` uses the normal Auto-Perception path.

**Limits:** max 16 active lenses (LRU eviction). Sensor work is staged by cost:
cheap Win32/CDP state is refreshed first; UIA focus, OCR, and screenshots remain
escalation paths rather than baseline perception. `safe.clickCoordinates` validates
window bounds, not pixel-level occlusion.

#### Capabilities surfaced through Auto-Perception

**Auto guard**: Action tools guard automatically when `windowTitle` / `tabId` is passed — no manual registration needed. The `lensId` path remains for advanced pinned-target workflows.

**SuggestedFix**: When a guard blocks with `unsafe_coordinates` / `identity_changed`, the response may carry a one-shot `suggestedFix.fixId` (expires in 15 s). Pass it back to `mouse_click`, `keyboard(action='type')`, `click_element`, or `browser_click` to approve the recovery; the server revalidates the stored target fingerprint (process pid + start-time for windows; a fresh guard for browser tabs) before executing.

**Target-identity timeline**: The server maintains a per-target semantic event timeline (event kinds such as `target_bound`, `action_succeeded`, `action_blocked`, `title_changed`, `rect_changed`, `foreground_changed`, `navigation`, `modal_appeared`, `identity_changed`, `target_closed`). Storage is a per-target ring (32) plus a global cap (256); sensor events are 200 ms leading-edge debounced. It surfaces via the opt-in `include` envelope (`your_last_action` / `events` / the `episodic` memory layer) and the `perception://lens/{id}/events` resource (behind `DESKTOP_TOUCH_PERCEPTION_DEBUG_RESOURCES=1`).

**Browser readiness policies**: `browser_click` passes with a warn-note when `readyState !== "complete"` but the selector is already in-viewport (policy: `selectorInViewport`). `browser_navigate` accepts `interactive` (policy: `navigationGate`). `browser_eval` remains strict.

**mouse_drag endpoint guard**: Both start and end coordinates are guarded. Cross-window / desktop drags are blocked by default; opt in with `allowCrossWindowDrag:true`.

**browser_eval structured mode**: Pass `withPerception:true` to receive `{ok, result, post}` JSON instead of raw text. Circular references, functions, and BigInt in eval results are safely serialized via a WeakSet-based replacer.

---

## Param coercion for LLM-friendly spellings

Boolean / object parameters accept the string spellings some MCP clients emit by accident:

- **boolean**: `"true"` / `"false"` (case-insensitive, whitespace trimmed) or `0` / `1` → real boolean
- **object**: a JSON-stringified object (`"{}"` or `'{"windowTitle":"x"}'`) is parsed before validation

Ambiguous input (`"yes"`, arbitrary strings) is still rejected so a typo cannot silently flip a flag. Numbers are **not** coerced here — use `z.coerce.number()` at the call site when you explicitly want it.

Touch points: `browser_navigate.waitForLoad` / `browser_search.visibleOnly|inViewportOnly|caseSensitive` / `events.drain` / `keyboard_*.forceFocus|trackFocus` / `wait_until.target` (and its nested `target.regex`).

---

## Layer buffer — MPEG P-frame strategy

> **v0.15:** The pixel-comparison kernel (`computeChangeFraction`) and perceptual hash (`dHash`) now run via the Rust SSE2 SIMD engine when available, achieving **13–15× throughput** over the TypeScript implementation.

```
workspace_snapshot()
    │  → capture every window, store in the buffer (I-frame)
    │
action (click, type, …)
    │
screenshot(diffMode=true)
    │  → re-capture every window
    │  → 8×8-block pixel compare (noise threshold = 16)
    │  → change ratio <2%:   unchanged (no image sent)
    │  → change ratio 2–100%: content_changed (only that window sent)
    │  → position change:    moved (coords only, no image)
    │  → new window:         new (full capture)
    └  → window closed:      closed (notification only)
```

**Net effect:** a confirmation after one click drops from ~443 tok (full) to ~160 tok (diff).

---

## Engineering notes

| Item | Detail |
|---|---|
| Window title | `GetWindowTextW` via koffi — nut-js mangles CJK |
| Scroll amount | `amount` is wheel notches on every dispatch path; the SendInput path scales by `WHEEL_DELTA` (120 raw units per notch) and splits large requests into per-event chunks |
| UIA timeout | 8 s default; 500 ms for `getFocusedElement`; 2 s inside `workspace_snapshot` |
| UIA engine | Rust native (napi-rs + windows-rs 0.62) → PowerShell fallback. Native path: dedicated COM thread (MTA), batch BFS with `FindAllBuildCache(TreeScope_Children)` |
| UIA focus latency | **2.2 ms** (Rust) vs ~366 ms (PowerShell) |
| UIA tree latency | **~100 ms** (Rust, Explorer ~60 elements) vs ~346 ms (PowerShell) |
| Image diff engine | Rust SSE2 SIMD: `computeChangeFraction` 0.26 ms, `dHash` 0.09 ms (1080p) |
| PrintWindow flag | `2` (`PW_RENDERFULLCONTENT`) — captures GPU / Chrome / Electron / WinUI3 surfaces. Window-targeted `screenshot(detail='image')` calls fall back to BitBlt automatically when PrintWindow returns no data or an all-black + zero-variance frame; the route and fallback reason are surfaced via `hints.captureSource` / `hints.captureFallbackReason` |
| Default WebP quality | `60` — the lowest quality at which text stays readable |
| Layer-buffer TTL | Auto-cleared after 90 s |
| focus_window filter | Skips helper windows with width < 50 or height < 50 |
| focus_window / Chrome tabs | Chrome/Edge uses one HWND per browser window; only the active tab title is visible to the OS. `WindowNotFound` on a tab title → use `browser_open` to list tabs and switch via CDP instead |
| UIA element search | Rust: batch BFS with `FindAllBuildCache(TreeScope_Children)` + `maxElements` early exit. PowerShell fallback: recursive `FindAll(Children)` — `FindAll(Descendants)` misses items on some WinUI3 apps |
| CDP command timeout | 15 s (`CMD_TIMEOUT_MS`); WebSocket connect timeout 5 s (`CONNECT_TIMEOUT_MS`) |
| CDP fetch timeout | `AbortSignal.timeout(5s)` — handles a hung `/json` endpoint |
| window-cache TTL | 60 s — prevents stale-HWND mis-correction after reuse |
| Homing Tier 3 gate | Fires only when `delta > 200px` or `sizeChanged=true` |
| `post.focusedElement` timeout | 800 ms — cap for apps that don't answer UIA queries |
| UIA diff caps | 5 for `appeared` / `disappeared`, 3 for `valueDeltas` and for `nameDeltas` — overflow count lives in `truncated` |
| `narrate:"rich"` settle | 120 ms wait between the action and the after-snapshot |
| tab-context cache (browser tools) | 500 ms keyed by `(port, tabId)` — chained calls share one `getTabContext` round-trip |
| `--disable-extensions` exclusion | Chrome 147+ with this flag fails to bind the CDP port; removed from the E2E launcher |
| Perception lens limit | Max 16 active lenses; least-recently-used evicted (LRU since v0.13; FIFO in v0.12) |
| Perception sensor timer | Drains event-bus every 250 ms via a separate 250 ms `setInterval` on top of the event-bus's 500 ms Win32 polling tick; no extra `EnumWindows` calls |
| HWND type (koffi) | koffi `intptr` returns JS `number` at runtime; compared as strings (`String(w.hwnd) === hwnd`) to avoid `number === bigint` always-false |
| Perception confidence | `confidenceFor()` uses evidence SOURCE base (win32=0.98, image=0.60, inferred=0.50) — NOT the stored numeric observation value |
| `post.perception` strip | Included in the LLM-visible tool response (current call only); stripped from the history ring buffer only. Stored in `PostState.perception` for the duration of the current tool call |

---

## Install / registration

Registered as `desktop-touch` under `mcpServers` in `~/.claude.json` (stdio). Auto-starts / stops with the Claude CLI.

Build: `git clone` the repo, then `npm install` (the `prepare` hook runs `tsc` automatically).

The Rust native engine (`@harusame64/desktop-touch-engine`) is included in the release zip. It loads as a `.node` addon at startup — no Rust toolchain required for end users. If the addon is missing or fails to load, all UIA and image-diff operations fall back to TypeScript/PowerShell transparently.
