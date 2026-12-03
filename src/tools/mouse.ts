import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mouse, Button } from "../engine/nutjs.js";
import {
  enumWindowsInZOrder,
  restoreAndFocusWindow,
  getWindowIdentity,
  readScrollInfo,
  getForegroundHwnd,
  getWindowRectByHwnd,
  getWindowTitleW,
  getWindowRenderState,
} from "../engine/win32.js";
import {
  updateWindowCache,
  findContainingWindow,
  getCachedWindowByTitle,
  computeWindowDelta,
  getSnapshot,
  WINDOW_CACHE_TTL_EXPORTED_MS,
} from "../engine/window-cache.js";
import { getElementBounds } from "../engine/uia-bridge.js";
import { captureWindowRawAndHash } from "../engine/layer-buffer.js";
import { hammingDistance, type CaptureSource } from "../engine/image.js";
import { nativeWin32 } from "../engine/native-engine.js";
import { coercedBoolean, coercedBooleanWithDefault } from "./_coerce.js";
import { ok } from "./_types.js";
import type { ToolResult } from "./_types.js";
import { failWith, failCode, failArgs } from "./_errors.js";
import { findTextOnWindow, saveTextRead, hasMatchableText, type TextTarget, type TextCandidate, type TextRead } from "./_click-text.js";
import { findOcrWindowsByTitle, ocrLanguageWarning } from "../engine/ocr-bridge.js";
import { parseWindowHandle } from "../engine/aim.js";
import { pixelsAtPoint } from "./_capture-patch.js";
import { loadCaptureSpace, imagePointToScreen, captureWindowNow, type CaptureSpace, type CaptureWindowNow } from "./_capture-space.js";
import { withRichNarration, narrateParam } from "./_narration.js";
import { makeCommitWrapper, withEnvelopeIncludeSchema } from "./_envelope.js";
import { detectFocusLoss } from "./_focus.js";
import {
  snapshotForVerify,
  classifyDelivery,
  classifyDeliveryWithLocalRepaint,
  type VerifyDeliveryHint,
  type MouseVerifySnapshot,
} from "./_mouse-verify.js";
// ADR-019 Stage 4 — captureFrame for the pre-action reference frame.
// `getWindowRectByHwnd` + `findContainingWindow` are already imported above
// (lines 10, 14) so we only add the new ones here.
import { captureFrame, type RawFrame } from "../engine/layer-buffer.js";
import { evaluatePreToolGuards, buildEnvelopeFor } from "../engine/perception/registry.js";
import { runActionGuard, isAutoGuardEnabled } from "./_action-guard.js";
import { detectTabDragRisk } from "../engine/perception/tab-drag-heuristic.js";
import { windowTakingPointAt } from "../engine/perception/action-target.js";
import { resolveWindowTarget, findPlainTopLevelWindowByTitle } from "./_resolve-window.js";
import { offDesktopTarget, offDesktopFailure, type OffDesktopTarget } from "./_off-desktop.js";
import {
  resolveInputDestination,
  dispatchScrollWheel,
  assertTier4Reachable,
  WHEEL_DELTA_PER_NOTCH,
  WHEEL_DELTA_MAX_PER_MSG,
  type DispatchOutcome,
  type VisualMotionObservation,
} from "./_input-pipeline.js";
import type { PointNotUsed } from "../engine/page-wheel-point.js";
import { logDispatchSink } from "./_resolve-log.js";
import { assertCoordinateReachable } from "../engine/reachable-bounds.js";
import { moveCursorTo } from "../engine/cursor.js";

/**
 * Move cursor to (x, y) at the given speed.
 * speed=0 → teleport (instant, no animation).
 * speed>0 → animated at that px/sec.
 * speed omitted → DEFAULT_MOUSE_SPEED.
 *
 * ADR-029 Phase 2a: a thin delegate to the one place that moves the cursor
 * (`engine/cursor.ts`), which owns the reachability guard, the native
 * multi-monitor path and the nut.js fallback. Kept as a local name so the four
 * call sites in this file (mouse_move / mouse_click / mouse_drag start /
 * scroll) read unchanged.
 */
async function moveTo(x: number, y: number, speed?: number): Promise<void> {
  await moveCursorTo(x, y, speed);
}

function toButton(b: string): Button {
  switch (b) {
    case "right": return Button.RIGHT;
    case "middle": return Button.MIDDLE;
    default: return Button.LEFT;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Homing helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Threshold: if delta exceeds this many pixels, treat as "significant movement". */
const LARGE_DELTA_PX = 200;

interface HomingResult {
  x: number;
  y: number;
  notes: string[];
  /**
   * internal #221 — the window this call would bring forward is on another virtual desktop.
   * Nothing was focused; the caller refuses rather than switch the user's desktop.
   */
  offDesktop?: OffDesktopTarget;
}

/**
 * Apply homing correction to a target coordinate.
 *
 * Tier 1: Look up the window containing (x,y) in the cache and compute how far
 *         it has moved since the last screenshot. Apply the (dx,dy) offset.
 * Tier 2: If windowTitle is provided, ensure that window is focused first.
 * Tier 3: If elementName/elementId are provided AND the window resized or moved
 *         significantly, re-query via UIA to get fresh coordinates.
 */
async function applyHoming(
  x: number,
  y: number,
  windowTitle?: string,
  elementName?: string,
  elementId?: string,
  force?: boolean,
  /**
   * internal #221 — the window the caller named by `hwnd`. Focus is asked of that window, not of
   * the first one wearing its title: with a same-titled window on another virtual desktop ahead of
   * it, the title search picked that one, and the call was refused while naming the right window
   * (gate 2 on #763).
   */
  pinnedHwnd?: bigint,
  /**
   * Public #1070 — bring the window forward and stop: a click given in a capture's pixels is carried by the
   * capture's own window rectangle (`_capture-space.ts`), so the title snapshot's offset would be added twice. A
   * display capture already shows windows where they are, so no cached offset applies to it either (codex on #1077).
   */
  opts?: {
    focusOnly?: boolean;
    /**
     * internal #450 — the title the call searched by, when `pinnedHwnd` is only the window that search found (the
     * text path pins it to read and click the same window). Without it a pinned call is a handle-only call, and a
     * refusal for a window on another desktop said `sameTitleOnScreen: false` though one with that title was here.
     */
    searchedTitle?: string;
  },
): Promise<HomingResult> {
  const notes: string[] = [];

  // ── Tier 2: focus the target window if it went behind another ─────────────
  //
  // IMPORTANT: before any cache mutation in Tier 2, capture the screenshot-time
  // window position. If we call updateWindowCache() before computeWindowDelta(),
  // the cache is overwritten with the CURRENT position and the delta is always
  // zero — homing correction is silently disabled.
  //
  // Prefer the snapshot cache (set by screenshot tools, survives external focus/
  // dock calls) over the regular cache (mutated by updateWindowCache in Tier 2
  // and by other tools like focus_window / window_dock).
  let screenshotRegion: { x: number; y: number; width: number; height: number } | null = null;
  if (windowTitle) {
    screenshotRegion = getSnapshot(windowTitle);
    if (!screenshotRegion) {
      const cachedBefore = getCachedWindowByTitle(windowTitle);
      // Honour the main cache's 60s stale guard (same window the snapshot path
      // omits): a cache entry older than CACHE_TTL_MS may point at a recycled
      // HWND / pre-move layout, so falling back to it for the manual delta below
      // — which bypasses computeWindowDelta()'s own staleness check — could apply
      // a bogus offset. Skip stale entries and let the standard path handle it.
      if (cachedBefore && Date.now() - cachedBefore.timestamp <= WINDOW_CACHE_TTL_EXPORTED_MS) {
        screenshotRegion = { ...cachedBefore.region };
      }
    }
  }

  // Public #1070 (gate 2): a window pinned by handle is brought forward even when it has no title.
  if (windowTitle || pinnedHwnd !== undefined) {
    const windows = enumWindowsInZOrder();
    const active = windows.find((w) => w.isActive);
    const isTarget = (w: { hwnd: bigint; title: string }): boolean => pinnedHwnd !== undefined
      ? w.hwnd === pinnedHwnd
      : w.title.toLowerCase().includes((windowTitle ?? "").toLowerCase());
    if (pinnedHwnd !== undefined && !windows.some(isTarget)) {
      // Public #1070 (codex on #1077): a window pinned by handle that the enumeration leaves out — it lists only
      // titled windows. It is focused by handle and checked against the foreground window itself; the list would
      // never find it, and the click would go to whatever is in front.
      if (getForegroundHwnd() !== pinnedHwnd || getWindowRenderState(pinnedHwnd)?.minimized === true) {
        const away = await offDesktopTarget({ hwnd: pinnedHwnd, title: windowTitle ?? "", isCloaked: true }, [], undefined);
        if (away) return { x, y, notes, offDesktop: away };
        restoreAndFocusWindow(pinnedHwnd, { force: !!force });
        await new Promise<void>((r) => setTimeout(r, 100));
        let reached = getForegroundHwnd() === pinnedHwnd;
        if (!reached && !force) {
          restoreAndFocusWindow(pinnedHwnd, { force: true });
          await new Promise<void>((r) => setTimeout(r, 100));
          reached = getForegroundHwnd() === pinnedHwnd;
        }
        updateWindowCache(enumWindowsInZOrder());
        notes.push(reached ? `brought window ${pinnedHwnd} to front` : "ForceFocusRefused");
      }
    } else if (
      !active || !isTarget(active) ||
      // win2 on #1077 (5b, 1 in 6): a window minimized just now can still be the foreground window, and "already
      // active" skipped its restore. A window pinned by handle is restored when it is minimized, even in front.
      (pinnedHwnd !== undefined && active.isMinimized)
    ) {
      const target = windows.find(isTarget);
      // internal #221: bringing a window on another virtual desktop forward switches the user's
      // desktop. Refused before anything is focused or corrected.
      const named = pinnedHwnd === undefined ? windowTitle : opts?.searchedTitle;
      const away = target ? await offDesktopTarget(target, windows, named) : null;
      if (away) return { x, y, notes, offDesktop: away };
      if (target) {
        // Issue #202 P1-1 (Opus Round 1): default → 100ms wait → re-enum →
        // not-foreground → force escalate → re-enum ladder (mirror
        // window.ts:156-168 and keyboard.ts:367-380). Pre-fix the
        // `force=false` branch dropped restoreAndFocusWindow and immediately
        // continued without checking whether the focus actually transferred,
        // so a refused default attempt let the click land on the wrong
        // window with no signal at all. The new ladder catches both cases:
        //   - default succeeds → foreground reached, single push to notes
        //   - default refused → force escalate → re-enum
        //   - both refused → push "ForceFocusRefused" → caller's early
        //     return surfaces ForegroundRestricted ok:false
        //
        // Latency contract (Opus PR #206 Round 2 P3-2): single 100ms wait
        // between default and escalate; mouse_click is one-shot (one
        // SendInput per call) so a single retry is enough for fast
        // race-tolerance. Compare with terminal_send which uses 5×100ms
        // because keystrokes are streamed and a single missed retry
        // would silently drop characters mid-string.
        restoreAndFocusWindow(target.hwnd, { force: !!force });
        await new Promise<void>((r) => setTimeout(r, 100));
        let postWindows = enumWindowsInZOrder();
        let postActive = postWindows.find((w) => w.isActive);
        let reached = !!postActive && isTarget(postActive);

        if (!reached && !force) {
          // Auto-escalate to force=true (AttachThreadInput bypass) — caller
          // expressed intent by passing windowTitle, so we must try the
          // strongest path before giving up. Same escalate semantics as
          // focus_window / keyboard.
          restoreAndFocusWindow(target.hwnd, { force: true });
          await new Promise<void>((r) => setTimeout(r, 100));
          postWindows = enumWindowsInZOrder();
          postActive = postWindows.find((w) => w.isActive);
          reached = !!postActive && isTarget(postActive);
        }

        // Refresh cache after restore + escalation; the window may have
        // moved / unminimized in the process even when foreground transfer
        // ultimately failed, so the cache update is unconditional.
        updateWindowCache(postWindows);

        if (reached) {
          notes.push(`brought "${target.title}" to front`);
        } else {
          notes.push(`ForceFocusRefused`);
        }
      }
    }
  }

  if (opts?.focusOnly) return { x, y, notes };

  // ── Tier 1: window-delta correction ──────────────────────────────────────
  //
  // Compute delta from the SCREENSHOT-TIME position (saved before Tier 2
  // mutated the cache), not from the post-focus position. Without this,
  // updateWindowCache in Tier 2 silently nullifies the delta and homing
  // correction becomes a no-op whenever a focus attempt was made.
  let delta: { dx: number; dy: number; sizeChanged: boolean } | null = null;

  if (screenshotRegion && windowTitle) {
    // Use saved screenshot-time position for delta computation. The live rect
    // is read from the cached HWND, so honour the same 60s stale guard
    // computeWindowDelta() applies: a cache entry older than CACHE_TTL_MS may
    // point at a recycled HWND (the snapshot region can be up to its own 90s
    // TTL old), and reading GetWindowRect on a recycled handle would yield a
    // bogus delta. When stale, skip and let the fallback path decide.
    const cachedAfter = getCachedWindowByTitle(windowTitle);
    if (cachedAfter && Date.now() - cachedAfter.timestamp <= WINDOW_CACHE_TTL_EXPORTED_MS) {
      const live = getWindowRectByHwnd(cachedAfter.hwnd);
      if (live) {
        const dx = live.x - screenshotRegion.x;
        const dy = live.y - screenshotRegion.y;
        const sizeChanged =
          live.width !== screenshotRegion.width || live.height !== screenshotRegion.height;
        delta = { dx, dy, sizeChanged };
        notes.push(`homing delta computed from saved snapshot: (${dx > 0 ? "+" : ""}${dx},${dy > 0 ? "+" : ""}${dy})`);
      }
    }
  }

  if (!delta) {
    // Fallback: standard path — read from cache (only reliable when Tier 2 didn't mutate it)
    const cached = windowTitle
      ? getCachedWindowByTitle(windowTitle)
      : findContainingWindow(x, y);

    if (!cached) {
      // If windowTitle was provided but cache missed, do a fresh enumeration
      // so future calls have the window in cache. We still return unmodified
      // coords (no delta to apply), but at least populate the cache.
      if (windowTitle) {
        const fresh = enumWindowsInZOrder();
        updateWindowCache(fresh);
        notes.push(`no cached position for "${windowTitle}", cache refreshed for next call`);
      }
      return { x, y, notes };
    }

    delta = computeWindowDelta(cached.hwnd);
  }
  if (!delta) {
    // Window no longer exists — leave coords as-is
    return { x, y, notes };
  }

  // ── Tier 3: UIA re-query (window resized or moved dramatically) ──────────
  if (
    (elementName || elementId) &&
    windowTitle &&
    (delta.sizeChanged || Math.abs(delta.dx) > LARGE_DELTA_PX || Math.abs(delta.dy) > LARGE_DELTA_PX)
  ) {
    const answer = await getElementBounds(windowTitle, elementName, elementId);
    const bounds = answer.found;
    if (bounds?.boundingRect) {
      const nx = Math.round(bounds.boundingRect.x + bounds.boundingRect.width / 2);
      const ny = Math.round(bounds.boundingRect.y + bounds.boundingRect.height / 2);
      // internal #137 — what it RESOLVED, not only that it asked. The note used to name the query
      // and stop there, so a re-query that landed on the wrong element and one that landed on the
      // right one read the same, and the coordinates that followed looked equally trustworthy. The
      // read already carries the name and the type; the name is repeated on purpose, because it is
      // the one that differs when the query matched something else.
      notes.push(
        `re-queried "${elementName ?? elementId}" via UIA, window ${delta.sizeChanged ? "resized" : "moved far"}` +
        ` → ${bounds.controlType ?? "?"} "${bounds.name}"` +
        // internal #142 — WHICH client resolved it, and whether it had to. The two clients do not
        // name the same control the same way (#136), so a re-query that fell back answered with a
        // different vocabulary than the caller's name came from, and this note is the only place a
        // caller could ever see that the road changed under a press.
        ` [${answer.via}${answer.nativeFailed !== undefined ? `, after native failed: ${answer.nativeFailed}` : ""}]`,
      );
      return { x: nx, y: ny, notes };
    }
    // And a re-query that did not produce a POINT said nothing at all: the correction below is the
    // plain offset, which is a different claim about where the element is. The two reasons are not
    // the same thing — an element that was found and has no rectangle is not a missing element
    // (gate 2), and only one of them means the name was wrong.
    //
    // internal #142, gate 2 — the MISS branch said "found no element" for all five silences,
    // including a read that never finished and a window that was not there. A re-query that fell
    // back AND missed is the vocabulary trap (#136: the name came from the other client), and it
    // left no trace at all here while the found branch above names its client.
    const via = `${answer.via}${answer.nativeFailed !== undefined ? `, after native failed: ${answer.nativeFailed}` : ""}`;
    notes.push(
      bounds
        ? `re-query for "${elementName ?? elementId}" via UIA found ${bounds.controlType ?? "?"} "${bounds.name ?? ""}" with no rectangle [${via}]; kept the offset correction`
        : `re-query for "${elementName ?? elementId}" via UIA answered nothing (${answer.why}) [${via}]; kept the offset correction`,
    );
  }

  // Simple offset correction
  if (delta.dx !== 0 || delta.dy !== 0) {
    notes.push(`window moved ${delta.dx > 0 ? "+" : ""}${delta.dx},${delta.dy > 0 ? "+" : ""}${delta.dy}`);
  }
  return { x: x + delta.dx, y: y + delta.dy, notes };
}

// ─────────────────────────────────────────────────────────────────────────────
// Schemas
// ─────────────────────────────────────────────────────────────────────────────

const speedParam = z.coerce.number().int().min(0).optional().describe(
  "Cursor movement speed in px/sec. 0 = instant (teleport, no animation). " +
  "Omit to use the configured default (DESKTOP_TOUCH_MOUSE_SPEED env var, default 3000)."
);

const homingParam = coercedBooleanWithDefault(true).describe(
  "Enable homing correction (default true). " +
  "When enabled, the MCP server corrects stale coordinates if the target window moved " +
  "since the last screenshot. Set false to disable all correction (like traction control OFF)."
);

const windowTitleParam = z.string().optional().describe(
  "Hint: partial title of the window being clicked. " +
  "Enables window-delta correction and auto-focus if the window went behind another. " +
  "Use '@active' for the current foreground window. " +
  "Example: \"メモ帳\", \"Google Chrome\""
);

const hwndParam = z.string().optional().describe(
  "Direct window handle ID (takes precedence over windowTitle). " +
  "Obtain from desktop_discover response (windows[].hwnd). " +
  "String type to avoid 64-bit precision issues."
);

const elementNameParam = z.string().optional().describe(
  "Hint: name/label of the UI element (from actionable[].name in screenshot(detail='text')). " +
  "Requires windowTitle. Triggers UIA re-query to get fresh coordinates when the window resized or moved far."
);

const elementIdParam = z.string().optional().describe(
  "Hint: automationId of the UI element (from actionable[].id). " +
  "Requires windowTitle. Used with elementName for more precise UIA re-query."
);

export const mouseMoveSchema = {
  x: z.coerce.number().describe("X coordinate in virtual screen pixels"),
  y: z.coerce.number().describe("Y coordinate in virtual screen pixels"),
  speed: speedParam,
  homing: homingParam,
  windowTitle: windowTitleParam,
  hwnd: hwndParam,
};

const forceFocusParam = coercedBoolean().optional().describe(
  "When true, bypass Windows foreground-stealing protection via AttachThreadInput " +
  "before focusing the target window. Required when a pinned window (e.g. Claude CLI) " +
  "keeps stealing focus. Default: follows env DESKTOP_TOUCH_FORCE_FOCUS (default false). " +
  "Set DESKTOP_TOUCH_FORCE_FOCUS=1 to make true the global default."
);

const trackFocusParam = coercedBooleanWithDefault(true).describe(
  "When true (default), detect if focus was stolen from the target window after the action. " +
  "Reports focusLost:{afterMs,expected,stolenBy,stolenByProcessName} in the response. " +
  "Set false to skip the settle wait and focus check."
);

const settleMsParam = z.coerce.number().int().min(0).max(2000).default(300).describe(
  "Milliseconds to wait after the action before checking foreground window (default 300). " +
  "Only used when trackFocus=true."
);

// Issue #178 — `hints.verifyDelivery` opt-out for callers that have their own
// post-state observation (run_macro chains, workflows that immediately
// screenshot, etc.). Default true: matrix doc §3.1 expects the strengthened
// pre/post snapshot on every commit-axis click. Pass false to skip the two
// extra UIA round-trips (~50-150 ms via the Rust native path on a healthy
// host, up to 2× UIA timeout on a hung target).
const verifyDeliveryParam = coercedBooleanWithDefault(true).describe(
  "When true (default), capture pre/post snapshots of element-under-cursor + " +
  "focusedElement + foregroundWindow + scrollPos to populate hints.verifyDelivery " +
  "with status='delivered' | 'focus_only' | 'unverifiable' (issue #178). " +
  "Set false to skip the extra UIA work when the caller will read post state itself."
);

const CAPTURE_ID_TEXT =
  "A screenshot's captureId (or its screenshot://by-ref/ uri). The coordinates are then pixels of that image, placed " +
  "on screen from the capture's saved origin and scale, in the window it was taken of; if that window has moved or " +
  "resized since, homing carries the point with the window's corner, and the reply's capture field gives the offset " +
  "(windowMoved) and the new size (windowResized). Needs a capture whose reply gives an origin (dotByDot).";
const CLICK_AT_POINT_TEXT =
  " Just before a click, the window's pixels around the point are compared with the capture's: capture.atPoint " +
  "{changed, similarity} (or {unread: reason}) says whether they differ (contents scrolled or replaced since), and the click is made " +
  "either way. It compares the window's own pixels, so a window covering the point is not seen. Not read with " +
  "verifyDelivery:false or for a capture of a whole display.";
const AT_POINT_CHANGED =
  "The window's pixels at the point differ from the capture's (capture.atPoint): what was clicked may not be what the " +
  "capture showed there. Take a new screenshot before the next click.";
/**
 * Public #1070: the decision on internal #440 was to click a resized window anyway and say so. windowResized alone
 * read as a clean hit: on win2's Ruffle run the stage scaled with the window and both clicks after a resize pressed
 * nothing, with ok:true (#1089).
 */
const CAPTURE_WINDOW_RESIZED =
  "The window was resized since the capture: its contents may have scaled or reflowed, and the point was kept at its " +
  "offset from the window's corner, so it may not be on what the capture showed there. Take a new screenshot to be sure.";

/** Public #1070: a Set-of-Marks capture is not compared with the window now (its image carries the marks). */
const AT_POINT_ANNOTATED =
  "The point was not compared with the window now: a Set-of-Marks image carries the drawn marks. If the window's " +
  "contents may have changed since (scrolled, reordered), read it again (screenshot(detail:'som'), or mouse_click({text}) " +
  "for a capture from its refusal) and click by the new numbers.";

/** Public #1068 / #1070: click by the text on a window (src/tools/_click-text.ts). */
export const CLICK_TEXT_TEXT =
  "Click the label with this text, read now on the window (windowTitle or hwnd is required) by OCR: for windows UI " +
  "Automation cannot see into (games, Flash/Ruffle, canvas apps); prefer click_element for native controls. The whole " +
  "label must match, ignoring width, case and spaces, with every kind of dash taken as '-': 'Start' does not match 'Press Start to begin'. When " +
  "no label reads it, the window is read once more with a stronger preprocess for small captions (a few hundred ms more " +
  "on a dialog, more on a large window at high DPI). That read only adds labels where the first saw nothing, and is " +
  "never clicked from: a label it found reading the text is refused and listed first in context.near " +
  "(rereadMatched), to click by its number. Nothing " +
  "near is guessed: when no label matches, nothing is clicked and the reply lists what was read (context.read: each " +
  "label's element number, text, clickAt, region and OCR confidence; context.near: labels equal but for the OCR's " +
  "o/0, l/1/i, a dash read as ー/・, a Japanese access key such as 'ヘルプ(H)', or one or two extra characters at one end, " +
  "such as an icon read as a letter). When several match, nothing is clicked and " +
  "context.matches lists them, and context.read every label read (to tell them apart by what is around them). When the reply has context.captureId (the read was saved with its numbers), click one by " +
  "its number with mouse_click({captureId: context.captureId, element}) — chosen by its place or despite garbled text; " +
  "otherwise call again with its text or nth. Not with x/y, captureId, origin, scale, element or fixId, nor homing:false.";

const captureIdParam = z.string().min(1).optional().describe(CAPTURE_ID_TEXT + CLICK_AT_POINT_TEXT + " Not with origin or scale.");
const dragCaptureIdParam = z.string().min(1).optional().describe(CAPTURE_ID_TEXT + " Both ends are pixels of that image.");

export const mouseClickSchema = {
  x: z.coerce.number().optional().describe(
    "X coordinate. Screen-absolute by default. When 'origin' or 'captureId' is provided, treated as image-local " +
    "(pixel position within the screenshot). Required unless text, element (with captureId) or fixId is given."
  ),
  y: z.coerce.number().optional().describe(
    "Y coordinate. Screen-absolute by default. When 'origin' or 'captureId' is provided, treated as image-local. " +
    "Required unless text, element (with captureId) or fixId is given."
  ),
  text: z.string().min(1).optional().describe(CLICK_TEXT_TEXT),
  element: z.coerce.number().int().positive().optional().describe(
    "With the captureId of a screenshot(detail:'som') reply, or of a mouse_click({text}) refusal: click that reply's " +
    "element by its number (screenshot: drawn on the image; refusal: context.read/matches[].element), at its centre in that capture, following the window if it moved since. The number names that one " +
    "read, so a later read that changes the text does not change what it points at. Not with x/y or text."
  ),
  nth: z.coerce.number().int().positive().optional().describe(
    "With text: which of several labels that read the same, 1-based in reading order (top to bottom, then left to right)."
  ),
  captureId: captureIdParam,
  origin: z
    .object({
      x: z.coerce.number().describe("Screen x of image top-left (copy from screenshot response)"),
      y: z.coerce.number().describe("Screen y of image top-left (copy from screenshot response)"),
    })
    .optional()
    .describe(
      "When set, (x,y) are image-local coords from a screenshot. Server converts to screen coords: " +
      "screen_x = origin.x + x / (scale ?? 1), screen_y = origin.y + y / (scale ?? 1). " +
      "Copy origin values directly from the screenshot response text. " +
      "This eliminates manual coord math and prevents out-of-window clicks."
    ),
  scale: z
    .coerce.number()
    .positive()
    .optional()
    .describe(
      "Scale factor from screenshot response (only when dotByDotMaxDimension caused a resize). " +
      "Omit if the screenshot was 1:1. Only used when 'origin' is also provided."
    ),
  button: z.enum(["left", "right", "middle"]).default("left").describe("Mouse button to click"),
  doubleClick: coercedBooleanWithDefault(false).describe("Whether to double-click"),
  tripleClick: coercedBooleanWithDefault(false).describe("Whether to triple-click (select a line of text). Takes precedence over doubleClick when both are true."),
  narrate: narrateParam,
  speed: speedParam,
  homing: homingParam,
  windowTitle: windowTitleParam,
  elementName: elementNameParam,
  elementId: elementIdParam,
  hwnd: hwndParam,
  forceFocus: forceFocusParam,
  trackFocus: trackFocusParam,
  settleMs: settleMsParam,
  verifyDelivery: verifyDeliveryParam,
  lensId: z.string().optional().describe(
    "Optional perception lens ID for advanced pinned-target workflows. " +
    "When provided, guards are evaluated before clicking (safe.clickCoordinates, target.identityStable) " +
    "and a perception envelope is attached to post.perception in the response. " +
    "For normal use, omit lensId and pass windowTitle directly — Auto Perception handles tracking."
  ),
  fixId: z.string().optional().describe(
    "One-shot fix approval ID. If a previous mouse_click returned a suggestedFix, pass that fixId " +
    "here to approve it. The server revalidates the fix and executes with corrected args. " +
    "fixId expires in 15 seconds and can only be used once."
  ),
};

export const mouseDragSchema = {
  startX: z.coerce.number(),
  startY: z.coerce.number(),
  endX: z.coerce.number(),
  endY: z.coerce.number(),
  captureId: dragCaptureIdParam,
  narrate: narrateParam,
  speed: speedParam,
  homing: homingParam,
  windowTitle: windowTitleParam,
  hwnd: hwndParam,
  lensId: z.string().optional().describe(
    "Optional perception lens ID. Guards and envelope same as mouse_click."
  ),
  allowCrossWindowDrag: coercedBooleanWithDefault(false).describe(
    "When true, allow dragging the endpoint into a different window or the desktop background. " +
    "Default false — cross-window drags (including desktop/wallpaper) are blocked to prevent accidents. " +
    "Pass true to confirm intent for deliberate cross-window or desktop-area drags."
  ),
  allowTabDrag: coercedBooleanWithDefault(false).describe(
    "When true, allow drags that start in the title-bar / tab-strip area of a tabbed app " +
    "(Notepad, Terminal, Edge, Chrome, etc.). Default false — such drags are blocked because " +
    "they detach the tab into a new window rather than moving the window. " +
    "Pass true only when you intentionally want to rearrange or detach a tab. " +
    "Note: active only when auto-guard is enabled (same scope as allowCrossWindowDrag)."
  ),
  verifyDelivery: verifyDeliveryParam,
};

export const getCursorPositionSchema = {};

// ─────────────────────────────────────────────────────────────────────────────
// Handlers
// ─────────────────────────────────────────────────────────────────────────────

export const mouseMoveHandler = async ({
  x, y, speed, homing, windowTitle, hwnd,
}: {
  x: number; y: number; speed?: number; homing: boolean; windowTitle?: string; hwnd?: string;
}): Promise<ToolResult> => {
  try {
    let tx = x, ty = y;
    const homingNotes: string[] = [];
    const resolved = await resolveWindowTarget({ hwnd, windowTitle });
    const effectiveTitle = resolved?.title ?? windowTitle;
    const warnings: string[] = [...(resolved?.warnings ?? [])];
    if (homing) {
      const result = await applyHoming(x, y, effectiveTitle, undefined, undefined, undefined, hwnd !== undefined ? resolved?.hwnd : undefined);
      if (result.offDesktop) return offDesktopFailure("mouse_move", result.offDesktop);
      tx = result.x; ty = result.y;
      homingNotes.push(...result.notes);
    }
    await moveTo(tx, ty, speed);
    const homingStr = !homing ? " [homing: off]" : homingNotes.length ? ` [homing: ${homingNotes.join(", ")}]` : "";
    return ok({
      ok: true, movedTo: { x: tx, y: ty }, homing: homingStr || undefined,
      ...(warnings.length > 0 && { hints: { warnings } }),
    });
  } catch (err) {
    return failWith(err, "mouse_move");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Public #1070 — clicks given in a capture's pixels (`_capture-space.ts`)
// ─────────────────────────────────────────────────────────────────────────────

interface CaptureTarget {
  space: CaptureSpace;
  /** The capture's window, pinned by handle; undefined for a display or full-screen capture. */
  pinned?: bigint;
  /** That window's title now (the one at capture time when it reads empty). */
  title?: string;
  warnings: string[];
}

/**
 * The capture named by `captureId`, checked against the other arguments. A capture of a window makes that window the
 * target: an `hwnd` naming another one is refused, a `windowTitle` that does not match is reported and not used.
 * Throws the capture's own refusals (`CaptureNotFound`, `CaptureHasNoOrigin`, `CaptureWindowGone`) for `failWith`.
 */
function openCaptureTarget(
  tool: "mouse_click" | "mouse_drag",
  captureId: string,
  args: { origin?: unknown; scale?: unknown; hwnd?: string; windowTitle?: string; elementName?: string; elementId?: string },
): CaptureTarget | { failure: ToolResult } {
  if (args.origin !== undefined || args.scale !== undefined) {
    return { failure: failArgs("pass captureId or origin/scale, not both: a capture carries its own origin and scale.", tool) };
  }
  const space = loadCaptureSpace(captureId);
  const warnings: string[] = [];
  if (args.elementName !== undefined || args.elementId !== undefined) {
    warnings.push("elementName / elementId were not used: with captureId the point follows the capture's window, without a UI Automation re-query.");
  }
  if (!space.window) return { space, warnings };
  if (args.hwnd !== undefined && parseWindowHandle(args.hwnd) !== BigInt(space.window.hwnd)) {
    return {
      failure: failArgs(
        `hwnd ${args.hwnd} is not the window this capture was of (hwnd ${space.window.hwnd}); omit hwnd, or pass that window's.`,
        tool,
      ),
    };
  }
  captureWindowNow(space.window); // refuses a window that is gone before anything is focused
  const pinned = BigInt(space.window.hwnd);
  const title = getWindowTitleW(pinned) || space.window.title;
  if (args.windowTitle !== undefined && !title.toLowerCase().includes(args.windowTitle.toLowerCase())) {
    warnings.push(
      `windowTitle ${JSON.stringify(args.windowTitle)} was not used: the capture was of ${JSON.stringify(title)}, and its pixels are in that window.`,
    );
  }
  return { space, pinned, title, warnings };
}

/**
 * A restore is asked for and the window comes back a moment later; the rectangle read before that is the minimized
 * one. Waits up to 500 ms for the window to stop being minimized. One that never does is refused after (captureCorrection).
 */
async function settleRestored(hwnd: bigint): Promise<void> {
  for (let i = 0; i < 10 && getWindowRenderState(hwnd)?.minimized === true; i++) {
    await new Promise<void>((r) => setTimeout(r, 50));
  }
}

function outsideCapture(tool: "mouse_click" | "mouse_drag", space: CaptureSpace, x: number, y: number): ToolResult {
  return failArgs(
    `(${x}, ${y}) is outside the capture, which is ${space.width}x${space.height} pixels; coordinates with captureId are pixels of that image.`,
    tool,
  );
}

/**
 * Where the capture's window is now, as the reply's `capture` field. With homing on, the point is carried by the
 * window's offset; with it off, the offset is reported and not applied.
 */
function captureCorrection(
  target: CaptureTarget,
  homing: boolean,
  ...image: Array<{ x: number; y: number }>
): { dx: number; dy: number; report: Record<string, unknown> } {
  // Read after the window was brought forward; a window still minimized here is refused (its old place is not it).
  const now: CaptureWindowNow | undefined = target.space.window
    ? captureWindowNow(target.space.window, { refuseMinimized: true })
    : undefined;
  const apply = homing && now !== undefined;
  return {
    dx: apply ? now.dx : 0,
    dy: apply ? now.dy : 0,
    report: {
      captureId: target.space.captureId,
      ...(image.length === 1 ? { image: image[0] } : { from: image[0], to: image[1] }),
      ...(now?.windowMoved && { windowMoved: now.windowMoved }),
      ...(now?.windowResized && { windowResized: now.windowResized }),
      ...(now?.unread && { windowRectUnread: true }),
      ...((now?.windowMoved || now?.windowResized) && { corrected: apply }),
    },
  };
}

/** How many labels a refusal lists: a page of text reads hundreds, and the reply goes into the caller's context. */
const TEXT_LIST_CAP = 50;

/**
 * mouse_click({text}) found no one label to click: say what was read, so the caller can choose. Each label carries its
 * number, rect and OCR confidence, and the read is saved as a capture, so the next step is one call —
 * mouse_click({captureId, element}) — chosen by place ("the OK under Printer") or despite garbled text. In the
 * OCR-click benchmark (2026-12-01) the text-only list had the caller give up where the numbered SoM list did not.
 */
function textNotClicked(found: Exclude<TextTarget, { kind: "one" }>, text: string, win: { hwnd: bigint; title: string }, read: TextRead): ToolResult {
  const where = `window "${win.title}" (hwnd ${win.hwnd})`;
  const captureId = saveTextRead(read);
  const brief = (c: TextCandidate) => ({
    ...(captureId !== undefined && c.element !== undefined && { element: c.element }),
    text: c.text, clickAt: c.clickAt, region: c.region,
    ...(c.confidence !== undefined && { confidence: Math.round(c.confidence * 100) / 100 }),
  });
  const next = captureId !== undefined
    ? ` To click one of them by its number, call mouse_click({captureId: "${captureId}", element: N}).`
    : "";
  const langWarning = read.language !== undefined ? ocrLanguageWarning(read.language) : null; // internal #357 / #460
  const withCapture = {
    ...(langWarning !== null && { ocrLanguage: langWarning }),
    ...(captureId !== undefined && { captureId }),
    ...(read.reread && { reread: "aggressive" as const }),
    ...(read.rereadFailed !== undefined && { rereadFailed: read.rereadFailed }),
    ...(read.rereadMatched && { rereadMatched: true }),
    ...(read.rereadUnlisted !== undefined && { rereadUnlisted: `${read.rereadUnlisted} more label(s) the second read found are not listed` }),
  };
  // Every label read, also when several matched: which "OK" is the one under "Printer" is told by the labels around
  // it. With matches alone, the caller asked for a text that is not there to get them (win2 on #1100: 6 of 6 runs).
  const all = (near: TextCandidate[]) => {
    const labels = read.labels.map((el) => ({
      text: el.text, clickAt: el.clickAt, region: el.region, element: el.id,
      ...(Number.isFinite(el.confidence) && { confidence: el.confidence }),
    }));
    // Past the cap, the labels nearest the matches (in reading order), not the first ones: the neighbours are why the
    // read is here (/code-review on #1100).
    let kept = labels;
    if (labels.length > TEXT_LIST_CAP && near.length > 0) {
      const d = (c: TextCandidate) => Math.min(...near.map((m) => Math.hypot(c.clickAt.x - m.clickAt.x, c.clickAt.y - m.clickAt.y)));
      const nearest = new Set([...labels].sort((a, b) => d(a) - d(b)).slice(0, TEXT_LIST_CAP));
      kept = labels.filter((c) => nearest.has(c));
    }
    return {
      read: kept.map(brief),
      ...(labels.length > kept.length && { readCut: `${labels.length - kept.length} more not listed (the ones farthest from the matches)` }),
    };
  };
  const listed = (cs: TextCandidate[]) => ({
    list: cs.slice(0, TEXT_LIST_CAP).map(brief),
    ...(cs.length > TEXT_LIST_CAP && { cut: `${cs.length - TEXT_LIST_CAP} more not listed` }),
  });
  if (found.kind === "none") {
    // Past the cap, the labels a second read added are kept: they are why it was made (/code-review on #1104).
    const only = read.rereadOnly;
    const readList = only && found.read.length > TEXT_LIST_CAP
      ? (() => {
        // At most a fifth of the list: the second read's extra labels are often texture (/code-review on #1104).
        const isAdded = (c: TextCandidate) => c.element !== undefined && only.has(c.element);
        // The added labels near names first (they are why the read was made), then others, at most a fifth of the list.
        const named = new Set(found.near.map((c) => c.element));
        const addedAll = found.read.filter(isAdded);
        const added = [...addedAll.filter((c) => named.has(c.element)), ...addedAll.filter((c) => !named.has(c.element))]
          .slice(0, Math.min(TEXT_LIST_CAP, Math.max(Math.floor(TEXT_LIST_CAP / 5), addedAll.filter((c) => named.has(c.element)).length)));
        const rest = found.read.filter((c) => !isAdded(c)).slice(0, Math.max(0, TEXT_LIST_CAP - added.length));
        const keep = new Set([...rest, ...added]);
        return { list: found.read.filter((c) => keep.has(c)).map(brief), cut: `${found.read.length - keep.size} more not listed` };
      })()
      : listed(found.read);
    const near = listed(found.near);
    return failWith(
      new Error(`TextNotFound: no label on ${where} reads ${JSON.stringify(text)} as a whole (${found.read.length} label(s) read${found.near.length > 0 ? `; ${found.near.length} near, in context.near` : ""}). Nothing was clicked.${read.rereadMatched ? ` A second, stronger read found a label reading it where the first saw nothing: context.near[0]${captureId === undefined ? " (no capture was saved: click its clickAt with x/y)" : ""}.` : ""}${next}`),
      "mouse_click",
      {
        text, hwnd: String(win.hwnd), ...withCapture, read: readList.list, ...(readList.cut && { readCut: readList.cut }),
        ...(near.list.length > 0 && { near: near.list }), ...(near.cut && { nearCut: near.cut }),
      },
    );
  }
  if (found.kind === "nth_out_of_range") {
    return failCode("InvalidArgs",
      `mouse_click: Nothing was clicked: nth ${found.nth} of ${found.matches.length} label(s) reading ${JSON.stringify(text)} on ${where}.${next}`,
      { context: { text, nth: found.nth, ...withCapture, matches: listed(found.matches).list, ...(listed(found.matches).cut && { matchesCut: listed(found.matches).cut }), ...all(found.matches) } });
  }
  const matches = listed(found.matches);
  return failWith(
    new Error(`TextNotUnique: ${found.matches.length} labels on ${where} read ${JSON.stringify(text)}. Nothing was clicked.${next || " Pass nth to pick one."}`),
    "mouse_click",
    { text, hwnd: String(win.hwnd), ...withCapture, matches: matches.list, ...(matches.cut && { matchesCut: matches.cut }), ...all(found.matches) },
  );
}

export const mouseClickHandler = async ({
  x: xIn, y: yIn, text, nth, element, origin, scale, captureId, button, doubleClick, tripleClick, speed, homing, windowTitle: windowTitleIn, elementName, elementId,
  forceFocus: forceFocusArg, trackFocus, settleMs, verifyDelivery: verifyDeliveryArg, lensId, fixId, hwnd: hwndIn,
}: {
  x?: number; y?: number;
  text?: string; nth?: number; element?: number;
  origin?: { x: number; y: number };
  scale?: number;
  captureId?: string;
  button: "left" | "right" | "middle"; doubleClick: boolean; tripleClick: boolean;
  speed?: number; homing: boolean; windowTitle?: string; elementName?: string; elementId?: string;
  forceFocus?: boolean; trackFocus: boolean; settleMs: number; verifyDelivery?: boolean; lensId?: string; fixId?: string;
  hwnd?: string;
}): Promise<ToolResult> => {
  // Issue #178: verifyDelivery defaults to true (matrix doc §3.1).
  // Param is `?: boolean` so undefined falls back to the default — keep call
  // sites that omit it (older internal callers) on the new default.
  const verifyDelivery = verifyDeliveryArg ?? true;
  const force = forceFocusArg ?? (process.env.DESKTOP_TOUCH_FORCE_FOCUS === "1");

  // fixId path: resolve the suggested fix and override args
  let x = xIn ?? Number.NaN, y = yIn ?? Number.NaN, windowTitle = windowTitleIn;
  const hwnd = hwndIn;
  if (text !== undefined) {
    if (xIn !== undefined || yIn !== undefined || captureId !== undefined || origin !== undefined || scale !== undefined || fixId !== undefined) {
      return failArgs("text finds the point itself: pass it without x/y, captureId, origin, scale or fixId.", "mouse_click");
    }
    if (windowTitle === undefined && hwnd === undefined) {
      return failArgs("text is read on a window: pass windowTitle or hwnd with it.", "mouse_click");
    }
    if (element !== undefined) {
      return failArgs("element and text both name a point: pass one.", "mouse_click");
    }
    if (!hasMatchableText(text)) {
      return failArgs(`text ${JSON.stringify(text)} has no letter or digit to match.`, "mouse_click");
    }
    // The label is read from the window's own pixels, which PrintWindow sees even when another window covers them; the
    // click lands on whatever is in front. Homing brings the window forward first (/code-review on #1087).
    if (!homing) {
      return failArgs("text needs homing: the label is read on the window, and the window has to be in front to take the click.", "mouse_click");
    }
  } else if (nth !== undefined) {
    return failArgs("nth picks among labels found by text: pass text with it.", "mouse_click");
  } else if (element !== undefined) {
    if (fixId !== undefined) return failArgs("element names a point in a capture; a fixId names its own point: pass one.", "mouse_click");
    if (captureId === undefined) return failArgs("element names a numbered element of a screenshot(detail:'som') capture or a mouse_click({text}) refusal: pass its captureId.", "mouse_click");
    if (xIn !== undefined || yIn !== undefined) return failArgs("element gives the point itself: pass it without x/y.", "mouse_click");
  } else if (fixId === undefined && (xIn === undefined || yIn === undefined)) {
    return failArgs("x and y are required (or text, to click a label read on the window).", "mouse_click");
  }
  if (fixId) {
    const { resolveFix, consumeFix } = await import("../engine/perception/suggested-fix-store.js");
    const fix = resolveFix(fixId);
    if (!fix) {
      return failWith(new Error(`fixId "${fixId}" not found, expired, or already used`), "mouse_click");
    }
    if (fix.tool !== "mouse_click") {
      return failWith(new Error(`fixId "${fixId}" is for tool "${fix.tool}", not mouse_click`), "mouse_click");
    }

    // targetFingerprint revalidation — prevent applying fix to wrong target (v3 §7)
    if (fix.targetFingerprint.hwnd && fix.targetFingerprint.processStartTimeMs !== undefined) {
      const { buildWindowIdentity } = await import("../engine/perception/sensors-win32.js");
      const currentId = buildWindowIdentity(fix.targetFingerprint.hwnd);
      if (!currentId || currentId.processStartTimeMs !== fix.targetFingerprint.processStartTimeMs) {
        return failWith(
          new Error(`fixId target fingerprint mismatch: window identity changed since fix was created`),
          "mouse_click"
        );
      }
    }

    // Apply fix args (override user-supplied x/y/windowTitle; fix args are already screen coords)
    x = fix.args.x as number;
    y = fix.args.y as number;
    if (typeof fix.args.windowTitle === "string") windowTitle = fix.args.windowTitle;
    // Consume immediately (one-shot) — after revalidation succeeds
    consumeFix(fixId);
    // Disable origin/scale — fix args are already screen coordinates
    origin = undefined;
    captureId = undefined;
  }

  try {
    // Public #1070: a capture's pixels, in the window it was taken of.
    const fromCapture = captureId !== undefined
      ? openCaptureTarget("mouse_click", captureId, { origin, scale, hwnd, windowTitle, elementName, elementId })
      : undefined;
    if (fromCapture && "failure" in fromCapture) return fromCapture.failure;

    // Public #1070: an element of a Set-of-Marks capture, by the number drawn on it.
    if (element !== undefined && fromCapture) {
      const marks = fromCapture.space.marks;
      if (!marks) return failArgs(`element needs a screenshot(detail:'som') capture or a mouse_click({text}) refusal's; ${fromCapture.space.captureId} has no numbered elements.`, "mouse_click");
      const mark = marks.find((m) => m.id === element);
      if (!mark) {
        // A text refusal's numbers can skip one: an element split into labels keeps its drawn badge but no mark.
        const ids = marks.map((m) => m.id).sort((a, b) => a - b);
        const contiguous = ids.every((id, i) => id === i + 1);
        const named = ids.length === 0 ? "none" : contiguous ? `1-${ids.length}` : ids.join(", ");
        return failArgs(`no element ${element} in capture ${fromCapture.space.captureId} (its elements are ${named}).`, "mouse_click");
      }
      x = mark.x; y = mark.y;
    }

    // Resolve hwnd / @active to an effective window title (only when not using a fixId)
    const resolvedWin = !fixId && fromCapture?.pinned === undefined ? await resolveWindowTarget({ hwnd, windowTitle }) : null;
    const effectiveTitle = fromCapture?.title ?? resolvedWin?.title ?? windowTitle;

    // Public #1068 / #1070: the label with this text, read now on that window.
    let byText: { text: string; read: string; nth: number; of: number } | undefined;
    let textPinned: bigint | undefined;
    const textWarnings: string[] = [];
    if (text !== undefined) {
      // A plain title resolves to null here (the caller handles it): find the window the way the OCR does.
      const win = resolvedWin ?? findOcrWindowsByTitle(windowTitle ?? "")[0];
      if (!win) return failWith(`WindowNotFound: no window for ${hwnd !== undefined ? `hwnd ${hwnd}` : JSON.stringify(windowTitle)}`, "mouse_click");
      // Forward (and restored) before it is read: a minimized window reads blank, and a restore can move it.
      // A window found by a title (a top-level window or a dialog the resolver fell back to) is still named by it, so a
      // refusal can say whether one with that title is here. Keyed on the caller's handle, as keyboard.ts does.
      const early = await applyHoming(0, 0, win.title, undefined, undefined, force, win.hwnd, {
        focusOnly: true,
        searchedTitle: hwnd === undefined ? windowTitle : undefined,
      });
      if (early.offDesktop) return offDesktopFailure("mouse_click", early.offDesktop, { lensId });
      // Not brought forward: refused now, before an OCR read of a window that could not take the click.
      if (early.notes.includes("ForceFocusRefused")) {
        return failWith(new Error("ForegroundRestricted"), "mouse_click", {
          windowTitle: win.title,
          hint: "Win11 refused to bring the window forward; its labels were not read and nothing was clicked",
          attemptedForce: !!force, autoEscalated: !force,
        });
      }
      await settleRestored(win.hwnd);
      if (getWindowRenderState(win.hwnd)?.minimized === true) {
        return failWith(`WindowMinimized: "${win.title}" stayed minimized, so its labels could not be read. Nothing was clicked.`, "mouse_click");
      }
      const read = await findTextOnWindow(win.hwnd, win.title, text, nth);
      const found = read.found;
      if (found.kind !== "one") return textNotClicked(found, text, win, read);
      x = found.target.clickAt.x; y = found.target.clickAt.y;
      byText = { text, read: found.target.text, nth: found.nth, of: found.of };
      const langWarning = read.language !== undefined ? ocrLanguageWarning(read.language) : null; // internal #357 / #460
      if (langWarning !== null) textWarnings.push(langWarning);
      textPinned = win.hwnd;
      // Case and width are folded (the OCR varies on them), so "START" can click a label read "Start": said, so a caller
      // who meant another label that reads differently (a pixel-font START read "STRRT") can tell (win2 on #1087).
      if (found.target.text.normalize("NFKC").replace(/\s+/gu, "") !== text.normalize("NFKC").replace(/\s+/gu, "")) {
        textWarnings.push(`text ${JSON.stringify(text)} matched the label read ${JSON.stringify(found.target.text)} (case or dashes differ): check that it is the one you meant.`);
      }
      if (elementName !== undefined || elementId !== undefined) {
        textWarnings.push("elementName / elementId were not used: with text the point is the label read now, without a UI Automation re-query.");
      }
    }

    // Step 1: Image-local → screen conversion.
    // When origin is given, (x,y) are image-local; convert using scale factor.
    let screenX = x, screenY = y;
    const conversionNotes: string[] = [];
    if (fromCapture) {
      const at = imagePointToScreen(fromCapture.space, x, y);
      if (!at) return outsideCapture("mouse_click", fromCapture.space, x, y);
      screenX = at.x; screenY = at.y;
    } else if (origin !== undefined) {
      const s = scale ?? 1;
      if (s <= 0) {
        return failWith(`scale must be positive (got ${s})`, "mouse_click");
      }
      screenX = Math.round(origin.x + x / s);
      screenY = Math.round(origin.y + y / s);
      const scalePart = scale !== undefined ? ` / ${scale}` : "";
      conversionNotes.push(
        `image (${x}, ${y}) + origin (${origin.x}, ${origin.y})${scalePart} → screen (${screenX}, ${screenY})`
      );
    }

    // Step 2: Homing correction.
    let tx = screenX, ty = screenY;
    const notes: string[] = [];
    if (homing) {
      const result = await applyHoming(
        screenX, screenY, effectiveTitle, elementName, elementId, force,
        fromCapture?.pinned ?? textPinned ?? (hwnd !== undefined ? resolvedWin?.hwnd : undefined),
        // A point read now (a capture's, placed now; a label read now) is not moved by the window cache's delta.
        fromCapture || byText ? { focusOnly: true } : undefined,
      );
      if (result.offDesktop) return offDesktopFailure("mouse_click", result.offDesktop, { lensId });
      tx = result.x; ty = result.y;
      notes.push(...result.notes);

      // Issue #202: applyHoming pushes "ForceFocusRefused" into notes ONLY
      // after the post-wait foreground re-enumeration confirms refusal
      // (Codex PR #206 Round 1 P1 — pre-Round-2 path used the synchronous
      // forceFocusOk return value, which could false-positive when
      // SetForegroundWindow completes asynchronously and the window
      // becomes foreground during the 100ms settle). With the new ladder
      // (applyHoming:108-148) the note appears only when both default
      // and AttachThreadInput escalation failed.
      //
      // Pre-#202 path promoted that note to a warning AFTER the click had
      // already executed — so the click landed on whichever window happened
      // to hold focus, and the caller only saw a soft warning. Returning a
      // typed ForegroundRestricted ok:false BEFORE the click fires gives
      // callers the same machine-readable contract as focus_window /
      // keyboard (mirror window.ts:170-185 / keyboard.ts:874-887).
      // Recovery: call focus_window first (auto-escalate ladder lands on
      // ForegroundRestricted on its own when refusal is genuine).
      if (notes.indexOf("ForceFocusRefused") >= 0) {
        // P2-1 (Opus PR #206 Round 1): inject perception envelope on
        // lensId-tagged calls so run_macro chains can branch on
        // post.perception.status the same way the Step 3 guard fail path
        // (line 507-513) does. Pre-fix this early-return dropped the
        // envelope, which left run_macro readers without a signal.
        const earlyEnv = lensId ? buildEnvelopeFor(lensId, { toolName: "mouse_click" }) : null;
        // P2-1 (Opus PR #206 Round 2): hint文言は force=true / force=false
        // で正確に分岐。force=true caller は applyHoming 内 default ladder
        // を skip するため、"default + escalation 両方 refused" は誤り。
        // terminal.ts:729-731 と同型分岐。
        const hint = force
          ? "Win11 refused the AttachThreadInput escalation; click suppressed to avoid landing on the wrong target"
          : "Win11 refused both default SetForegroundWindow and the AttachThreadInput escalation; click suppressed to avoid landing on the wrong target";
        return failWith(
          new Error("ForegroundRestricted"),
          "mouse_click",
          {
            ...(effectiveTitle && { windowTitle: effectiveTitle }),
            hint,
            attemptedForce: !!force,
            // P3-1 (Opus PR #206 Round 2): autoEscalated は applyHoming が
            // default → force escalate ladder を実行したか否か。force=false
            // 経路では実行 (true)、force=true 経路では caller が初手 force
            // 指定済 → ladder skip (false)。focus_window の semantic と整合。
            autoEscalated: !force,
            ...(earlyEnv && { _perceptionForPost: earlyEnv }),
          }
        );
      }
    }

    // Public #1070: the capture's window now, read after it was brought forward (a minimized one is restored first).
    if (homing && fromCapture?.pinned !== undefined) await settleRestored(fromCapture.pinned);
    const captureReport = fromCapture ? captureCorrection(fromCapture, homing, { x, y }) : undefined;
    if (captureReport) { tx += captureReport.dx; ty += captureReport.dy; }
    if (captureReport && element !== undefined) captureReport.report.element = element;

    // Step 3: Guard evaluation on FINAL coordinates (after conversion + homing).
    let perceptionEnv: import("../engine/perception/types.js").PostPerception | undefined;
    if (lensId) {
      const guardResult = await evaluatePreToolGuards(lensId, "mouse_click", { x: tx, y: ty, clickAt: { x: tx, y: ty } });
      if (!guardResult.ok && guardResult.policy === "block") {
        const env = buildEnvelopeFor(lensId, { toolName: "mouse_click", args: { x: tx, y: ty } });
        return failWith(
          new Error(`GuardFailed: ${guardResult.failedGuard?.reason ?? "guard evaluation failed"}`),
          "mouse_click",
          { lensId, guard: guardResult.failedGuard, _perceptionForPost: env }
        );
      }
      perceptionEnv = buildEnvelopeFor(lensId, { toolName: "mouse_click", args: { x: tx, y: ty } }) ?? undefined;
    } else if (isAutoGuardEnabled()) {
      const descriptor: import("./_action-guard.js").ActionTargetDescriptor = {
        kind: "coordinate", x: tx, y: ty, windowTitle: effectiveTitle,
      };
      const ag = await runActionGuard({
        toolName: "mouse_click", actionKind: "mouseClick", descriptor, clickCoordinates: { x: tx, y: ty },
      });
      if (ag.block) {
        return failWith(
          new Error(`AutoGuardBlocked: ${ag.summary.next}`),
          "mouse_click",
          { _perceptionForPost: ag.summary }
        );
      }
      perceptionEnv = ag.summary;
    }

    // Public #1070: is what is under the point now what the capture showed there? Read before the cursor moves, so
    // a hover the move itself causes is not counted. Reported, not refused (the caller knows which change matters).
    const atPoint = captureReport && fromCapture?.pinned !== undefined && verifyDelivery
      ? await pixelsAtPoint(fromCapture.space, { x, y }, { dx: captureReport.dx, dy: captureReport.dy }, fromCapture.pinned)
      : undefined;
    if (captureReport && atPoint) captureReport.report.atPoint = atPoint;

    // Move cursor to (tx, ty) BEFORE the pre-click snapshot so that
    // `pre.elementAtPoint` reflects the actual click target — without this,
    // ElementFromPoint would read whatever sits under the *current* cursor
    // (could be a stale location from the previous tool call).
    await moveTo(tx, ty, speed);

    // Issue #178 — Phase 1: pre-click snapshot for delivery verification.
    // Mirrors `terminal({action:'send'})` BG path (`src/tools/terminal.ts`
    // §369-375 baseline marker): we capture the observable state *before*
    // the side effect so that the post snapshot can produce a meaningful
    // diff. Skipping the snapshot when `verifyDelivery` is off keeps the
    // ~50-150 ms UIA cost off the hot path for callers that opt out.
    let preSnapshot: MouseVerifySnapshot | null = null;
    // ADR-019 Stage 4 — pre-action reference frame for the SSIM cascade.
    // Captured only when verifyDelivery is on AND the Stage 4 mouse gate is
    // not opted out (sub-plan §2.4.1 gate 3 — `DESKTOP_TOUCH_STAGE4_SSIM=0`
    // skips even the capture cost). Containing window comes from the click
    // coordinate when `hwnd` is unresolved, matching the snapshot helper's
    // pattern (`_mouse-verify.ts:115`).
    let stage4PreFrame: RawFrame | null = null;
    let stage4Hwnd: bigint | null = null;
    let stage4WindowRect:
      | { x: number; y: number; width: number; height: number }
      | null = null;
    const stage4Enabled =
      verifyDelivery && process.env.DESKTOP_TOUCH_STAGE4_SSIM !== "0";
    if (stage4Enabled) {
      const containing = findContainingWindow(tx, ty);
      stage4Hwnd = containing?.hwnd ?? null;
      if (stage4Hwnd !== null) {
        stage4WindowRect = getWindowRectByHwnd(stage4Hwnd);
        if (stage4WindowRect !== null) {
          stage4PreFrame = await captureFrame(stage4Hwnd, stage4WindowRect);
        }
      }
    }
    if (verifyDelivery) {
      preSnapshot = await snapshotForVerify(tx, ty);
    }

    // Step 4: Execute click.
    const btn = toButton(button);
    let action: string;
    if (tripleClick) {
      await mouse.click(btn);
      await mouse.click(btn);
      await mouse.click(btn);
      action = "tripleClick";
    } else if (doubleClick) {
      await mouse.doubleClick(btn);
      action = "doubleClick";
    } else {
      await mouse.click(btn);
      action = "click";
    }

    // Detect focus loss after the click
    let focusLost = undefined;
    const warnings: string[] = [...(resolvedWin?.warnings ?? []), ...(fromCapture?.warnings ?? []), ...textWarnings];
    if (atPoint && "changed" in atPoint && atPoint.changed) warnings.push(AT_POINT_CHANGED);
    if (atPoint && "unread" in atPoint && atPoint.unread === "annotated") warnings.push(AT_POINT_ANNOTATED);
    if (captureReport?.report.windowResized) warnings.push(CAPTURE_WINDOW_RESIZED);

    // Issue #202: ForceFocusRefused early-return moved up to the homing block
    // (above) so the click never fires when foreground transfer was refused.
    // No notes splice here anymore — applyHoming's notes pass through to the
    // homing-notes field for diagnostic narration.
    const filteredNotes = notes;

    if (trackFocus) {
      const fl = await detectFocusLoss({
        target: effectiveTitle,
        homingNotes: filteredNotes,
        settleMs,
      });
      if (fl) focusLost = fl;
    }

    // Issue #178 — Phase 4: post-click read-back for delivery verification.
    // detectFocusLoss already waits `settleMs` when trackFocus is on; we add
    // a small extra settle when trackFocus is off so the receiver has time
    // to update its UIA tree before we read it. Same magnitude as the
    // terminal BG path (`terminal.ts` §432 conhost render budget); both
    // bounded by the L5 commit p99 SLO.
    let verifyDeliveryHint: VerifyDeliveryHint | undefined;
    if (verifyDelivery && preSnapshot) {
      if (!trackFocus) {
        await new Promise<void>((r) => setTimeout(r, 150));
      }
      const postSnapshot = await snapshotForVerify(tx, ty);
      // ADR-019 Stage 4 wiring — when Stage 4 prerequisites are met
      // (`stage4Enabled` AND hwnd + windowRect resolved) call the wrapper
      // that runs `classifyDelivery` first and then layers SSIM on top of
      // `focus_only` / `unverifiable` outcomes (sub-plan §2.4.1). When
      // prerequisites are not met we call the plain `classifyDelivery`
      // (matches pre-Stage-4 behaviour exactly — G4-3 regression gate).
      if (stage4Enabled && stage4Hwnd !== null && stage4WindowRect !== null) {
        verifyDeliveryHint = await classifyDeliveryWithLocalRepaint(
          preSnapshot,
          postSnapshot,
          "send_input",
          {
            hwnd: stage4Hwnd,
            hint: {
              point: { x: tx, y: ty },
              windowRect: stage4WindowRect,
            },
            preFrame: stage4PreFrame,
          },
        );
      } else {
        verifyDeliveryHint = classifyDelivery(preSnapshot, postSnapshot, "send_input");
      }
    }

    return ok({
      ok: true, action, button, at: { x: tx, y: ty },
      ...(byText && { clickedText: byText }),
      ...(captureReport && { capture: captureReport.report }),
      ...(conversionNotes.length && { conversion: conversionNotes.join("; ") }),
      ...(filteredNotes.length && { homing: filteredNotes.join(", ") }),
      ...(focusLost && { focusLost }),
      ...((warnings.length > 0 || verifyDeliveryHint) && {
        hints: {
          ...(warnings.length > 0 && { warnings }),
          ...(verifyDeliveryHint && { verifyDelivery: verifyDeliveryHint }),
        },
      }),
      ...(perceptionEnv && { _perceptionForPost: perceptionEnv }),
    });
  } catch (err) {
    return failWith(err, "mouse_click");
  }
};

export const mouseDragHandler = async ({
  startX: startXIn, startY: startYIn, endX: endXIn, endY: endYIn, captureId, speed, homing, windowTitle, hwnd, lensId, allowCrossWindowDrag, allowTabDrag,
  verifyDelivery: verifyDeliveryArg,
}: {
  startX: number; startY: number; endX: number; endY: number;
  captureId?: string;
  speed?: number; homing: boolean; windowTitle?: string; hwnd?: string; lensId?: string;
  allowCrossWindowDrag?: boolean; allowTabDrag?: boolean;
  verifyDelivery?: boolean;
}): Promise<ToolResult> => {
  // Issue #178: matrix doc §3.1 row mouse_drag — same default-on contract
  // as mouse_click. The drag pre-snapshot is captured at the START point
  // (where the down-event lands) and the post-snapshot at the END point
  // (where the up-event releases) — drag-induced scroll / drop side effects
  // typically register at the destination, not the source.
  const verifyDelivery = verifyDeliveryArg ?? true;
  try {
    // Public #1070: both ends are pixels of the capture, in the window it was taken of.
    const fromCapture = captureId !== undefined
      ? openCaptureTarget("mouse_drag", captureId, { hwnd, windowTitle })
      : undefined;
    if (fromCapture && "failure" in fromCapture) return fromCapture.failure;
    let startX = startXIn, startY = startYIn, endX = endXIn, endY = endYIn;
    if (fromCapture) {
      const a = imagePointToScreen(fromCapture.space, startXIn, startYIn);
      if (!a) return outsideCapture("mouse_drag", fromCapture.space, startXIn, startYIn);
      const b = imagePointToScreen(fromCapture.space, endXIn, endYIn);
      if (!b) return outsideCapture("mouse_drag", fromCapture.space, endXIn, endYIn);
      startX = a.x; startY = a.y; endX = b.x; endY = b.y;
    }

    const resolvedWin = fromCapture?.pinned !== undefined ? null : await resolveWindowTarget({ hwnd, windowTitle });
    const effectiveTitle = fromCapture?.title ?? resolvedWin?.title ?? windowTitle;
    const dragWarnings: string[] = [...(resolvedWin?.warnings ?? []), ...(fromCapture?.warnings ?? [])];

    // Step 1: Homing correction on start point.
    let tsx = startX, tsy = startY;
    let tex = endX, tey = endY;
    const notes: string[] = [];
    if (homing) {
      // Homing result gives us (correctedX, correctedY) and the underlying delta.
      // Apply the same (dx, dy) to the end point so the drag vector is preserved.
      const result = await applyHoming(
        startX, startY, effectiveTitle, undefined, undefined, undefined,
        fromCapture?.pinned ?? (hwnd !== undefined ? resolvedWin?.hwnd : undefined),
        fromCapture ? { focusOnly: true } : undefined,
      );
      if (result.offDesktop) return offDesktopFailure("mouse_drag", result.offDesktop, { lensId });
      const dx = result.x - startX;
      const dy = result.y - startY;
      tsx = result.x; tsy = result.y;
      tex = endX + dx; tey = endY + dy;
      notes.push(...result.notes);

      // Issue #202 / Phase 5 E3 (epic #211): mouse_drag was missing the
      // ForegroundRestricted early-return that mouse_click got via PR #206.
      // applyHoming pushes "ForceFocusRefused" into notes when both default
      // SetForegroundWindow and the AttachThreadInput escalation are refused
      // (applyHoming:108-154). Without the early return below the drag
      // executed on whichever window held foreground — the same silent-fail
      // pattern PR #202 fixed for mouse_click. The handler now mirrors
      // mouseClickHandler:502-531 — drag suppressed before nutjs.mouse.drag
      // fires when foreground transfer was refused.
      if (notes.indexOf("ForceFocusRefused") >= 0) {
        const earlyEnv = lensId ? buildEnvelopeFor(lensId, { toolName: "mouse_drag" }) : null;
        return failWith(
          new Error("ForegroundRestricted"),
          "mouse_drag",
          {
            ...(effectiveTitle && { windowTitle: effectiveTitle }),
            hint: "Win11 refused both default SetForegroundWindow and the AttachThreadInput escalation; drag suppressed to avoid landing on the wrong target",
            attemptedForce: false,
            autoEscalated: true,
            ...(earlyEnv && { _perceptionForPost: earlyEnv }),
          }
        );
      }
    }

    // Public #1070: the capture's window now; both ends move with it.
    if (homing && fromCapture?.pinned !== undefined) await settleRestored(fromCapture.pinned);
    const captureReport = fromCapture ? captureCorrection(fromCapture, homing, { x: startXIn, y: startYIn }, { x: endXIn, y: endYIn }) : undefined;
    if (captureReport) { tsx += captureReport.dx; tsy += captureReport.dy; tex += captureReport.dx; tey += captureReport.dy; }

    // ADR-029 Phase 1: both endpoints must be reachable before the drag starts.
    // Checking the endpoint later (at the press/move step) would abort halfway
    // through, leaving the button pressed at the start point.
    assertCoordinateReachable(tsx, tsy);
    assertCoordinateReachable(tex, tey);

    // Step 2: Guard evaluation on FINAL start coordinates (after homing).
    let perceptionEnv: import("../engine/perception/types.js").PostPerception | undefined;
    if (lensId) {
      const guardResult = await evaluatePreToolGuards(lensId, "mouse_drag", { x: tsx, y: tsy });
      if (!guardResult.ok && guardResult.policy === "block") {
        const env = buildEnvelopeFor(lensId, { toolName: "mouse_drag" });
        return failWith(
          new Error(`GuardFailed: ${guardResult.failedGuard?.reason ?? "guard evaluation failed"}`),
          "mouse_drag",
          { lensId, guard: guardResult.failedGuard, _perceptionForPost: env }
        );
      }
      perceptionEnv = buildEnvelopeFor(lensId, { toolName: "mouse_drag" }) ?? undefined;
    } else if (isAutoGuardEnabled()) {
      const descriptor: import("./_action-guard.js").ActionTargetDescriptor = {
        kind: "coordinate", x: tsx, y: tsy, windowTitle: effectiveTitle,
      };
      const ag = await runActionGuard({
        toolName: "mouse_drag", actionKind: "mouseDrag", descriptor, clickCoordinates: { x: tsx, y: tsy },
      });
      if (ag.block) {
        return failWith(
          new Error(`AutoGuardBlocked: ${ag.summary.next}`),
          "mouse_drag",
          { _perceptionForPost: ag.summary }
        );
      }
      perceptionEnv = ag.summary;

      // Phase I: endpoint guard (v3 §5.2)
      //
      // Deliberately WITHOUT `windowTitle`: the endpoint of a drag is allowed
      // to be in a window other than the named one — that is what a
      // cross-window drag IS, and `allowCrossWindowDrag` exists to consent to
      // exactly that. Passing the title here would let the resolver's
      // title-mismatch refusal (which knows nothing about the flag) veto a
      // drag the caller explicitly authorised, and even without the flag it
      // would pre-empt the dedicated cross-window check below — the one whose
      // refusal actually names the flag. The endpoint is still guarded: the
      // window containing it is verified for identity and a readable live
      // rect. It is just not required to be the window the drag START named.
      const descEnd: import("./_action-guard.js").ActionTargetDescriptor = {
        kind: "coordinate", x: tex, y: tey,
      };
      const agEnd = await runActionGuard({
        toolName: "mouse_drag", actionKind: "mouseDrag", descriptor: descEnd, clickCoordinates: { x: tex, y: tey },
      });
      if (agEnd.block) {
        return failWith(
          new Error(`AutoGuardBlocked[endpoint]: ${agEnd.summary.next}`),
          "mouse_drag",
          { _perceptionForPost: agEnd.summary }
        );
      }

      // Phase I-a: tab-strip drag detection (checked before cross-window to give better error)
      if (!allowTabDrag) {
        // Refreshing lookup: a miss here SKIPS the tab-strip check entirely, so
        // an expired entry must not be allowed to silently disarm it.
        const startTaker = windowTakingPointAt(tsx, tsy);
        const startWinForTab = startTaker === "excluded" ? null : startTaker;
        if (startWinForTab) {
          const identity = getWindowIdentity(startWinForTab.hwnd);
          const tabRisk = detectTabDragRisk(
            tsx, tsy, tex, tey,
            startWinForTab.region.y,
            identity.processName
          );
          if (tabRisk.risk) {
            return failWith(
              new Error("TabDragBlocked: drag starts in the tab-strip area of a tabbed application"),
              "mouse_drag"
            );
          }
        }
      }

      // Phase I-b: cross-window / desktop drag check
      // start point is safety-critical; endpoint is also guarded (v3 §5.2)
      if (!allowCrossWindowDrag) {
        // Refreshing lookups: two misses make `startHwnd === endHwnd === null`,
        // which compares equal and lets a cross-window drag through unchecked.
        // The same OS-first question as the start guard (internal #202). An excluded window has a key of
        // its own, so it never compares equal to the window it covers.
        const keyOf = (w: ReturnType<typeof windowTakingPointAt>): string | null =>
          w === "excluded" ? "excluded" : w ? String(w.hwnd) : null;
        const startHwnd = keyOf(windowTakingPointAt(tsx, tsy));
        const endHwnd   = keyOf(windowTakingPointAt(tex, tey));
        if (startHwnd !== endHwnd) {
          return failWith(
            new Error(
              `CrossWindowDragBlocked: start hwnd=${startHwnd ?? "desktop"} → end hwnd=${endHwnd ?? "desktop"}. ` +
              `Pass allowCrossWindowDrag:true to confirm intent (e.g. for desktop range selection).`
            ),
            "mouse_drag"
          );
        }
      }
    }

    // Step 3: Execute drag.
    // Move to start before pre-snapshot so `pre.elementAtPoint` reflects the
    // actual drag origin (not stale cursor position). Same rationale as the
    // mouse_click pre-snapshot (matrix doc §3.1).
    await moveTo(tsx, tsy, speed);

    // Issue #178 / Codex P1: capture BOTH pre and post snapshots at the
    // SAME destination coordinate. Snapshotting pre at start and post at
    // end made `elementAtPoint` always differ (start vs end usually land
    // on different UIA elements even when the drag was silently dropped)
    // and classifyDelivery() would mark every drag as `delivered`.
    // Sharing the same `dragVerifyCoord` for both samples makes the diff
    // isolate drag side-effects (drop highlights, target scroll,
    // selection-rect repaint) from the unrelated source/destination
    // geometry difference — and makes the coord identity textually obvious
    // for future review (no implicit start-vs-end ambiguity).
    //
    // ElementFromPoint takes pixel coords, not the cursor's current
    // position, so the cursor can still sit at (tsx, tsy) when we sample
    // the destination element here.
    const dragVerifyCoord: readonly [number, number] = [tex, tey];
    let preSnapshot: MouseVerifySnapshot | null = null;
    if (verifyDelivery) {
      preSnapshot = await snapshotForVerify(dragVerifyCoord[0], dragVerifyCoord[1]);
    }

    // ADR-029 Phase 2a: press → move → release, with the release in a
    // `finally`. The move can now THROW (the native path reports a cursor it
    // could not place instead of silently clamping), and an exception between
    // press and release would leave the left button held down at OS level,
    // breaking every subsequent input. The old nut.js calls could not throw,
    // which is why they did not need this.
    await mouse.pressButton(Button.LEFT);
    try {
      await moveCursorTo(tex, tey, speed);
    } finally {
      await mouse.releaseButton(Button.LEFT);
    }

    // Issue #178 — Phase 4: post-drag snapshot at the SAME destination
    // coord as pre (see `dragVerifyCoord` declared above for rationale).
    // 150ms settle matches mouse_click for matrix doc §2.3 consistency.
    let verifyDeliveryHint: VerifyDeliveryHint | undefined;
    if (verifyDelivery && preSnapshot) {
      await new Promise<void>((r) => setTimeout(r, 150));
      const postSnapshot = await snapshotForVerify(dragVerifyCoord[0], dragVerifyCoord[1]);
      verifyDeliveryHint = classifyDelivery(preSnapshot, postSnapshot, "send_input");
    }

    return ok({
      ok: true, action: "drag",
      from: { x: tsx, y: tsy }, to: { x: tex, y: tey },
      ...(captureReport && { capture: captureReport.report }),
      ...(notes.length && { homing: notes.join(", ") }),
      ...((dragWarnings.length > 0 || verifyDeliveryHint) && {
        hints: {
          ...(dragWarnings.length > 0 && { warnings: dragWarnings }),
          ...(verifyDeliveryHint && { verifyDelivery: verifyDeliveryHint }),
        },
      }),
      ...(perceptionEnv && { _perceptionForPost: perceptionEnv }),
    });
  } catch (err) {
    return failWith(err, "mouse_drag");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// scroll(action:'raw') — wheel SendInput delivery verification
// (issue #179, matrix doc §3.1: pre/post Win32 GetScrollInfo + page-end
//  disambiguation; image-hash fallback when scrollbar is unavailable.)
// ─────────────────────────────────────────────────────────────────────────────

/** ms to wait after wheel SendInput for the target to render the new scroll position. */
const SCROLL_VERIFY_SETTLE_MS = 150;

/**
 * Hamming distance threshold for "did the viewport change" via dHash.
 * Mirrors HASH_MOVE_THRESHOLD in smart-scroll.ts (kept independent so a tweak
 * there does not silently change raw-scroll verification semantics).
 */
const RAW_SCROLL_HASH_MOVE_THRESHOLD = 5;

/**
 * Floating-point tolerance for "scroll percent unchanged". GetScrollInfo
 * exposes integer steps but pageRatio is a derived float, so we allow a tiny
 * epsilon to avoid reading rounding noise as movement.
 *
 * Codex P1: 0.001 (= 0.1%) was too coarse — long scroll ranges (e.g. lists
 * with thousands of items) take real per-step deltas of pageRatio < 0.001,
 * so legitimately-delivered raw scrolls were being misclassified as
 * `ScrollNotDelivered`. 1e-6 is well below FP rounding noise (typical
 * (curr - min) / (max - min) integer-derived floats have ~7-digit
 * precision) yet small enough to catch single-step scrolls in scroll
 * ranges up to ~1M positions.
 */
const SCROLL_PERCENT_EPSILON = 1e-6;

/** Boundary tolerance for page-end detection (0% / 100%). */
const SCROLL_PERCENT_BOUNDARY_TOL = 0.005;

/**
 * @internal Exported for unit testing of the pure verification math
 * (tests/unit/scroll-raw-verify.test.ts). Not part of the public tool surface.
 */
export interface ScrollSnapshot {
  /** 0..1 from Win32 GetScrollInfo, or null when no Win32 scrollbar / unavailable. */
  vertical: number | null;
  horizontal: number | null;
  /** Image hash captured for the window (fallback when both Win32 axes are null). */
  dHash: bigint | null;
  /**
   * Geometry of the capture that produced `rawPixels`. Carried because a byte
   * comparison is only meaningful between two frames of the same shape, and
   * the capture stack can change shape on its own — `captureWindowRawWithFallback`
   * re-picks PrintWindow → WGC → BitBlt per call and each stage reports its own
   * width / height / channels.
   */
  frame: {
    width: number;
    height: number;
    channels: 3 | 4;
    /**
     * Which capture backend produced the frame. Part of the comparability
     * check, not of the picture: `captureWindowRawWithFallback` re-picks
     * PrintWindow → WGC → BitBlt on every call, so two frames of the same
     * window can share `width`/`height`/`channels` and still be pictures of
     * different things.
     *
     * `undefined` is a provenance of its own — "not recorded" — and compares
     * unequal to any named backend, so an unlabelled frame is never declared
     * comparable with a labelled one. Every capture on this path does record
     * it; the union keeps a future one that does not from silently passing.
     */
    source: CaptureSource | undefined;
  } | null;
  /**
   * Raw pixels from the same capture that produced `dHash`, kept so callers
   * can compare exact bytes rather than the perceptual hash.
   *
   * ADR-018 Phase 6 §2.3 — dHash is deliberately NOT the signal here: a
   * mostly-uniform surface collapses to a constant hash under real movement
   * (ADR-018 §2.6.2 records this for Excel's cell grid). Byte inequality has
   * no such blind spot. `null` when no capture was taken or it failed.
   */
  rawPixels: Buffer | null;
}

/**
 * ADR-018 Phase 6 §2.3 — did the destination window's pixels change across the
 * dispatch?
 *
 * @internal Exported for unit testing of the pure verification math
 * (tests/unit/scroll-pixel-delta.test.ts). Not part of the public tool surface.
 *
 * Exact bytes, not a perceptual hash: dHash collapses to a constant on
 * mostly-uniform surfaces even under real movement (ADR-018 §2.6.2 records
 * this for Excel's cell grid), which is precisely the "did anything happen"
 * question this answers. A missing capture on either side is `false` — absence
 * of evidence is not evidence of motion, and the caller degrades to
 * `unverifiable` rather than claiming delivery.
 *
 * **Frames of different shape are `false`, not `true`.** A first version read a
 * length change as motion, reasoning that only a resize could change it. That
 * is wrong: `captureWindowRawWithFallback` re-picks PrintWindow → WGC → BitBlt
 * on every call, and the stages report different width / height / channels — so
 * a GPU-composited window whose PrintWindow frame is judged blank on the second
 * call alone is enough to change the shape. Calling that motion would report
 * `delivered` for a wheel that never arrived, which is the silent success this
 * whole pipeline exists to remove. Different shapes mean the two captures are
 * not comparable, i.e. no evidence.
 *
 * **Frames of different provenance are `false` for the same reason, and the
 * shape check does not imply it.** The rungs are designed to return matching
 * device-pixel dimensions and all report `channels: 4`, so a PrintWindow →
 * WGC/BitBlt flip between the two calls — one blank-judged PrintWindow frame is
 * enough, on exactly the GPU-composited windows this path exists for — passes
 * every dimension test while changing essentially every byte. Worse, the BitBlt
 * rung is a screen grab that includes whatever overlaps the window, so it is
 * not even a picture of the same surface. `source` mismatch is therefore
 * "not comparable", identical to a shape mismatch.
 */
export function scrollPixelsChanged(
  pre: ScrollSnapshot["rawPixels"],
  post: ScrollSnapshot["rawPixels"],
  preFrame: ScrollSnapshot["frame"],
  postFrame: ScrollSnapshot["frame"],
): boolean {
  if (pre === null || post === null) return false;
  if (preFrame === null || postFrame === null) return false;
  if (
    preFrame.width !== postFrame.width ||
    preFrame.height !== postFrame.height ||
    preFrame.channels !== postFrame.channels ||
    preFrame.source !== postFrame.source
  ) {
    return false;
  }
  if (pre.length !== post.length) return false;
  return !pre.equals(post);
}

async function captureScrollSnapshot(
  hwnd: bigint | null,
  region: { x: number; y: number; width: number; height: number } | null,
): Promise<ScrollSnapshot> {
  if (hwnd === null) {
    return { vertical: null, horizontal: null, dHash: null, rawPixels: null, frame: null };
  }
  const v = readScrollInfo(hwnd, "vertical");
  const h = readScrollInfo(hwnd, "horizontal");
  let dHash: bigint | null = null;
  let rawPixels: Buffer | null = null;
  let frame: ScrollSnapshot["frame"] = null;
  // Only spend time on dHash when at least one Win32 axis is missing — otherwise
  // the percent diff alone is authoritative and dHash adds only image-capture cost.
  if ((v === null || h === null) && region !== null) {
    try {
      const cap = await captureWindowRawAndHash(hwnd, region);
      dHash = cap?.dHash ?? null;
      // Same capture, no extra cost — see `ScrollSnapshot.rawPixels`.
      rawPixels = cap?.rawPixels ?? null;
      frame =
        cap != null
          ? {
              width: cap.width,
              height: cap.height,
              channels: cap.channels,
              source: cap.source,
            }
          : null;
    } catch {
      dHash = null;
      rawPixels = null;
      frame = null;
    }
  }
  return {
    vertical: v?.pageRatio ?? null,
    horizontal: h?.pageRatio ?? null,
    dHash,
    rawPixels,
    frame,
  };
}

/**
 * @internal Exported for unit testing — see `evaluateScrollDelivery` below.
 */
export interface ScrollVerifyOutcome {
  status: "delivered" | "unverifiable" | "not_delivered";
  /** Observed scroll-percent delta when measurable (Win32 path). */
  delta: { x: number | null; y: number | null } | "unverifiable";
  /**
   * Typed reason context. The union mixes two generations:
   *
   * The 4-value "matrix doc §4" enum (current emitters in `evaluateScrollDelivery`
   * boundary-fallback paths and `scrollHandler` post-snapshot block):
   *   - `read_back_unsupported`, `page_end_inferred`, `scrollbar_unavailable`,
   *     `no_target_window`. These are emitted today and pinned by
   *     `tests/unit/scroll-raw-verify.test.ts`. They are **scheduled for removal**
   *     by ADR-018 Phase 1b once the tier dispatcher lands.
   *
   * The 5-value ADR-018 §2.6.2 enum (no current emitters):
   *   - `delivered_via_uia` / `delivered_via_cdp` / `delivered_via_postmessage`:
   *     emitted under `status='delivered'` once Tier 1/2/3 dispatchers ship
   *     (Phase 1b / 3 / 4).
   *   - `wheel_overlay_intercepted`: emitted under `status='unverifiable'` when
   *     a transparent layered overlay is detected and observation fails (Phase 4).
   *   - `target_unreachable`: emitted under `status='not_delivered'` when either
   *     destination resolution failed (path-a) or every applicable tier was
   *     exhausted without observable delta (path-b, e.g. Word _WwG).
   *
   * ADR-018 Phase 6 §2.3 adds one value:
   *   - `pixel_delta_observed`: the only evidence was that raw pixels changed
   *     across the dispatch. It proves a repaint, not a scroll (a window
   *     repaints for hover, caret, spinner or video on its own), so it ranks
   *     below the Win32 percent diff — but it is the only signal available on
   *     WebView / custom-paint hosts, which previously always reported
   *     `unverifiable` or, worse, a hard `ScrollNotDelivered`.
   *
   *     **Two emitters, disjoint shapes, and deliberately different statuses.**
   *     `scrollHandler` below compares the destination window when it exposes
   *     no Win32 scrollbar on either axis, and emits `status='delivered'`.
   *     `postWheelToHwnd` compares the hit-test **leaf** when the destination
   *     does expose one but nothing on the observation chain moved (a
   *     scrollable frame hosting a WebView child — the frame's own scrollbar is
   *     readable, so the branch below never runs), and that routes to
   *     `status='unverifiable'` via `resolveScrollOutcome`.
   *
   *     The difference is what the evidence displaces, not how strong it is.
   *     The first emitter replaces a constant `unverifiable`, so pixels can
   *     only add information. The second replaces a typed failure, and calling
   *     an unrelated repaint `delivered` would turn a real silent drop into a
   *     success claim. The rule across both: **pixel evidence may upgrade "no
   *     information" to `delivered`, and may only upgrade "failure" to
   *     `unverifiable`.**
   *
   * See `docs/adr-018-input-pipeline-3tier.md` §2.6.3 for the full migration
   * table; CLAUDE.md §3.1 multi-table fact sweep across `_errors.ts` /
   * `scroll.ts` description / this union / `scroll-raw-verify.test.ts`.
   */
  reason?:
    // 4-value "matrix doc §4" enum (Phase 1b removes after dispatcher lands)
    | "read_back_unsupported"
    | "page_end_inferred"
    | "scrollbar_unavailable"
    | "no_target_window"
    // 5-value ADR-018 §2.6.2 enum (added Phase 1a as contract lock)
    | "delivered_via_uia"
    | "delivered_via_cdp"
    | "delivered_via_postmessage"
    | "wheel_overlay_intercepted"
    | "target_unreachable"
    // ADR-018 Phase 6 §2.3 — pixel-delta observation fallback
    | "pixel_delta_observed"
    // internal #403 — the CDP road, under `status='unverifiable'`: the page's own handler took the wheel
    // (preventDefault) and nothing on its path moved; or nothing on the path the browser hit can scroll on
    // that axis (a closed shadow root, a page moved by transform, a frame of another site) and the
    // document did not move either.
    | "page_handled_wheel"
    | "hit_path_unobservable";
  /** Axis on which silent drop / unverifiable was detected (for context). */
  axis?: "vertical" | "horizontal";
  /**
   * ADR-019 MVP-1 (Stage 1) — additive TMOL observation telemetry. Forwarded
   * from `DispatchOutcome.observation` (set by Stage 1+ TMOL primitives such
   * as UIA `ScrollPercent` reading). Existing callers that ignore the field
   * are unaffected (CLAUDE.md §3.2 carry-over scope shrink). The canonical
   * shape lives in `src/tools/_input-pipeline.ts::VisualMotionObservation`
   * and is referenced by ADR-019 §2.1 / ADR-018 §2.6 envelope hint.
   */
  observation?: VisualMotionObservation;
}

/**
 * Page-end disambiguation per matrix doc §3.1:
 *   - pre.percent at boundary AND post.percent equal     → page-end success (no fail)
 *   - pre.percent NOT at boundary AND post.percent equal → silent drop (ScrollNotDelivered)
 *
 * Returns:
 *   - status:"delivered" — at least one axis moved, OR the requested axis was at
 *     its directional page-end boundary (pre at 0% scrolling up, etc.)
 *   - status:"not_delivered" — pre off-boundary AND post equal → silent drop
 *   - status:"unverifiable" — no Win32 axis on the requested direction AND no
 *     conclusive image-hash diff (matrix doc §3.1: page-end rule requires a
 *     boundary signal; without it we cannot distinguish page-end from drop)
 *
 * @internal Exported for unit testing — see `ScrollVerifyOutcome` above.
 */
export function evaluateScrollDelivery(
  pre: ScrollSnapshot,
  post: ScrollSnapshot,
  direction: "up" | "down" | "left" | "right",
): ScrollVerifyOutcome {
  const dx = pre.horizontal !== null && post.horizontal !== null
    ? post.horizontal - pre.horizontal
    : null;
  const dy = pre.vertical !== null && post.vertical !== null
    ? post.vertical - pre.vertical
    : null;

  const axisOfInterest: "vertical" | "horizontal" =
    direction === "up" || direction === "down" ? "vertical" : "horizontal";
  const preOnAxis = axisOfInterest === "vertical" ? pre.vertical : pre.horizontal;
  const postOnAxis = axisOfInterest === "vertical" ? post.vertical : post.horizontal;
  const deltaOnAxis = axisOfInterest === "vertical" ? dy : dx;

  // No Win32 scrollbar on the axis of interest — fall back to image hash.
  if (preOnAxis === null || postOnAxis === null) {
    if (pre.dHash !== null && post.dHash !== null) {
      const dist = hammingDistance(pre.dHash, post.dHash);
      if (dist >= RAW_SCROLL_HASH_MOVE_THRESHOLD) {
        return { status: "delivered", delta: { x: dx, y: dy } };
      }
      // Image hash unchanged — could be page-end OR silent drop. Without a
      // boundary signal we cannot disambiguate, so degrade to unverifiable
      // rather than risk a false positive (matrix doc §3.1 page-end rule
      // explicitly requires pre.percent boundary detection).
      return {
        status: "unverifiable",
        delta: { x: dx, y: dy },
        reason: "page_end_inferred",
        axis: axisOfInterest,
      };
    }
    // No observation channel at all (e.g. resolved hwnd but capture failed).
    return {
      status: "unverifiable",
      delta: "unverifiable",
      reason: "scrollbar_unavailable",
      axis: axisOfInterest,
    };
  }

  // Win32 axis available — apply page-end disambiguation.
  const moved = Math.abs(deltaOnAxis ?? 0) > SCROLL_PERCENT_EPSILON;
  if (moved) {
    return { status: "delivered", delta: { x: dx, y: dy } };
  }

  // No movement detected. Check if pre was at the boundary appropriate to the
  // scroll direction. Scrolling up at 0% or scrolling down at 100% (etc.) is a
  // legitimate no-op and must not surface as fail.
  const atUpperBoundary = preOnAxis >= 1 - SCROLL_PERCENT_BOUNDARY_TOL;
  const atLowerBoundary = preOnAxis <= SCROLL_PERCENT_BOUNDARY_TOL;
  const atDirectionalBoundary =
    (direction === "up" && atLowerBoundary) ||
    (direction === "down" && atUpperBoundary) ||
    (direction === "left" && atLowerBoundary) ||
    (direction === "right" && atUpperBoundary);
  if (atDirectionalBoundary) {
    return { status: "delivered", delta: { x: dx, y: dy } };
  }

  // pre off-boundary AND post equal → silent drop confirmed.
  return {
    status: "not_delivered",
    delta: { x: dx, y: dy },
    axis: axisOfInterest,
  };
}

/**
 * ADR-018 §2.6 — turn a dispatcher result plus the caller's own pre/post
 * snapshots into the envelope's `status` / `channel` / `reason`.
 *
 * @internal Exported for unit testing. `scrollHandler` itself cannot be driven
 * from a unit test — its Tier 4 path reaches real cursor and wheel input, and
 * mocking `engine/nutjs.js` does not close every route there — so the seam
 * between the dispatcher and the envelope is pulled out here instead. That seam
 * being untested is what let a whole configuration report the wrong outcome
 * through six review rounds (ADR-018 Phase 6 §14).
 *
 * The three dispatcher shapes and where they go:
 *   - `scrolled: true` → `delivered`. The tier established delivery; the Win32
 *     diff is still computed so `scrollObserved.delta` carries numbers, but it
 *     does not get to overrule the dispatcher.
 *   - `scrolled: false, reason: "pixel_delta_observed"` → `unverifiable` on the
 *     dispatching channel. The hit-test leaf's own pixels changed while nothing
 *     on the observation chain moved: enough to withdraw a false
 *     `ScrollNotDelivered`, not enough to claim a scroll (a leaf repaints for
 *     hover, caret, spinner, video). No post-snapshot reading applies — the
 *     watched window is precisely the one that did not move, so its `0` delta
 *     would contradict the status it is printed beside; `delta` stays
 *     `"unverifiable"`, matching the other emitter of this reason.
 *   - anything else (including `null`) → the legacy `evaluateScrollDelivery`
 *     path on the caller's own snapshots.
 *
 * `scrolled: false, reason: "target_unreachable"` (the ADR-019 Stage 2b gate)
 * never reaches here — `scrollHandler` routes it to a typed failure earlier.
 */
export function resolveScrollOutcome(
  tier1: DispatchOutcome | null,
  pre: ScrollSnapshot,
  post: ScrollSnapshot,
  direction: "up" | "down" | "left" | "right",
  observedHwnd: bigint | null,
): {
  outcome: ScrollVerifyOutcome;
  channel: "uia" | "cdp" | "postmessage" | "wheel_send_input";
} {
  // **Explicit narrowing**, not an `as` cast: `tier1.channel` carries the broad
  // `Channel` union ("uia" | "cdp" | "postmessage" | "send_input"), and casting
  // to the narrow envelope union would silently leak the wrong channel if a
  // future tier is added without updating this branch. (Opus PR #324 Round 1 P2.)
  const dispatchChannel =
    tier1 !== null &&
    (tier1.channel === "uia" || tier1.channel === "cdp" || tier1.channel === "postmessage")
      ? tier1.channel
      : null;

  if (tier1 !== null && tier1.scrolled) {
    return {
      outcome: { status: "delivered", delta: evaluateScrollDelivery(pre, post, direction).delta },
      // Falls back to the Tier 4 literal for a future channel: extend the
      // narrowing above and this stays correct.
      channel: dispatchChannel ?? "wheel_send_input",
    };
  }

  if (tier1 !== null && !tier1.scrolled && (tier1.reason === "page_handled_wheel" || tier1.reason === "hit_path_unobservable")) {
    return {
      outcome: {
        status: "unverifiable",
        delta: "unverifiable",
        reason: tier1.reason,
        axis: direction === "up" || direction === "down" ? "vertical" : "horizontal",
      },
      channel: dispatchChannel ?? "wheel_send_input",
    };
  }

  if (tier1 !== null && tier1.reason === "pixel_delta_observed") {
    return {
      outcome: {
        status: "unverifiable",
        delta: "unverifiable",
        reason: "pixel_delta_observed",
        axis: direction === "up" || direction === "down" ? "vertical" : "horizontal",
      },
      channel: dispatchChannel ?? "wheel_send_input",
    };
  }

  // Tier 4 ran (or nothing resolved): the wheel went through cursor-routed
  // SendInput, which is what `wheel_send_input` names.
  if (observedHwnd === null) {
    return {
      outcome: { status: "unverifiable", delta: "unverifiable", reason: "no_target_window" },
      channel: "wheel_send_input",
    };
  }
  return {
    outcome: evaluateScrollDelivery(pre, post, direction),
    channel: "wheel_send_input",
  };
}

/**
 * @internal Exported for unit testing of the Phase 3 issue-#294 envelope
 * normalisation. Collapses the internal `ScrollVerifyOutcome.delta` into the
 * shape advertised at `hints.scrollObserved.delta` on the public scroll
 * response.
 *
 * Collapse rules:
 *   - `'unverifiable'` string → unchanged
 *   - both axes null         → `'unverifiable'` (issue #294 — silent-drop
 *     ambiguity: the old shape `{x:null, y:null}` read as "observation
 *     exhausted" indistinguishably from the dedicated string, doubling the
 *     LLM-facing signal)
 *   - any other shape        → preserved as-is
 *
 * Single-axis-null (e.g. `{x:null, y:0.15}` from a vertical-only window) is
 * intentionally preserved: that null carries real signal ("this axis has no
 * scrollbar / no observation channel"), not the silent-drop ambiguity #294
 * reports.
 */
export function collapseScrollObserved(
  outcome: Pick<ScrollVerifyOutcome, "delta">,
): { delta: { x: number | null; y: number | null } | "unverifiable" } {
  if (outcome.delta === "unverifiable") {
    return { delta: "unverifiable" };
  }
  if (outcome.delta.x === null && outcome.delta.y === null) {
    return { delta: "unverifiable" };
  }
  return { delta: { x: outcome.delta.x, y: outcome.delta.y } };
}

export const scrollHandler = async ({
  direction, amount, x, y, speed, homing, windowTitle, hwnd,
}: {
  direction: "up" | "down" | "left" | "right"; amount: number;
  x?: number; y?: number; speed?: number; homing: boolean; windowTitle?: string; hwnd?: string;
}): Promise<ToolResult> => {
  try {
    const resolvedWin = await resolveWindowTarget({ hwnd, windowTitle });
    const effectiveTitle = resolvedWin?.title ?? windowTitle;
    const scrollWarnings: string[] = [...(resolvedWin?.warnings ?? [])];

    let tx = x, ty = y;
    const notes: string[] = [];
    if (homing && x !== undefined && y !== undefined) {
      const result = await applyHoming(x, y, effectiveTitle, undefined, undefined, undefined, hwnd !== undefined ? resolvedWin?.hwnd : undefined);
      if (result.offDesktop) return offDesktopFailure("scroll", result.offDesktop);
      tx = result.x; ty = result.y;
      notes.push(...result.notes);
    }
    if (tx !== undefined && ty !== undefined) {
      await moveTo(tx, ty, speed);
    }

    // ADR-018 Phase 1b — destination-explicit dispatch. The dispatcher
    // destination (`dest`) is resolved through resolveWindowTarget ONLY
    // (single SSOT per ADR §2.3 D3); cursor-pixel routing is confined to
    // Tier 4 (legacy nutjs path below) so the ADR-018 §1.2 root-cause
    // (cursor coordinates as the destination) cannot re-enter the dispatcher.
    // ADR-035 Phase 1: `scrollWarnings` doubles as the advisory collector for
    // the Case 3 multi-match warning — same array the response already surfaces.
    const dest = await resolveInputDestination({ hwnd, windowTitle }, scrollWarnings);

    // Observation HWND for snapshot verification. ADR §2.2 invariant:
    // observation must use the SAME destination the dispatcher acted on. When
    // `dest.kind === 'hwnd'` (Tier 1 candidate) seed it from `dest.hwnd`
    // directly so a successful UIA scroll on window A can never report a delta
    // measured on window B. The enum / cursor / foreground ladder below only
    // fills in for an `'unresolved'` destination (Tier 4 nutjs path), where
    // observation is read-only and may legitimately use any HWND at the
    // scroll point. The cursor/foreground fallback never routes dispatch.
    let observedHwnd: bigint | null =
      dest.kind === "hwnd" ? dest.hwnd : (resolvedWin?.hwnd ?? null);
    if (observedHwnd === null && windowTitle && windowTitle !== "@active") {
      // ADR-018 Phase 5: delegated to the shared `findPlainTopLevelWindowByTitle`
      // helper. Observation ladder uses `excludeDialogsAndOwned: false` because
      // observation tolerates dialog matches (it is read-only and never routes
      // dispatch). Phase 1b/4 §2.2 carry-over closed.
      const win = findPlainTopLevelWindowByTitle(windowTitle, {
        excludeMinimized: true,
        excludeDialogsAndOwned: false,
        // ADR-035 Phase 1: NOT a destination resolution — this ladder only
        // picks a window to OBSERVE, and it runs on the same tool call as the
        // Case 3 destination lookup with the opposite dialog/owner flag. Left
        // logging, one `callId` would carry two resolutions with different
        // match counts and an analyst joining resolve to dispatch could
        // attribute the read-side one to the write (Opus Round 2 P2).
        logAs: "off",
      });
      if (win) observedHwnd = win.hwnd;
    }
    if (observedHwnd === null && tx !== undefined && ty !== undefined) {
      const containing = findContainingWindow(tx, ty);
      if (containing) observedHwnd = containing.hwnd;
    }
    if (observedHwnd === null) {
      observedHwnd = getForegroundHwnd();
    }
    const observedRect = observedHwnd !== null ? getWindowRectByHwnd(observedHwnd) : null;

    // Phase 1: pre-scroll snapshot (matrix doc §3.1 + terminal regimen §2.1 phase 1).
    const pre = await captureScrollSnapshot(observedHwnd, observedRect);

    // Phase 2: side-effect injection. Try Tier 1 (UIA) first; if dispatcher returns
    // null, fall through to the legacy nutjs SendInput path (Phase 1b lenient guard).
    // internal #403 — on the CDP road the wheel goes where the caller pointed: Chromium scrolls the scroller
    // under the wheel's point (dev/403-cdp-wheel-spike M1), and before this the point was dropped and the
    // wheel always went to the page's centre. The dispatcher maps it onto the page and says when it could not.
    // internal #404 — the window road takes it too: a wheel posted to a Chromium window is hit-tested inside the
    // page at its point (dev/404-window-road-point W3), and it used to go to the page's centre or a grid point.
    const pointFrame = dest.kind === "cdp" ? dest.frame : dest.kind === "hwnd" ? dest.hwnd : undefined;
    const at = pointFrame !== undefined && tx !== undefined && ty !== undefined ? { screenX: tx, screenY: ty, frame: pointFrame } : undefined;
    let windowRoadPointNotUsed: PointNotUsed | undefined;
    const tier1 = await dispatchScrollWheel(dest, {
      direction,
      notch: amount,
      ...(at !== undefined && { at }),
      ...(at !== undefined && dest.kind === "hwnd" && { onPointNotUsed: (why: PointNotUsed | undefined) => { windowRoadPointNotUsed = why; } }),
    });

    // internal #403 / #404 — said only when the wheel was sent, elsewhere on the page than the caller's point.
    const pointNotUsed = tier1?.pointNotUsed ?? (tier1?.pageNotVisible === undefined ? windowRoadPointNotUsed : undefined);
    if (pointNotUsed !== undefined && tx !== undefined && ty !== undefined) {
      // Tier 1 UIA answered: no wheel was sent, the document's own scroll position was moved (gate 2 on #982).
      const elsewhere = dest.kind === "cdp"
        ? "at the middle of the page"
        : tier1?.channel === "uia"
        ? "nowhere: the page's document was scrolled as a whole instead (UIA)"
        : "where the page shows (its middle when that is visible)";
      scrollWarnings.push(
        pointNotUsed === "off"
          ? `The point (${tx}, ${ty}) is not on the page in that window (it is over the tab strip, the address bar, a DevTools pane, a side panel, or outside the window), so the wheel was sent ${elsewhere}. To scroll one part of the page, pass x/y inside that part.`
          : pointNotUsed === "covered"
          ? `The point (${tx}, ${ty}) is covered by another window, so the wheel was sent ${elsewhere}. To scroll that part, bring the window forward first (focus_window), or pass x/y on a part of the page that shows.`
          : dest.kind !== "cdp"
          ? `The point (${tx}, ${ty}) could not be checked (Windows did not say what is at that point), so the wheel was sent ${elsewhere}. To scroll a particular element, scroll({ action: "to_element" }) or scroll({ action: "smart" }) reach it through the page.`
          : `The point (${tx}, ${ty}) could not be placed on the page (the page area could not be read, or the page is pinch-zoomed or shown in device emulation), so the wheel was sent ${elsewhere}. To scroll a particular element, scroll({ action: "to_element" }) or scroll({ action: "smart" }) reach it through the page.`,
      );
    }

    // ADR-040 PR ② (internal #396) — a Chromium window whose page is visible nowhere: posting would have
    // scrolled the window in front, so nothing was posted. Say so, and give the road on (invariant 8).
    if (tier1?.pageNotVisible !== undefined) {
      return pageNotVisibleScrollFailure(tier1.pageNotVisible, direction, amount, scrollWarnings);
    }

    if (tier1 === null) {
      // ADR-018 Phase 3 — when destination resolved to a CDP tab but Tier 2
      // dispatch / observation failed, emit `target_unreachable` per §2.6.2
      // path-(b) instead of falling through to Tier 4 SendInput.
      // `assertTier4Reachable(dest)` would throw for `kind:'cdp'` anyway —
      // we surface the typed envelope explicitly so callers see the proper
      // status / channel / reason rather than catching a thrown guard.
      if (dest.kind === "cdp") {
        // Flat context (`failWith` auto-wraps non-hoisted keys into
        // `context` — see `ROOT_HOISTED_KEYS` + the splitter at
        // `src/tools/_errors.ts:685-693`). LLM-facing shape is
        // `r.context.direction`.
        return failWith(
          new Error("ScrollNotDelivered"),
          "scroll",
          {
            hint: "Nothing was sent: the page could not be read through CDP, or the CDP wheel could not be dispatched (internal #403). Tier 4 SendInput is suppressed for resolved CDP destinations.",
            direction,
            ...(scrollWarnings.length > 0 && { hints: { warnings: scrollWarnings } }),
            verifyDelivery: {
              status: "not_delivered" as const,
              channel: "cdp" as const,
              reason: "target_unreachable" as const,
            },
          },
        );
      }
      // ADR-018 Phase 4 — when destination resolved to an HWND but every
      // applicable tier (Tier 1 UIA + Tier 3 PostMessage) was exhausted
      // without observable delta (Word `_WwG` MFC custom-paint case, etc.),
      // emit `target_unreachable` per §2.6.2 path-(b). The `assertTier4Reachable`
      // strict guard below would throw for `kind:'hwnd' | 'uia'` anyway — this
      // branch surfaces the typed envelope explicitly with `channel:'postmessage'`
      // (the last attempted tier) so callers see the proper transport identifier.
      if (dest.kind === "hwnd" || dest.kind === "uia") {
        // Codex PR #324 Round 2 P1 + Round 3 P1 — both the page-end fast
        // path and the null-null `unverifiable` path can only honestly
        // claim that PostMessage was attempted when the native API itself
        // exists. In a mixed-version `.node` build where
        // `win32PostMessage` is missing, `postWheelToHwnd` returns null at
        // `_input-pipeline.ts:1028` immediately — NO dispatch happened.
        // Without this gate, BOTH paths would silently mask a guaranteed
        // delivery failure (page-end would claim `delivered`, null-null
        // would claim `unverifiable`). Fall through to
        // `ScrollNotDelivered` for both paths when the API is missing.
        const postMessageAvailable =
          typeof nativeWin32?.win32PostMessage === "function";

        // Page-end disambiguation: when the pre-snapshot shows the scrollbar
        // is already AT the directional boundary (top/bottom/left/right),
        // a no-observable-delta result is a legitimate no-op, NOT a silent
        // drop. Mirror the boundary logic in `evaluateScrollDelivery`
        // (post-Tier-4 path, line 1116-1124) so HWND targets get the same
        // page-end treatment regardless of which tier was last attempted.
        // The verifyDelivery shape mirrors canonical exactly: `delivered` +
        // channel, no `reason`/`axis` (Opus PR #324 P1-A: canonical does NOT
        // attach `reason:"page_end_inferred"` here — that reason is bound to
        // `unverifiable` status only at line 1091-1096).
        // E2E pin: `tests/e2e/scroll-raw-verify.test.ts` "page-end" test.
        const preOnAxis =
          direction === "up" || direction === "down" ? pre.vertical : pre.horizontal;
        if (preOnAxis !== null && postMessageAvailable) {
          const atUpperBoundary = preOnAxis >= 1 - SCROLL_PERCENT_BOUNDARY_TOL;
          const atLowerBoundary = preOnAxis <= SCROLL_PERCENT_BOUNDARY_TOL;
          const atDirectionalBoundary =
            (direction === "up" && atLowerBoundary) ||
            (direction === "down" && atUpperBoundary) ||
            (direction === "left" && atLowerBoundary) ||
            (direction === "right" && atUpperBoundary);
          if (atDirectionalBoundary) {
            // `scrollObserved.delta: "unverifiable"` (vs canonical
            // `{x:0, y:0}` at L1124) is intentional. Canonical takes a
            // post-snapshot in evaluateScrollDelivery so it has measured
            // numbers; this Tier 1+3 exhausted path skips the post-snapshot
            // entirely (we already know the dispatcher returned without
            // observable delta), so "unverifiable" is the honest signal.
            // Both shapes satisfy the public `{x,y}|"unverifiable"` union
            // (Opus PR #324 Round 2 P3-NEW-1).
            return {
              content: [{
                type: "text" as const,
                text: JSON.stringify({
                  ok: true,
                  scrolled: direction,
                  steps: amount,
                  hints: {
                    scrollObserved: { delta: "unverifiable" as const },
                    verifyDelivery: {
                      status: "delivered" as const,
                      channel: "postmessage" as const,
                    },
                    // ADR-035 §6.3: this early-success branch builds its own
                    // hints and returns before the common builder below, so the
                    // ambiguity advisory has to be merged here too — a
                    // duplicate-title scroll that lands on a page boundary is
                    // exactly a case where the caller wants to know the title
                    // matched more than one window (Codex Round 2).
                    ...(scrollWarnings.length > 0 && { warnings: scrollWarnings }),
                  },
                }),
              }],
            };
          }
        }
        // No observation channel exposed at all (no Win32 scrollbar on either
        // axis): we cannot distinguish "scroll-at-boundary no-op" from
        // "silent drop". Matrix doc §3.1 + `evaluateScrollDelivery`
        // line 1099-1104 explicitly require a boundary signal — without it
        // we degrade to `unverifiable` with `scrollbar_unavailable`
        // (canonical mirror; Opus PR #324 P1-B: `read_back_unsupported` is
        // bound to the Win32 GetScrollInfo unsupported context per
        // ADR-018 §2.6.3, not "no observation channel"). Win11 Notepad /
        // WinUI hosts land here. E2E pin: `tests/e2e/scroll-raw-verify.test.ts`
        // "page-end" test (Notepad at top of buffer, no Win32 scrollbar
        // exposed).
        if (
          pre.vertical === null &&
          pre.horizontal === null &&
          postMessageAvailable
        ) {
          // ADR-018 Phase 6 §2.3 — last-resort observation. Without a Win32
          // scrollbar this branch used to return a constant `unverifiable`,
          // so a 0-px scroll and a correct one were indistinguishable in the
          // response; that is how the WebView2 mis-routing in §1.2 stayed
          // invisible through a whole dogfood session. Re-capture the SAME
          // region and compare exact bytes.
          //
          // What this can and cannot say: byte inequality proves the window
          // repainted, not that the view scrolled — self-animating content
          // (video, spinner, clock) repaints on its own, so `delivered` from
          // this channel is weaker than the Win32 percent diff. Byte equality
          // stays `unverifiable` rather than becoming `not_delivered`, because
          // a genuine page-end no-op is byte-identical too and this channel
          // cannot separate the two. It never turns a real failure into a
          // success claim: the `not_delivered` path below is unchanged.
          //
          // `captureFrame`, not `captureScrollSnapshot`: the snapshot path goes
          // through `captureWindowRawAndHash`, which overwrites the layer
          // cache's baseline frame. Advancing that baseline to the POST-scroll
          // frame would make a `screenshot(diffMode)` taken straight after this
          // call report no change — an observation read must not consume the
          // very difference another tool is about to look for.
          //
          // The post-capture is skipped entirely when the pre-capture failed:
          // with nothing to compare against, the comparison is `false` by
          // definition and a full-window capture would be pure cost.
          const postFrame =
            pre.rawPixels === null || observedHwnd === null || observedRect === null
              ? null
              : await captureFrame(observedHwnd, observedRect);
          const pixelsDiffer = scrollPixelsChanged(
            pre.rawPixels,
            postFrame?.rawPixels ?? null,
            pre.frame,
            postFrame !== null
              ? {
                  width: postFrame.width,
                  height: postFrame.height,
                  channels: postFrame.channels,
                  source: postFrame.source,
                }
              : null,
          );
          const observedAxis =
            direction === "up" || direction === "down" ? "vertical" : "horizontal";
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                ok: true,
                scrolled: direction,
                steps: amount,
                hints: {
                  scrollObserved: { delta: "unverifiable" as const },
                  verifyDelivery: {
                    status: pixelsDiffer ? ("delivered" as const) : ("unverifiable" as const),
                    channel: "postmessage" as const,
                    reason: pixelsDiffer
                      ? ("pixel_delta_observed" as const)
                      : ("scrollbar_unavailable" as const),
                    axis: observedAxis,
                  },
                  ...(scrollWarnings.length > 0 && { warnings: scrollWarnings }),
                },
              }),
            }],
          };
        }
        // Flat context (`failWith` auto-wraps non-hoisted keys into
        // `context` — see `ROOT_HOISTED_KEYS` + the splitter at
        // `src/tools/_errors.ts:685-693`). LLM-facing shape is
        // `r.context.direction`, not `r.context.context.direction`.
        // E2E pin: `tests/e2e/scroll-raw-verify.test.ts` test #1.
        return failWith(
          new Error("ScrollNotDelivered"),
          "scroll",
          {
            hint: "Tier 1 UIA + Tier 3 PostMessage both exhausted on the resolved destination (no ScrollPattern AND no observable scrollbar diff after WM_MOUSEWHEEL) — Tier 4 SendInput suppressed per ADR-018 §2.6.2 path-(b)",
            direction,
            ...(scrollWarnings.length > 0 && { hints: { warnings: scrollWarnings } }),
            verifyDelivery: {
              status: "not_delivered" as const,
              channel: "postmessage" as const,
              reason: "target_unreachable" as const,
            },
          },
        );
      }
      assertTier4Reachable(dest);
      // ADR-035 Phase 1 — Tier 4 has no destination handle by construction
      // (the guard above admits only `kind:'unresolved'`), so the foreground
      // window recorded here IS where the wheel lands. That is the whole H2
      // question for scroll.
      logDispatchSink({ sink: "sendinput", tool: "scroll", targetHwnd: null, tier: "4" });
      // ADR-018 Phase 6 §2.1 — `amount` is notches on every tier. nut-js's
      // `scrollDown(n)` forwards `n` to libnut's `scrollMouse`, which writes it
      // straight into `INPUT.mi.mouseData` — i.e. RAW `WHEEL_DELTA` units, not
      // notches. Tier 1/3 already scale by `WHEEL_DELTA` (`win32WheelEncoding`
      // in `_input-pipeline.ts`), so the previous `* 3` made one `amount` unit
      // mean 1/40 of a notch here and a whole notch there — a 40x
      // divergence the caller could not see, with `amount:3` (the schema
      // default) moving 7.5 px. Measured on a WebView2 host 2026-08-28:
      // `amount:40` under the old constant scrolled exactly 100 px = 1 notch.
      //
      // The 40x scale-up brings large `amount` values into the range where a
      // single wheel event crosses the signed-16-bit boundary a receiver reads
      // through `GET_WHEEL_DELTA_WPARAM`: at 274 notches the delta is 32880,
      // past 32767. Tier 3 already splits its PostMessage chunks for exactly
      // this reason, and its comment records a real direction reversal at that
      // threshold. Before the unit fix, reaching it needed `amount >= 10923`
      // (unreachable in practice); after it, 274 — and "scroll to the bottom"
      // is a natural reason to pass a three-digit value.
      //
      // The chunk size is the largest whole number of notches that stays inside
      // the bound, and it was checked against the most faithful possible form:
      // on a WebView2 host, one 273-notch event and 273 single-notch events
      // landed on a byte-identical frame, so splitting here costs nothing in
      // delivered distance. Past the bound the delivered distance stopped
      // matching the request; the exact mechanism was not isolated and no
      // reversal was observed on that host, which is why the cap is taken from
      // the documented encoding limit rather than from that observation.
      const notchesPerEvent = Math.floor(WHEEL_DELTA_MAX_PER_MSG / WHEEL_DELTA_PER_NOTCH);
      let remainingNotches = amount;
      while (remainingNotches > 0) {
        const chunk = Math.min(remainingNotches, notchesPerEvent);
        const units = chunk * WHEEL_DELTA_PER_NOTCH;
        switch (direction) {
          case "down":  await mouse.scrollDown(units); break;
          case "up":    await mouse.scrollUp(units); break;
          // Horizontal keeps its per-notch loop: libnut's horizontal path is
          // the less-exercised one and a per-notch event is what receivers see
          // from a real tilt wheel.
          case "right":
            for (let i = 0; i < chunk; i++) await mouse.scrollRight(WHEEL_DELTA_PER_NOTCH);
            break;
          case "left":
            for (let i = 0; i < chunk; i++) await mouse.scrollLeft(WHEEL_DELTA_PER_NOTCH);
            break;
        }
        remainingNotches -= chunk;
      }
    }

    // ADR-019 Stage 2b TMOL gate-fail (`docs/adr-019-stage-2b-plan.md` §2.2 /
    // §5 R3 Option I, locked Round 1 P2-2): when the dispatcher returns a
    // non-null `DispatchOutcome` with `scrolled: false` AND
    // `reason: "target_unreachable"`, Stage 2a's ring observed zero pixel
    // motion despite the PostMessage being queued (silent drop on the
    // chain-trust path). Route directly to the `not_delivered` envelope with
    // the observation propagated; do NOT run `evaluateScrollDelivery` below
    // because Win32 GetScrollInfo cannot observe custom-paint scrollbars on
    // chain-trust leaves (Excel `NUIScrollbar`, Word MFC) and would silently
    // override the TMOL signal. The Tier 1 UIA / Tier 2 CDP success paths
    // (`tier1.scrolled === true`) are unaffected — they retain the existing
    // `evaluateScrollDelivery`-driven `outcome.status` flow below.
    // internal #403 — the CDP wheel was sent at the point, and a scroller on the path the browser hit could
    // still move that way, but none did.
    if (tier1 !== null && tier1.channel === "cdp" && tier1.scrolled === false && tier1.sentNotMoved !== undefined) {
      return failWith(
        new Error("ScrollNotDelivered"),
        "scroll",
        {
          hint: tier1.sentNotMoved === "room_not_moved"
            ? "The wheel was sent to the page, and the part under the point could still scroll that way, but nothing moved (internal #403)."
            : "The wheel was sent to the page, but what it landed on could not be read, and the page itself did not move (internal #403).",
          direction,
          ...(scrollWarnings.length > 0 && { hints: { warnings: scrollWarnings } }),
          verifyDelivery: {
            status: "not_delivered" as const,
            channel: "cdp" as const,
            reason: "target_unreachable" as const,
          },
        },
      );
    }

    if (
      tier1 !== null &&
      tier1.scrolled === false &&
      tier1.reason === "target_unreachable"
    ) {
      const tmolObservation: VisualMotionObservation | undefined =
        tier1.observation;
      // Flat context (`failWith` auto-wraps non-hoisted keys into `context`
      // — see `ROOT_HOISTED_KEYS` + the splitter at
      // `src/tools/_errors.ts:685-693`). LLM-facing shape is
      // `r.context.direction`.
      return failWith(
        new Error("ScrollNotDelivered"),
        "scroll",
        {
          hint: "Stage 2b TMOL gate observed motion='no_change' on the chain-trust path (PostMessage queued but pixels did not change) — emitting target_unreachable per ADR-018 §2.6.2 path-(b) Stage 2b row",
          direction,
          ...(scrollWarnings.length > 0 && { hints: { warnings: scrollWarnings } }),
          verifyDelivery: {
            status: "not_delivered" as const,
            channel: "postmessage" as const,
            reason: "target_unreachable" as const,
            ...(tmolObservation ? { observation: tmolObservation } : {}),
          },
        },
      );
    }

    // Phase 3: settle render.
    await new Promise<void>((r) => setTimeout(r, SCROLL_VERIFY_SETTLE_MS));

    // Phase 4: post-scroll snapshot + delivery evaluation.
    const post = await captureScrollSnapshot(observedHwnd, observedRect);

    // ADR-018 §2.6.1 — status/channel/reason routing. Pure and exported so the
    // dispatcher→envelope seam is unit-testable; see `resolveScrollOutcome`.
    const { outcome, channel: effectiveChannel } = resolveScrollOutcome(
      tier1,
      pre,
      post,
      direction,
      observedHwnd,
    );

    // ADR-018 Phase 6 §14.2 — the leaf-pixel route replaced a typed
    // `ScrollNotDelivered`, and with it the `SUGGESTS.ScrollNotDelivered`
    // entries that pointed the caller at the channels which do not go through
    // the wheel. An `ok: true` envelope carries no `suggest`, so without this
    // the caller is left holding "something repainted" and no next step —
    // strictly less useful than the error it replaced, which was not the point
    // of the change. Rides the advisory channel instead.
    // internal #403 — the CDP road's honest answers, each with the road on.
    if (outcome.status === "unverifiable" && outcome.reason === "page_handled_wheel") {
      scrollWarnings.push(
        "The page handled the wheel itself (its script cancelled the browser's scrolling), and nothing it could " +
          "scroll moved, so whether it moved its view could not be seen. Check with a screenshot or browser_eval; " +
          "to bring an element into view without the wheel, use scroll({action:'to_element'}) or scroll({action:'smart'}).",
      );
    }
    if (outcome.status === "unverifiable" && outcome.reason === "hit_path_unobservable") {
      scrollWarnings.push(
        "The wheel was sent, but nothing that can scroll was found where it landed (an embedded frame from " +
          "another site, a component that hides its insides, or a page that moves its content itself), and the " +
          "page itself did not move. Check with a screenshot; to reach an element, use scroll({action:'to_element'}) " +
          "or scroll({action:'smart'}).",
      );
    }
    if (outcome.status === "delivered" && tier1?.atEnd === true) {
      scrollWarnings.push(
        `Nothing moved: what is under the point is already at its end in the ${direction} direction.`,
      );
    }

    if (outcome.status === "unverifiable" && outcome.reason === "pixel_delta_observed") {
      scrollWarnings.push(
        "The view under the pointer repainted, but no scrollbar could confirm a scroll — " +
          "this window reports its scroll position through neither channel. If the page did not " +
          "move, retry with scroll({action:'smart', target:'<selector>'}) or " +
          "scroll({action:'to_element', name|selector}), neither of which relies on the wheel.",
      );
    }

    // hints.scrollObserved (issue #179 body shape) carries the raw delta values
    // for caller introspection; hints.verifyDelivery (matrix doc §4 shape) carries
    // the typed status/reason envelope. The two are kept side-by-side: scrollObserved
    // is scroll-specific (delta on each axis), verifyDelivery is the cross-tool SSOT
    // shape that other operation tools (#177-#181) also produce. Callers reading
    // either key see consistent answers; integration tests pin both.
    //
    // Issue #294 fix: collapse the public delta envelope via the
    // `collapseScrollObserved` helper — see that helper's docstring for the
    // rules and the rationale (silent-drop ambiguity reported in #294 when
    // both axes are null).
    const scrollObserved = collapseScrollObserved(outcome);

    // `effectiveChannel` comes from `resolveScrollOutcome` above. ADR-018
    // §2.6.1 — channel is the transport identifier and is always populated,
    // including for `status:'not_delivered'`. The legacy SendInput path retains
    // 'wheel_send_input' for back-compat; the ADR §2.6.3 rename to 'send_input'
    // is deferred to a future cleanup PR.

    if (outcome.status === "not_delivered") {
      // Silent drop: pre off-boundary, post unchanged. ScrollNotDelivered with
      // suggestions sourced from the SSOT _errors.ts dictionary. ADR §2.6.1
      // requires channel to survive in the failure envelope — thread it
      // through context.verifyDelivery so callers reading the error envelope
      // (issue #179) see the consistent shape with success envelopes.
      // Flat context (`failWith` auto-wraps non-hoisted keys into `context`
      // — see `ROOT_HOISTED_KEYS` + the splitter at
      // `src/tools/_errors.ts:685-693`). LLM-facing shape is
      // `r.context.direction`.
      return failWith(
        new Error("ScrollNotDelivered"),
        "scroll",
        {
          hint: "post-state observation found no scroll movement on the requested axis (pre was off-boundary)",
          axis: outcome.axis,
          preVerticalPercent: pre.vertical,
          preHorizontalPercent: pre.horizontal,
          postVerticalPercent: post.vertical,
          postHorizontalPercent: post.horizontal,
          direction,
          ...(scrollWarnings.length > 0 && { hints: { warnings: scrollWarnings } }),
          verifyDelivery: {
            status: "not_delivered" as const,
            channel: effectiveChannel,
            ...(outcome.axis ? { axis: outcome.axis } : {}),
          },
        },
      );
    }

    // ADR-019 MVP-1 (Stage 1) — propagate `observation` from dispatcher
    // outcome into the verifyDelivery envelope additively. Existing callers
    // that ignore the field are unaffected (CLAUDE.md §3.2 carry-over scope
    // shrink). The field is only attached when the dispatcher emitted one
    // (today: chain-trust branch of `postWheelToHwnd` for Stage 1).
    const dispatcherObservation: VisualMotionObservation | undefined =
      tier1 !== null ? tier1.observation : undefined;

    // The dispatcher's `reason` union is a subset of this envelope's, and the
    // annotation is what enforces it: `verifyDelivery` below is an inferred
    // object literal, so a value added to `DispatchOutcome.reason` and not to
    // `ScrollVerifyOutcome.reason` would reach callers as an out-of-taxonomy
    // string with nothing failing. The type-level locks in
    // `tests/unit/scroll-raw-verify.test.ts` cannot catch that — `tsc` covers
    // `src/**/*` only (tsconfig `include`) and vitest strips types without
    // checking them — so the guard has to live here, in compiled code.
    const dispatcherReason: ScrollVerifyOutcome["reason"] =
      tier1 !== null && tier1.reason !== null ? tier1.reason : undefined;

    const verifyDelivery = outcome.status === "delivered"
      ? {
          status: "delivered" as const,
          channel: effectiveChannel,
          ...(dispatcherReason !== undefined ? { reason: dispatcherReason } : {}),
          ...(dispatcherObservation ? { observation: dispatcherObservation } : {}),
        }
      : {
          status: "unverifiable" as const,
          // Was a `"wheel_send_input"` literal, which was true while every
          // route here had run Tier 4. Phase 6 added one that has not: the
          // dispatcher's leaf-pixel `unverifiable` was carried by PostMessage,
          // and naming SendInput there would misreport the transport.
          channel: effectiveChannel,
          reason: outcome.reason ?? "read_back_unsupported",
          ...(outcome.axis ? { axis: outcome.axis } : {}),
          ...(dispatcherObservation ? { observation: dispatcherObservation } : {}),
        };

    const hints: Record<string, unknown> = {
      scrollObserved,
      verifyDelivery,
    };
    if (scrollWarnings.length > 0) hints.warnings = scrollWarnings;

    return ok({
      ok: true,
      scrolled: direction,
      steps: amount,
      ...(notes.length && { homing: notes.join(", ") }),
      hints,
    });
  } catch (err) {
    return failWith(err, "scroll");
  }
};

export const getCursorPositionHandler = async (): Promise<ToolResult> => {
  try {
    const pos = await mouse.getPosition();
    return ok({ x: pos.x, y: pos.y });
  } catch (err) {
    return failWith(err, "get_cursor_position");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Registration
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Walking skeleton expansion phase swimlane 1 (L5 commit tool wrapper):
 * `mouse_click` is wrapped via `makeCommitWrapper` (lease-less commit
 * variant — no lease 4-tuple validation, fixed-coordinate click).
 * Mechanical copy of PR #117 `clickElementRegistrationHandler` pattern
 * (`docs/walking-skeleton-expansion-plan.md` §3 30-minute time-attack
 * template, sub-plan §1.1 G).
 *
 * `withRichNarration` (inner) → `makeCommitWrapper` (outer):
 *   - withRichNarration enriches the handler's ToolResult (`hints.diff` 等)
 *   - makeCommitWrapper handles L1 ToolCallStarted/Completed push +
 *     envelope assembly + compat hoist + tool_call_id seq
 *
 * Module-scope export so `run_macro` (`TOOL_REGISTRY.mouse_click` in
 * `macro.ts`) shares the same wrapped instance (PR #112 shared
 * registration handler pattern, strip risk prevention).
 */
export const mouseClickRegistrationHandler = makeCommitWrapper(
  withRichNarration("mouse_click", mouseClickHandler, { windowTitleKey: "windowTitle", captureRetargets: true, textRetargets: true }) as (args: Record<string, unknown>) => Promise<ToolResult>,
  "mouse_click",
  {
    // leaseValidator omitted = lease-less commit variant
    // getSessionId / argsSummary / clock も default 利用 = mechanical コピー最小
  },
);

/**
 * Registration-time schema with `include?: string[]` injected via
 * `withEnvelopeIncludeSchema` so per-call envelope opt-in
 * (`include:["envelope"]` / `include:["causal"]` / `include:["raw"]`)
 * survives the MCP SDK's `z.object(schema).parse(args)` step.
 *
 * Both registration paths must use this injected schema:
 *   1. `server.tool("mouse_click", desc, mouseClickRegistrationSchema, ...)`
 *   2. `TOOL_REGISTRY.mouse_click = { schema: z.object(mouseClickRegistrationSchema), ... }`
 *
 * Without injection, Zod's default object parse strips unknown keys and
 * `include` is removed before `makeCommitWrapper` can peek it
 * (Codex PR #121 P2 + PR #112 / PR #117 同型 risk pattern).
 */
export const mouseClickRegistrationSchema = withEnvelopeIncludeSchema(mouseClickSchema);

/**
 * Walking skeleton expansion phase swimlane 1 (L5 commit tool wrapper):
 * `mouse_drag` is wrapped via `makeCommitWrapper` (lease-less commit
 * variant — no lease 4-tuple validation, fixed-coordinate drag).
 * Mechanical copy of PR #121 `mouseClickRegistrationHandler` pattern
 * (`docs/walking-skeleton-expansion-plan.md` §3 30-minute time-attack
 * template, raw shape 3a family).
 *
 * `withRichNarration` (inner) → `makeCommitWrapper` (outer):
 *   - withRichNarration enriches the handler's ToolResult with post.* state
 *     (this composition was already in use prior to this PR — preserved)
 *   - makeCommitWrapper handles L1 ToolCallStarted/Completed push +
 *     envelope assembly + compat hoist + tool_call_id seq
 *
 * Module-scope export so `run_macro` (`TOOL_REGISTRY.mouse_drag` in
 * `macro.ts`) shares the same wrapped instance (PR #112 shared
 * registration handler pattern, strip risk prevention).
 */
export const mouseDragRegistrationSchema = withEnvelopeIncludeSchema(mouseDragSchema);

export const mouseDragRegistrationHandler = makeCommitWrapper(
  withRichNarration("mouse_drag", mouseDragHandler, { windowTitleKey: "windowTitle", captureRetargets: true }) as (args: Record<string, unknown>) => Promise<ToolResult>,
  "mouse_drag",
  {
    // leaseValidator omitted = lease-less commit variant
    // getSessionId / argsSummary / clock も default 利用 = mechanical コピー最小
  },
);

export function registerMouseTools(server: McpServer): void {
  // Phase 4: mouse_move privatized — hover-trigger UIs are rare in practice.
  // mouseMoveHandler retained as internal export for tests / future facade.
  // (memory: feedback_disable_via_entry_block.md)
  server.tool(
    "mouse_click",
    "Click at screen coordinates. Normally pass windowTitle so the server auto-guards the click (verifies target identity, foreground, coordinate is inside the target rect) and returns post.perception without a confirmation screenshot. origin+scale from dotByDot=true screenshots are converted to screen coords before guarding; or pass the screenshot's captureId and its image pixels, and the server places them from that capture, following its window if it moved or resized (reply capture.windowMoved / windowResized); or text + windowTitle: the label that reads so, read now by OCR, for windows UIA cannot see into (TextNotFound / TextNotUnique click nothing and list what was read); or a screenshot(detail:'som') captureId + element (its number). doubleClick:true for double-click; tripleClick:true for triple-click (selects a full line of text). Prefer click_element (UIA) for native apps, prefer browser_click for Chrome. Examples: mouse_click({windowTitle:'Notepad', x:200, y:150}) // guarded — post.perception.status='ok'. mouse_click({x:100, y:100}) // unguarded — post.perception.status='unguarded'. mouse_click({windowTitle:'Ruffle', text:'Start'}) // the label 'Start', read now. If a guard failure returns a suggestedFix, pass its fixId to approve the fix: mouse_click({fixId:'fix-...'}) // one-shot, expires in 15s. lensId is optional and only for advanced pinned-target workflows; omit it for normal use. Caveats: origin+scale are meaningful ONLY with dotByDot=true screenshot responses. hints.verifyDelivery:{status:'delivered'|'focus_only'|'unverifiable', reason} reports the post-click observation; the status is decided from three signals — focused-element shift, the element under the cursor changing between two readable reads, and window-foreground change — or from none of them firing. Win11 foreground refusal during the homing path (UIPI cross-elevation / admin-only target / call from a background process or service) returns code:'ForegroundRestricted' ok:false rather than landing the click on the wrong window — recover by switching to a tool that accepts windowTitle directly (click_element / desktop_act) — browser_* tools target by tabId/selector, not windowTitle. A window on another virtual desktop returns WindowOnOtherDesktop and nothing is sent — the user's desktop is not switched. MouseClickNotDelivered is reserved-only (false-positive risk is too high to emit a typed code), so degradation is expressed via the 'unverifiable' status, not a separate error.",
    mouseClickRegistrationSchema,
    mouseClickRegistrationHandler as typeof mouseClickHandler
  );
  server.tool(
    "mouse_drag",
    "Click and drag from (startX, startY) to (endX, endY) holding the left mouse button — for sliders, drag-and-drop, canvas drawing, and window resizing. Pass windowTitle so the server auto-guards the start coordinate and returns post.perception. Examples: mouse_drag({windowTitle:'Notepad', startX:50, startY:50, endX:200, endY:200}). lensId is optional and only for advanced pinned-target workflows. Caveats: Left button only. Both start and endpoint are guarded. Cross-window and desktop drags are blocked by default — pass allowCrossWindowDrag:true to confirm intent; that refusal is code:'CrossWindowDragBlocked'. A drag starting in a tabbed application's tab strip returns code:'TabDragBlocked' — pass allowTabDrag:true when tearing off or rearranging a tab is intended. hints.verifyDelivery:{status:'delivered'|'focus_only'|'unverifiable', reason} reports the post-drop observation in the same 3-value shape as mouse_click. MouseDragNotDelivered is SUGGESTS-registered but reserved-only (not emitted) — degradation is expressed via the 'unverifiable' status rather than a typed code. Win11 foreground refusal (UIPI cross-elevation / admin-only target / call from a background process or service) returns code:'ForegroundRestricted' ok:false from the homing path. A window on another virtual desktop returns WindowOnOtherDesktop and nothing is sent — the user's desktop is not switched. With captureId, all four coordinates are pixels of that screenshot, placed on screen by the server (reply capture.from / capture.to).",
    mouseDragRegistrationSchema,
    mouseDragRegistrationHandler as typeof mouseDragHandler
  );
  // scroll tool removed in Phase 2b (family merge) — registered via scroll(action='raw') in scroll.ts
  // Phase 4: get_cursor_position privatized — handler retained as internal export.
  // Use desktop_state for cursorPos (always present) or desktop_state({includeCursor:true})
  // for the richer {x, y, monitorId} shape.
  // (memory: feedback_disable_via_entry_block.md)
}


/**
 * ADR-040 PR ② (internal #396) — the refusal for a wheel to a Chromium window whose page is not visible:
 * what was not shown, the road tried, and the next calls with their values (ADR-040 invariant 8).
 * Exported for tests.
 */
export function pageNotVisibleScrollFailure(
  page: { frame: bigint; why: "covered" | "minimized" | "cloaked" | "no_page_window" },
  direction: "up" | "down" | "left" | "right",
  amount: number,
  warnings: string[] = [],
): ToolResult {
  const hwnd = String(page.frame);
  // The same direction and about the same distance (100 css px a notch) as the wheel asked for.
  const px = 100 * amount;
  const [dx, dy] = direction === "up" ? [0, -px] : direction === "down" ? [0, px] : direction === "left" ? [-px, 0] : [px, 0];
  const retry = `scroll({ action: "raw", hwnd: "${hwnd}", direction: "${direction}", amount: ${amount} })`;
  const what = page.why === "minimized"
    ? "the window is minimized"
    : page.why === "cloaked"
      ? "the window is on another virtual desktop"
      : page.why === "no_page_window"
        // Only the centre was asked: the frame has no page window, and another window is there (win2 W14 on #971).
        ? "it draws no page window, and another window covers its centre"
        : "other windows cover every point of its page that was tried";
  // browser_open is the tool that connects and lists tabs (browser_connect was its old name); tabId is a
  // placeholder the caller fills from that listing (agy on #969).
  const byScript = `If this browser is open over CDP (browser_open lists its tabs), browser_eval({ action: "js", tabId: "<its tabId from browser_open>", expression: "window.scrollBy(${dx}, ${dy})" }) scrolls the page without moving any window.`;
  const suggest = page.why === "cloaked"
    ? [
      "Bringing the window here would switch the user's desktop: ask the user to switch to it or move the window here, then retry: " + retry + ".",
      byScript,
    ]
    : [
      // By hwnd: exactly this window; a title can name another window that shows the same one (internal #401).
      `Bring the window forward, then retry: focus_window({ hwnd: "${hwnd}" }), then ${retry}. This moves the window in front of the others.`,
      byScript,
    ];
  return failCode(
    "ScrollNotDelivered",
    `scroll: Nothing was scrolled: the browser window's page is not visible (hwnd ${hwnd}: ${what}). A wheel posted to it goes to the window under its point, which would have scrolled the window in front.`,
    {
      suggest,
      context: {
        hwnd, why: page.why, direction,
        verifyDelivery: { status: "not_delivered", channel: "postmessage", reason: "target_unreachable" },
        ...(warnings.length > 0 && { hints: { warnings } }),
      },
    },
  );
}
