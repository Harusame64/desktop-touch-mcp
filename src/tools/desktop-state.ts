import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ok, buildDesc } from "./_types.js";
import type { ToolResult } from "./_types.js";
import { failWith } from "./_errors.js";
import { coercedBooleanWithDefault } from "./_coerce.js";
import { mouse } from "../engine/nutjs.js";
import {
  enumWindowsInZOrder,
  enumMonitors,
  getVirtualScreen,
  getWindowProcessId,
  getProcessIdentityByPid,
} from "../engine/win32.js";
import { getHistorySnapshot } from "./_post.js";
import { listRecentTargetKeys } from "../engine/perception/target-timeline.js";
import { evaluateInTab, portForTab } from "../engine/cdp-bridge.js";
import { getCdpPort } from "../utils/desktop-config.js";
import { getFocusedAndPointInfo } from "../engine/uia-bridge.js";
import { nativeViewFocus, nativeWin32 } from "../engine/native-engine.js";
import type {
  NativeFocusedElement,
  NativeUiaFocusInfo,
} from "../engine/native-types.js";
import { CHROMIUM_TITLE_RE } from "./workspace.js";
import { ELEMENT_NAME_JS } from "./_element-name-js.js";
import { PAGE_FRAME_JS } from "./_page-frame-js.js";
import { getSlotSnapshot } from "../engine/perception/hot-target-cache.js";
import type { HotTargetSlot } from "../engine/perception/hot-target-cache.js";

/**
 * ADR-036 I-2 — pick the slot that describes a window's LATEST state.
 *
 * One window can own more than one slot: addressing it by title and by handle
 * keys `window:<title>` and `window#hwnd:<h>` separately, and both carry the
 * same identity. Taking the first match (Map insertion order, i.e. whichever
 * was created first) could answer from the slot the last call never touched —
 * reporting `ok` from a stale slot while the fresh one held `identity_changed`.
 * The attention signal is about the window, not about the name it was reached
 * by, so the most recently used slot wins.
 *
 * On an exact tie the timestamps cannot separate them, so the slot carrying a
 * signal wins over one saying `ok`. Falling back to iteration order there would
 * be the rule this function exists to replace, reappearing in the one case it
 * is hardest to notice.
 *
 * Exported for the test that pins this: the rule is one line, and one line is
 * exactly what gets silently reverted.
 */
export function selectFreshestWindowSlot(
  slots: readonly HotTargetSlot[],
  hwnd: string,
): HotTargetSlot | undefined {
  let best: HotTargetSlot | undefined;
  for (const s of slots) {
    if (s.kind !== "window" || !s.identity || !("hwnd" in s.identity) || s.identity.hwnd !== hwnd) continue;
    if (!best || s.lastUsedAtMs > best.lastUsedAtMs) { best = s; continue; }
    if (s.lastUsedAtMs === best.lastUsedAtMs && best.attention === "ok" && s.attention !== "ok") best = s;
  }
  return best;
}
import type { AttentionState } from "../engine/perception/types.js";
import { isUiaCacheStale } from "../engine/identity-tracker.js";
import {
  makeQueryWrapper,
  withEnvelopeIncludeSchema,
  genericQueryCausedByProjector,
  type CausedByShape,
  type BasedOnShape,
} from "./_envelope.js";
import {
  getMcpTransportSessionIdFromContext,
  isSingleSessionPrototype,
  _setSingleSessionPinForTest,
  _resetSingleSessionPinForTest,
} from "./_session-context.js";

const _defaultPort = getCdpPort();

/**
 * Heuristic regex used by desktop_state.hasModal to flag windows whose titles
 * look like modal dialogs.
 *
 * English keywords use \b word boundaries so that substring noise does not
 * trigger false positives — e.g. "errors" must NOT match /error/, "Prompt
 * Engineering" must NOT match /prompt/, "Confirmation" must NOT match
 * /confirm/, "Alerting" must NOT match /alert/, "Dialogue" must NOT match
 * /dialog/. The bare "prompt" keyword is intentionally absent because it is
 * almost always a non-modal noun in real-world window titles.
 *
 * Japanese keywords are matched as bare substrings since \b does not recognise
 * Japanese word boundaries; substring false positives for these terms are rare
 * in practice (window titles like "通知センター" exist but are infrequent).
 *
 * Exported so unit tests can pin both the true-positive and false-positive
 * contracts down — see tests/unit/modal-detection.test.ts.
 *
 * Asked only of a dialog-class window (`#32770`) that has no owner — the one modal the window
 * structure cannot show (internal #269: a PowerShell MessageBox, measured on win2 2026-11-10). Any
 * other modal is told by the window it disables, not by its title.
 */
export const MODAL_RE = /\b(?:dialog|confirm|alert|error|warning|save as)\b|警告|エラー|確認|通知|ダイアログ|名前を付けて/i;

// ─── Focused-element builders (D2-B-2) ───────────────────────────────────────
// Three pure functions that project the engine's three focus sources
// (perception view / UIA / CDP) into the same `ElementInfo` shape so
// the bit-equal contract is mechanically pinned by
// `tests/unit/desktop-state-focus-builder.test.ts`. The runtime
// fallback chain (view → UIA → CDP for Chromium, view → UIA for
// non-Chromium) lives in `desktopStateHandler` below.

/**
 * `ElementInfo` shape returned in `desktop_state.focusedElement` /
 * `desktop_state.cursorOverElement`. Optional fields are omitted
 * (not `undefined`-valued) so `JSON.stringify` produces the same
 * keys regardless of which source produced the row.
 */
export interface ElementInfo {
  name: string;
  type: string;
  value?: string;
  automationId?: string;
}

/**
 * Project an engine-perception `latest_focus` view row into
 * `ElementInfo`. `controlType` arrives pre-stringified from
 * `crate::uia::control_type_name`, so the output is bit-equal with
 * `buildElementInfoFromUia`'s output for the same logical element.
 *
 * The view's `automationId` is ABSENT when the element has none: napi-rs
 * OMITS the key for `Option::None` rather than serialising it as `null`
 * (`index.d.ts` says so on `NativeFocusedElementWithWallclock.focused`,
 * and `l3_bridge/mod.rs` declares the field `Option<String>`). This line
 * said the opposite until 2026-09-17; the code below is unaffected because
 * it tests truthiness, which covers both. Collapsing it into "field
 * omitted" matches the UIA / CDP paths' shape either way.
 *
 * The view doesn't currently carry the UIA `ValuePattern` value
 * (the engine-perception `UiElementRef` doesn't include it), so
 * the `value` field is never set on the view-derived shape. UIA
 * fallback is responsible for filling it when the agent needs the
 * editable contents of an Edit control.
 */
export function buildElementInfoFromView(focused: NativeFocusedElement): ElementInfo {
  return {
    name: focused.name,
    type: focused.controlType,
    ...(focused.automationId ? { automationId: focused.automationId } : {}),
  };
}

/**
 * Project a UIA `getFocusedAndPointInfo` row into `ElementInfo`.
 * Identical shape to `buildElementInfoFromView`; the only structural
 * difference is the optional `value` (UIA exposes `ValuePattern`
 * via napi).
 */
export function buildElementInfoFromUia(focused: NativeUiaFocusInfo): ElementInfo {
  return {
    name: focused.name,
    type: focused.controlType,
    ...(focused.automationId ? { automationId: focused.automationId } : {}),
    ...(focused.value != null ? { value: focused.value } : {}),
  };
}

/**
 * Project a CDP `document.activeElement` snapshot into `ElementInfo`.
 * The CDP path doesn't expose UIA `automationId`; `type` is the
 * tag name (e.g. "INPUT") rather than a UIA control-type name.
 */
export function buildElementInfoFromCdp(cdp: {
  tag?: string;
  id?: string;
  name?: string;
  value?: string;
  text?: string;
}): ElementInfo {
  return {
    name: cdp.name || cdp.id || cdp.text || cdp.tag || "",
    type: cdp.tag ?? "Element",
    ...(cdp.value ? { value: cdp.value } : {}),
  };
}

/**
 * The CDP read of `document.activeElement`, for when neither the view nor UIA could name the focus.
 * A masked element's value is not read, and `text` is the element's name from the shared definition
 * — never an entry's own text (a <textarea>'s text node is its initial value, an editor's is what
 * was typed) and nothing masked, inside the element or of it — which `buildElementInfoFromCdp`
 * falls back to after the name attribute and the id. MEASURED 2026-09-11 win2 (internal
 * `dev/cdp-password/`): a password field UIA could not name came back through here with its value.
 */
export const CDP_FOCUSED_ELEMENT_SCRIPT = `(function(){
${ELEMENT_NAME_JS}
  var el=document.activeElement;
  if(!el||el===document.body)return null;
  var masked=__isMasked(el);
  return {tag:el.tagName,id:el.id,name:el.name||el.getAttribute('name')||'',
          value:(el.value===undefined||masked)?'':String(el.value).slice(0,60),
          masked:masked,
          text:__elText(el).slice(0,60)};
})()`;

/**
 * Read the engine-perception `latest_focus` view. Returns `null`
 * (so the caller falls back to UIA / CDP) when:
 *   - the addon doesn't expose `nativeViewFocus` (older builds),
 *   - the pipeline isn't initialised yet,
 *   - the slot is poisoned (Codex v9 P2-17 — failed shutdown),
 *   - or the view's `snapshot()` has nothing live yet.
 *
 * The `napi_safe_call` wrap on the Rust side (ADR-007 §3.4) means a
 * panic in the engine surfaces as a thrown napi error here; we
 * swallow it and fall through so the existing UIA / CDP path
 * stays the runtime safety net.
 */
function tryViewFocus(): NativeFocusedElement | null {
  try {
    return nativeViewFocus?.viewGetFocused?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * Decide whether a view-derived focused element should populate
 * `desktop_state.focusedElement`, or whether the caller should
 * fall through to the UIA / CDP path. Combines three filters that
 * together pin parity with the existing UIA branch's accept rules:
 *
 * 1. **Empty `name`** → reject (Codex review v17 P2). Both the
 *    Chromium and non-Chromium UIA branches gate on
 *    `focused?.name`, so a UIA-source row with an empty name
 *    falls through to CDP / `null` rather than publishing. Without
 *    this check, the view-first path would surface `name: ""`
 *    rows that the old path would have skipped — bit-equal
 *    violation. (An earlier note here credited a `payload.after?.name?`
 *    filter in the focus_pump with dropping most empty-name rows.
 *    There is no such filter: the pump skips only `after: None`,
 *    the UIA handler always writes `after: Some(...)`, and nothing
 *    between them looks at `name`. This check is the ONLY guard,
 *    not a parity backstop behind one — gate 2, 2026-09-14.)
 *
 * 2. **Chromium foreground + `controlType === "Pane"`** → reject
 *    (Codex review v3 P1-3 / Opus phase-boundary review 2026-04-30
 *    P1-A). When Chrome / Edge is the foreground app, UIA's focus
 *    query returns the top-level Chrome `Pane` element rather
 *    than the actual focused DOM node, and the existing UIA branch
 *    filters it out so the fallback can read
 *    `document.activeElement` via CDP. The view sees the same UIA
 *    event stream and can surface the same Pane — without this
 *    filter the view-first path would publish the Pane while the
 *    old path would have skipped to CDP. Non-Chromium foreground
 *    accepts Pane (Word document area is a legitimate Pane to
 *    focus, and the UIA branch there also accepts it).
 *
 * 3. **`focused.windowTitle` must match the current `fgTitle`**
 *    (Codex review v17 P1). The Rust `view_get_focused` returns
 *    the latest GLOBALLY focused element from `latest_focus`. If
 *    a foreground switch has just happened the view may still
 *    hold the previous window's row before `focus_pump` has
 *    delivered the new event — accepting that stale row would
 *    publish state for the wrong window while UIA / CDP would
 *    have queried the new foreground. Strict equality with the
 *    enumerated foreground title rejects the stale row and lets
 *    the cascade fall through; the next call (after focus_pump
 *    catches up) will see them match. An empty `fgTitle` rejects
 *    too (no foreground enumerated → unsafe to publish view-side
 *    state).
 */
export function shouldAcceptViewFocus(
  focused: NativeFocusedElement,
  isChromium: boolean,
  fgTitle: string,
): boolean {
  if (!focused.name) return false;
  if (isChromium && focused.controlType === "Pane") return false;
  if (!fgTitle || focused.windowTitle !== fgTitle) return false;
  return true;
}


// ─── ADR-017: sessionContext classifier + locked heuristic ───────────────────
//
// `desktop_state({ includeSessionContext: true })` (or the equivalent
// `include: ['sessionContext']` keyword route — translated at the registration
// site by `desktopStateRegistrationHandlerWithIncludeRoute` below) surfaces a
// 5-field block derived from three native bindings
// (`win32GetProcessSessionId` / `win32GetActiveConsoleSessionId` /
// `wtsEnumerateSessions`).
//
// ADR-017 §3.2 — the `'locked'` heuristic is **derived in the TS layer**, not
// in Win32: there is no admin-free, event-free way to read `LockWorkStation`
// state. We require all three:
//
//   1. Native `sessionState === 'active'`  (rules out disconnected etc.)
//   2. `GetForegroundWindow() === null`     (no input desktop is ours)
//   3. The previous `desktop_state` call within the last 60s observed a
//      non-null foreground — i.e. we transitioned NULL, we are not "always
//      NULL" (which would more likely indicate a session-start race than a
//      lock).
//
// Conservative-by-default: a false-negative (missing a lock) just yields
// `sessionState: 'active'` and the LLM keeps treating input as live; a
// false-positive would mislead it into deferring input. We err on
// false-negative.

/** ADR-017 §2.1.2 on-wire shape. Discriminated-union from day one so
 *  ADR-016 Phase 3 can extend variants additively. */
export type SessionContextOrigin = { kind: "local"; sessionId: number };

export interface SessionContext {
  origin: SessionContextOrigin;
  /** Active console session id, or null when `WTSGetActiveConsoleSessionId`
   *  returned `0xFFFFFFFF` (no user signed in at the physical console). */
  consoleSessionId: number | null;
  sessionLabel: "console" | "rdp" | "other";
  sessionState:
    | "active"
    | "connected"
    | "disconnected"
    | "locked"
    | "unknown";
  /** Win-station name reported by `WTSEnumerateSessions` for the calling
   *  session — e.g. `"Console"` / `"RDP-Tcp#0"`. Empty when WTS enumeration
   *  failed (locked-down corporate token, low-resource). */
  ownWinStation: string;
}

/** Module-scoped cache that the locked heuristic uses to detect the
 *  NULL-foreground transition. Reset before every call so consumers see a
 *  consistent value, and updated AFTER reading so the *previous* sample is
 *  what feeds the heuristic. */
interface SessionLockCache {
  wallclockMs: number;
  foregroundHwnd: bigint | null;
}
let _sessionLockCache: SessionLockCache | null = null;

/** @internal Test seam — clears the locked-heuristic cache so unit tests
 *  can pin the "first call, no prior sample" branch deterministically. */
export function _resetSessionLockCacheForTest(): void {
  _sessionLockCache = null;
}

/** @internal Test seam — primes the locked-heuristic cache to simulate a
 *  prior `desktop_state` call N ms ago that saw a non-null foreground. */
export function _setSessionLockCacheForTest(
  wallclockMs: number,
  foregroundHwnd: bigint | null,
): void {
  _sessionLockCache = { wallclockMs, foregroundHwnd };
}

/** Map a `wtsEnumerateSessions` row's `stateLabel` to the public
 *  `SessionContext.sessionState` discrete union. Maps `'connect_query'` and
 *  the more exotic states (shadow / idle / listen / reset / down / init /
 *  unknown `state_<n>`) to `'unknown'` because they have no useful
 *  interpretation in an LLM input-pause decision. The mapping is pinned by
 *  the unit test rather than hard-coded comments because the WTS enum
 *  could in principle gain new values. */
export function mapWtsStateToSessionState(
  stateLabel: string,
): Exclude<SessionContext["sessionState"], "locked"> {
  switch (stateLabel) {
    case "active":
      return "active";
    case "connected":
      return "connected";
    case "disconnected":
      return "disconnected";
    default:
      return "unknown";
  }
}

/** Pure classifier — given the three native readings plus the foreground
 *  HWND, return the full `SessionContext` shape with the locked heuristic
 *  applied. Splits cleanly from `buildSessionContext` so the unit test can
 *  drive every branch without spying on `nativeWin32` calls. The
 *  `previousSample` arg lets the test pin the locked heuristic's third
 *  condition independently of process state. */
export function classifySessionContext(input: {
  ownSessionId: number;
  consoleSessionIdRaw: number;
  ownWtsRow: { winStation: string; stateLabel: string } | null;
  foregroundHwnd: bigint | null;
  nowMs: number;
  previousSample: SessionLockCache | null;
}): SessionContext {
  const { ownSessionId, consoleSessionIdRaw, ownWtsRow, foregroundHwnd, nowMs, previousSample } =
    input;

  // 0xFFFFFFFF (`u32::MAX`) — Win32 sentinel for "no user at the console".
  // We surface it as `null` so it can never satisfy an equality test against
  // `ownSessionId`.
  const consoleSessionId =
    consoleSessionIdRaw === 0xffff_ffff ? null : consoleSessionIdRaw;

  // `sessionLabel` — three buckets per ADR-017 §2.1.2:
  let sessionLabel: SessionContext["sessionLabel"];
  if (consoleSessionId !== null && ownSessionId === consoleSessionId) {
    sessionLabel = "console";
  } else if (ownWtsRow && /^RDP-Tcp/.test(ownWtsRow.winStation)) {
    sessionLabel = "rdp";
  } else {
    sessionLabel = "other";
  }

  // `sessionState` from native, then maybe override to `'locked'`.
  const baseState: Exclude<SessionContext["sessionState"], "locked"> = ownWtsRow
    ? mapWtsStateToSessionState(ownWtsRow.stateLabel)
    : "unknown";

  // ADR-017 §3.2 — locked heuristic (3-of-3):
  //   1. native state is 'active'
  //   2. current foreground is null
  //   3. the previous sample within 60s observed a non-null foreground
  // The 60s window is generous so an idle LLM that calls `desktop_state` only
  // every ~30s still sees the transition.
  let sessionState: SessionContext["sessionState"] = baseState;
  if (
    baseState === "active" &&
    foregroundHwnd === null &&
    previousSample !== null &&
    previousSample.foregroundHwnd !== null &&
    nowMs - previousSample.wallclockMs <= 60_000
  ) {
    sessionState = "locked";
  }

  return {
    origin: { kind: "local", sessionId: ownSessionId },
    consoleSessionId,
    sessionLabel,
    sessionState,
    ownWinStation: ownWtsRow?.winStation ?? "",
  };
}

/** Read the three native session APIs + foreground HWND, fold into
 *  `SessionContext`, and update the locked-heuristic cache. Returns
 *  `null` when the native session bindings are unavailable (older `.node`
 *  build / non-Windows host) — caller surfaces a hint to that effect. */
export function buildSessionContext(): SessionContext | null {
  if (
    !nativeWin32 ||
    typeof nativeWin32.win32GetProcessSessionId !== "function" ||
    typeof nativeWin32.win32GetActiveConsoleSessionId !== "function" ||
    typeof nativeWin32.wtsEnumerateSessions !== "function" ||
    typeof nativeWin32.win32GetForegroundWindow !== "function"
  ) {
    return null;
  }
  const ownSessionIdRaw = nativeWin32.win32GetProcessSessionId(process.pid);
  if (ownSessionIdRaw == null) {
    return null;
  }
  const consoleSessionIdRaw = nativeWin32.win32GetActiveConsoleSessionId();
  const wtsRows = nativeWin32.wtsEnumerateSessions();
  const ownRow =
    wtsRows.find((r) => r.sessionId === ownSessionIdRaw) ?? null;
  const ownWtsRow = ownRow
    ? { winStation: ownRow.winStation, stateLabel: ownRow.stateLabel }
    : null;
  const foregroundHwnd = nativeWin32.win32GetForegroundWindow();
  const nowMs = Date.now();
  const previousSample = _sessionLockCache;

  const sessionContext = classifySessionContext({
    ownSessionId: ownSessionIdRaw,
    consoleSessionIdRaw,
    ownWtsRow,
    foregroundHwnd,
    nowMs,
    previousSample,
  });

  // Update the cache AFTER classification so the next call sees this sample
  // as its `previousSample`.
  _sessionLockCache = { wallclockMs: nowMs, foregroundHwnd };

  return sessionContext;
}


// ─────────────────────────────────────────────────────────────────────────────
// Schemas
// ─────────────────────────────────────────────────────────────────────────────

export const desktopStateSchema = {
  // Phase 4: optional response-field expansion absorbing get_cursor_position /
  // get_screen_info / get_document_state. Default off — keeps the cheap
  // baseline observation cost at ~1 UIA + 1 EnumWindows. Enable on demand.
  includeCursor: coercedBooleanWithDefault(false)
    .describe(
      "When true, add a richer `cursor` field with monitor index alongside the lightweight `cursorPos`. " +
      "Phase 4: absorbs former get_cursor_position. Default false."
    ),
  includeScreen: coercedBooleanWithDefault(false)
    .describe(
      "When true, add a `screen` field with all connected display info (resolution, position, DPI, scale). " +
      "Phase 4: absorbs former get_screen_info. Default false. Use the displayId values returned here in screenshot / window_dock(action='dock')."
    ),
  includeDocument: coercedBooleanWithDefault(false)
    .describe(
      "When true, add a `document` field with the focused Chrome tab's url, title, readyState, selection, and scroll position via CDP, plus pageScroll {box, y, maxY} when body or an app shell scrolls the page instead of the document. " +
      "Phase 4: absorbs former get_document_state. Default false. Requires browser_open (CDP active); silently omitted on non-Chromium foreground."
    ),
  // ADR-017 — the boolean form. The equivalent `include: ['sessionContext']`
  // keyword route is translated into this flag by a thin registration shim,
  // so both forms surface the same `sessionContext` block.
  includeSessionContext: coercedBooleanWithDefault(false)
    .describe(
      "When true, add a `sessionContext` field with the Terminal Services session classification " +
      "(origin, consoleSessionId, sessionLabel: 'console'|'rdp'|'other', " +
      "sessionState: 'active'|'connected'|'disconnected'|'locked'|'unknown', ownWinStation). " +
      "Default false. Equivalent to `include: ['sessionContext']`. " +
      "Per ADR-017: observability-only — does not gate input. " +
      "`sessionState: 'locked'` is a heuristic (active + foreground=null + previous sample within 60s saw a non-null foreground); " +
      "treat it as a generic input-pause signal — it can also fire on secure-desktop transitions (UAC prompt, Credential UI), " +
      "where the user-visible state is not strictly 'locked' but input is equally unavailable to this session."
    ),
  port: z.coerce.number().int().min(1).max(65535).optional().describe(`CDP port for includeDocument. Default: the port the tab named by tabId was opened on, else ${_defaultPort}.`),
  tabId: z.string().optional().describe("Optional CDP tab id for includeDocument; omit for the focused tab."),
};

export const getHistorySchema = {
  n: z.coerce.number().int().min(1).max(20).default(5).describe("Number of recent action records to return (max 20)."),
};

export const getDocumentStateSchema = {
  port: z.coerce.number().int().min(1).max(65535).default(_defaultPort).describe(`CDP port (default ${_defaultPort}).`),
  tabId: z.string().optional().describe("CDP tab id (omit for first page)."),
};

// ─────────────────────────────────────────────────────────────────────────────
// desktop_state — OS + App level (lightweight)
// ─────────────────────────────────────────────────────────────────────────────

export const desktopStateHandler = async (args: {
  includeCursor?: boolean;
  includeScreen?: boolean;
  includeDocument?: boolean;
  includeSessionContext?: boolean;
  port?: number;
  tabId?: string;
} = {}): Promise<ToolResult> => {
  try {
    const wins = enumWindowsInZOrder();
    // A hidden (cloaked: another virtual desktop, or a packaged app's content while not shown) or
    // minimised window is not on screen (llm22 F19 for cursorOverWindow, internal #253 for the
    // modal and the count).
    const shown = wins.filter((w) => w.isCloaked !== true && !w.isMinimized);
    // NOT written into the window cache, deliberately. It would look like the
    // right thing — the guard's `target_not_found` advice names this tool — but
    // the recovery does not need it: an aiming miss re-reads the window list on
    // its own (`findContainingWindowFresh`), so the retry succeeds without the
    // caller doing anything in particular.
    //
    // And writing it here would cost more than it gives. Several screenshot
    // modes seed only the main cache and no snapshot, which makes that cache the
    // homing reference for coordinates the caller read off the screenshot.
    // Refreshing it to the live rectangle would make the correction compare a
    // window against itself, yield a zero delta, and leave those coordinates
    // uncorrected after the window moved — on the one tool the guard actively
    // tells callers to reach for.
    const fg = wins.find((w) => w.isActive) ?? null;
    const cursor = await mouse.getPosition().catch(() => ({ x: 0, y: 0 }));

    let focusedWindow: { title: string; processName: string; hwnd: string } | null = null;
    let cursorOverWindow: { title: string; hwnd: string } | null = null;

    if (fg) {
      const pid = getWindowProcessId(fg.hwnd);
      const ident = getProcessIdentityByPid(pid);
      focusedWindow = { title: fg.title, processName: ident.processName, hwnd: String(fg.hwnd) };
    }

    // ── Attention signal from Hot Target Cache ─────────────────────────────
    // Look up the focused window in the hot-target-cache. If a slot exists,
    // surface its attention value. Fallback to "ok" when no slot is found
    // (lens not registered / Auto Perception OFF) — this is the safe baseline
    // per design §3.1.
    let attention: AttentionState = "ok";
    if (fg) {
      const fgHwnd = String(fg.hwnd);
      const matchingSlot = selectFreshestWindowSlot(getSlotSnapshot(), fgHwnd);
      if (matchingSlot) {
        // Map SlotAttention → AttentionState (7 enum values in design §3.1)
        const sa = matchingSlot.attention;
        if (sa === "ok" || sa === "changed" || sa === "dirty" || sa === "stale" || sa === "identity_changed") {
          attention = sa;
        } else if (sa === "not_found") {
          attention = "guard_failed";
        } else {
          // "ambiguous" → ok (conservative safe baseline)
          attention = "ok";
        }
      }

      // Issue #295 — UIA cache stale upgrade. When the cached UIA snapshot for
      // this HWND has fully expired (`expiresInMs === 0`), the focused-element
      // / actionable[] views built from it can be out of date. Upgrade
      // `attention` to `'stale'` so the LLM does not act on the snapshot
      // without re-fetching. We only upgrade FROM `'ok'` — other attention
      // values already signal degradation and must not be downgraded.
      if (attention === "ok") {
        try {
          if (isUiaCacheStale(fg.hwnd)) {
            attention = "stale";
          }
        } catch { /* best effort — never block desktop_state on cache lookup */ }
      }
    }

    // Cursor-over-window: Z-order hit test (cheap, always available). A hidden window (cloaked: on
    // another virtual desktop, or a packaged app's content while not shown) or a minimised one is
    // not under the cursor, though its rect may be (llm22 drive F19, win2, 2026-10-04: a notepad on
    // another desktop and minimised Settings' content were named).
    for (const w of shown) {
      const r = w.region;
      if (
        cursor.x >= r.x && cursor.x < r.x + r.width &&
        cursor.y >= r.y && cursor.y < r.y + r.height
      ) {
        cursorOverWindow = { title: w.title, hwnd: String(w.hwnd) };
        break;
      }
    }

    // Modal: a window on screen that is disabled (internal #269). That is what a modal does to the
    // windows it blocks — its owner, or with a thread-modal one every window of its thread — whatever
    // any of them is titled. Measured on win2 (2026-11-10): Notepad's 名前を付けて保存 and its
    // 保存しますか, and VS Code's Open File and save prompt, are #32770 windows owned by their app's
    // window, which is disabled while they are up — the last three titled 「メモ帳」/「Visual Studio
    // Code」/「Open File」, which the title regex this replaced missed; and Notepad showing error.log,
    // which it took for a dialog, is not disabled. Only windows on screen: a file's properties sheet
    // is owned by a hidden, disabled StubWindow32, which the window list does not hold (it lists visible
    // windows only), and blocks nothing on screen. The dialog itself may be minimised or on another
    // desktop (gate 2 on #801): what is blocked is its owner, on screen.
    //
    // A dialog with no owner (a PowerShell MessageBox) disables nothing the window list can show: such
    // a window counts when it is of the dialog class and its title reads like one (`MODAL_RE`). Not any
    // ownerless window whose title reads like a dialog: that is how Notepad showing error.log was
    // taken for one. A browser tab is never of that class, so its page title cannot raise it.
    const isOwnerlessDialog = (w: (typeof wins)[number]): boolean =>
      w.ownerHwnd == null && w.className === "#32770" && MODAL_RE.test(w.title);
    const hasModal = shown.some((w) => w.isEnabled === false || isOwnerlessDialog(w));

    // ── Semantic level: focusedElement + cursorOverElement ─────────────────
    const fgTitle = fg?.title ?? "";
    const isChromium = CHROMIUM_TITLE_RE.test(fgTitle);

    // `ElementInfo` is hoisted to the top of the file (line 64) so
    // `buildElementInfo*` helpers and the unit test can share the
    // type. The local declaration that used to live here was
    // identical and has been removed.

    let focusedElement: ElementInfo | null = null;
    let cursorOverElement: ElementInfo | null = null;
    const hints: Record<string, unknown> = {};

    // Issue #245 系統②a: surface IME open-status on the focused window so
    // LLMs can detect "IME ON" before `keyboard(action='type')` and avoid
    // the silent-romaji-conversion failure. The IMM bridge returns `false`
    // when the target has no associated IME (ASCII layout / non-IME thread),
    // which matches the user-visible "no IME composition" state, so callers
    // can treat the boolean as a clean ON/OFF signal. The hint is omitted
    // (rather than set to `false`) when the addon predates the IMM bridge
    // — pairs cleanly with `nativeWin32`'s optional surface.
    if (fg && typeof nativeWin32?.win32GetImeOpenStatus === "function") {
      try {
        hints.imeOpen = nativeWin32.win32GetImeOpenStatus(BigInt(fg.hwnd));
      } catch {
        // IMM call failed (rare — e.g. window torn down mid-call). Leave
        // imeOpen unset rather than synthesising a false reading.
      }
    }

    // D2-B-2: try the engine-perception `latest_focus` view first
    // (`view_get_focused` napi binding from PR #96). The view returns
    // null when the slot is poisoned (Codex v9 P2-17), uninitialised,
    // or empty; in any of those cases we fall through to the existing
    // UIA / CDP fallback paths so production behaviour is identical
    // to before whenever the view path is unavailable. The
    // `controlType` field comes pre-stringified from
    // `crate::uia::control_type_name`, so `buildElementInfoFromView`
    // produces an `ElementInfo` shape that's bit-equal to the UIA
    // path's output (verified by the `desktop-state-focus-builder`
    // unit test).
    //
    // `shouldAcceptViewFocus` mirrors the Chromium-foreground Pane
    // filter the UIA branch applies — see the helper's docs and
    // Opus phase-boundary review 2026-04-30 P1-A. Without it, the
    // view-first path would surface the Chrome top-level Pane while
    // the old path would have skipped to CDP `document.activeElement`,
    // breaking bit-equal.
    const viewFocused = tryViewFocus();
    if (viewFocused && shouldAcceptViewFocus(viewFocused, isChromium, fgTitle)) {
      focusedElement = buildElementInfoFromView(viewFocused);
      hints.focusedElementSource = "view";
      // THIS ROAD NEVER CARRIES A VALUE — `buildElementInfoFromView` has no `value` field, because
      // the engine-perception `UiElementRef` does not carry one. So the row names an element and
      // says nothing about its contents, and a caller cannot tell that from an empty field.
      // Measured: 24 of 24 reads carried a value while this hint said `uia`, 0 of 8 while it said
      // `view`, the element's NAME identical in all thirty-two (win2, 2026-09-14, `a4802dd`).
      //
      // Unconditional: the absence is a property of the road, not of this element. WHAT PUTS A
      // CALLER ON THIS ROAD is the predicate three lines up, `shouldAcceptViewFocus` — a sticky
      // latest-focus row whose recorded window title still equals the foreground title read in
      // this call. Measured inside one window with the click point as the only variable: blank
      // space in the same form keeps the UIA road, a different text field moves to this one from
      // then on (win2, `e1daeb4`). Typing into the field you then read keeps the value because
      // editing moves that window's TITLE, not because it moved focus — measured by renaming a
      // window from outside and back, with no input at all (`a23bda2`). A window whose title is
      // fixed KEEPS matching its row, so it tends to stay on this road — but the title is only the
      // third filter: an unnamed control, a Chromium `Pane`, or a view no event has reached leaves
      // this road with the title unchanged, and the value MAY come back. Not will: the UIA branch
      // gates on a name too, so an unnamed control leaves this road and publishes nothing at all;
      // a provider may serve no value; CDP omits an empty or masked one (gate 1). See `_post.ts`, which states
      // the same fact with that hedge; this line used to state it flat (gate 2).
      hints.focusedElementValueAbsent = "view_road_has_no_value";
    }

    if (isChromium) {
      hints.chromiumGuard = true;
      // cursorOverElement is always null for Chromium (no cheap UIA hit-test).
      // focusedElement: view (above) → UIA → CDP document.activeElement.
      let uiaFocusOk = focusedElement !== null;
      if (!uiaFocusOk) {
        try {
          const { focused } = await getFocusedAndPointInfo(cursor.x, cursor.y, false, 1500);
          if (focused?.name && focused.controlType !== "Pane") {
            focusedElement = buildElementInfoFromUia(focused);
            hints.focusedElementSource = "uia";
            uiaFocusOk = true;
          }
        } catch {
          // UIA unavailable — proceed to CDP fallback below
        }
      }
      if (!uiaFocusOk) {
        // CDP fallback
        try {
          const cdpInfo = await evaluateInTab(
            CDP_FOCUSED_ELEMENT_SCRIPT,
            null,
            _defaultPort
          ) as { tag?: string; id?: string; name?: string; value?: string; masked?: boolean; text?: string } | null;
          if (cdpInfo) {
            focusedElement = buildElementInfoFromCdp(cdpInfo);
            hints.focusedElementSource = "cdp";
            // A MASKED FIELD AND A FIELD WITH NOTHING IN IT LEAVE THE SAME HOLE HERE. Measured on
            // Windows: on this road a `type=password` box and a paragraph carrying only a
            // `tabindex` produce identical output, because the script substitutes an empty value
            // for the first and the projection drops an empty one either way (win2, 2026-09-14).
            // The script now says which it did, so the hole has a name.
            if (cdpInfo.masked) hints.focusedElementValueAbsent = "masked_on_this_road";
          }
        } catch {
          hints.cdpUnavailable = true;
        }
      }
    } else {
      // Non-Chromium: view (above) → UIA. `cursorOverElement` always
      // comes from UIA — the view doesn't carry an at-point read.
      const needUiaFocus = focusedElement === null;
      try {
        const { focused, atPoint } = await getFocusedAndPointInfo(cursor.x, cursor.y, true, 2000);
        if (needUiaFocus && focused?.name) {
          focusedElement = buildElementInfoFromUia(focused);
          hints.focusedElementSource = "uia";
        }
        if (atPoint?.name) {
          cursorOverElement = {
            name: atPoint.name,
            type: atPoint.controlType,
            ...(atPoint.automationId ? { automationId: atPoint.automationId } : {}),
          };
        }
      } catch {
        hints.uiaStale = true;
      }
    }

    // pageState
    let pageState: "ready" | "loading" | "dialog" = hasModal ? "dialog" : "ready";
    if (isChromium && !hasModal) {
      try {
        const state = await evaluateInTab("document.readyState", null, _defaultPort);
        if (state !== "complete") pageState = "loading";
      } catch {
        // CDP not connected — leave as "ready"
      }
    }

    // ── Phase 4 optional response-field expansion ─────────────────────────
    // Only the requested fields are computed — keeps the cheap baseline cost
    // for unflagged callers.
    const extra: Record<string, unknown> = {};

    if (args.includeCursor) {
      // Look up which monitor contains the cursor for richer context than the
      // bare cursorPos {x,y} that's always returned.
      const monitors = enumMonitors();
      const containing = monitors.find(
        (m) =>
          cursor.x >= m.bounds.x &&
          cursor.x < m.bounds.x + m.bounds.width &&
          cursor.y >= m.bounds.y &&
          cursor.y < m.bounds.y + m.bounds.height,
      );
      extra.cursor = {
        x: cursor.x,
        y: cursor.y,
        monitorId: containing?.id,
      };
    }

    if (args.includeScreen) {
      const monitors = enumMonitors();
      extra.screen = {
        virtualScreen: getVirtualScreen(),
        displays: monitors.map((m) => ({
          id: m.id,
          primary: m.primary,
          bounds: m.bounds,
          workArea: m.workArea,
          dpi: m.dpi,
          scale: `${m.scale}%`,
        })),
        displayCount: monitors.length,
        primaryIndex: monitors.findIndex((m) => m.primary),
      };
    }

    // Phase 4: includeDocument honours an explicit tabId even when the
    // foreground window is not Chromium — the legacy get_document_state took
    // (port, tabId) and never consulted foreground state, so privatizing it
    // without preserving that capability would regress workflows that inspect
    // a background tab. Only fall back to the foreground/CDP path when no
    // tabId was provided. (Codex PR #41 P1.)
    if (args.includeDocument) {
      const tabExplicit = args.tabId !== undefined && args.tabId !== "";
      if (tabExplicit || isChromium) {
        try {
          const expression = DOCUMENT_STATE_JS;
          // The tab's own port when none is given (gate 2 on #776, llm22 F13).
          extra.document = await evaluateInTab(expression, args.tabId ?? null, args.port ?? (tabExplicit ? portForTab(args.tabId) : _defaultPort));
        } catch (err) {
          // Silently omit on CDP failure (no port / tab not found) — caller can
          // diagnose via browser_open or fall through to screenshot/desktop_discover.
          hints.documentUnavailable = err instanceof Error ? err.message.slice(0, 120) : "cdp_error";
        }
      } else {
        // includeDocument requested but foreground is non-Chromium and no
        // tabId was supplied — surface the precondition so the caller can
        // either open a tab or pass tabId explicitly.
        hints.documentUnavailable = "non-chromium foreground; pass tabId to inspect a specific tab";
      }
    }

    // ADR-017 — session-aware desktop_state. The native session bindings
    // are #[cfg(windows)]-gated; on a non-Windows host (or an older `.node`
    // build without the ADR-017 surface) `buildSessionContext` returns null
    // and we surface a hint per ADR-017 R3 so the LLM knows the field is
    // absent for a structural reason, not a transient failure.
    if (args.includeSessionContext) {
      const ctx = buildSessionContext();
      if (ctx) {
        extra.sessionContext = ctx;
      } else {
        extra.sessionContext = null;
        hints.sessionContextUnavailable =
          process.platform === "win32"
            ? "addon-out-of-date"
            : "non-windows-host";
      }
    }

    return ok({
      focusedWindow,
      cursorPos: { x: cursor.x, y: cursor.y },
      cursorOverWindow,
      focusedElement,
      cursorOverElement,
      hasModal,
      pageState,
      attention,
      visibleWindows: shown.length,
      ...extra,
      ...(Object.keys(hints).length > 0 ? { hints } : {}),
    });
  } catch (err) {
    return failWith(err, "desktop_state");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// get_history — recent action posts ring buffer
// ─────────────────────────────────────────────────────────────────────────────

export const getHistoryHandler = async ({ n }: { n: number }): Promise<ToolResult> => {
  try {
    const items = getHistorySnapshot(n);
    // D-5a: include 3 most recent target keys (not bloating with full events — v3 §10.6)
    const recentTargetKeys = listRecentTargetKeys(3);
    return ok({ count: items.length, actions: items, ...(recentTargetKeys.length > 0 && { recentTargetKeys }) });
  } catch (err) {
    return failWith(err, "get_history");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// get_document_state — Chrome via CDP
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The page's state for desktop_state includeDocument and get_document_state. `scroll` is the document's, as before.
 * `pageScroll` is added when the content at the window's centre scrolls in a box that is the page by PAGE_FRAME_JS's
 * rule (the same as pageRatio's, #1064): body, or an app shell such as #app{overflow:auto}, across open shadow roots.
 * An overflow:hidden box not scrolled yet, which a person cannot scroll, is not offered (internal #439). `box` is a
 * label ('body', '#id', or the tag name), `y` / `maxY` the box's scrollTop and room in its own units. Only the content
 * at the centre is looked at: a split layout whose centre is a pane that does not scroll gets no pageScroll.
 *
 * MEASURED on main 93778d5b (mac): a page whose body or #app{overflow:auto} was scrolled 2000 of 5531px answered
 * scroll y 0, maxY 0, with nothing else to say where the page was.
 *
 * pageScroll's document members are read through Document.prototype, as PAGE_FRAME_JS does (a named element stands in
 * otherwise); scroll / title / readyState read them as before.
 */
const DOCUMENT_STATE_JS = `(function() {
  const scroll = { x: window.scrollX, y: window.scrollY, maxY: Math.max(0, document.documentElement.scrollHeight - window.innerHeight) };
  let pageScroll;
  try {
    ${PAGE_FRAME_JS}
    const D = Document.prototype;
    const cx = Math.floor(window.innerWidth / 2), cy = Math.floor(window.innerHeight / 2);
    const hits = D.elementsFromPoint.call(document, cx, cy).slice(0, 20);
    // Into open shadow roots, whose hits the document retargets to the host (a Lit app shell), as coversAt does.
    const gSR = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot').get;
    for (let i = 0; i < hits.length && hits.length < 60; i++) {
      const sr = gSR.call(hits[i]);
      if (sr && sr.elementsFromPoint) for (const h of sr.elementsFromPoint(cx, cy).slice(0, 20)) if (hits.indexOf(h) < 0) hits.push(h);
    }
    // Of the hits at the centre (a portal backdrop over an app shell is the shell's sibling), the box with the most room
    // in window pixels, as the walk ranks them (codex on #1065: a scaled modal does not outrank the shell by layout px).
    let best = null;
    for (const h of hits) {
      const f = __pageFrame(h, true);
      if (f.box && (!best || f.rank > best.rank)) best = f;
    }
    if (best) {
      const n = best.box, body = Object.getOwnPropertyDescriptor(D, 'body').get.call(document);
      const id = Object.getOwnPropertyDescriptor(Element.prototype, 'id').get.call(n);
      const tag = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName').get.call(n).toLowerCase();
      pageScroll = { box: n === body ? 'body' : id ? '#' + CSS.escape(id) : tag, y: best.y, maxY: best.maxY };
    }
  } catch (_) { pageScroll = undefined; }
  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    selection: (window.getSelection && String(window.getSelection())) || "",
    scroll,
    ...(pageScroll ? { pageScroll } : {}),
    viewport: { w: window.innerWidth, h: window.innerHeight },
  };
})()`;

// ─────────────────────────────────────────────────────────────────────────────

export const getDocumentStateHandler = async ({ port, tabId }: { port: number; tabId?: string }): Promise<ToolResult> => {
  try {
    const r = await evaluateInTab(DOCUMENT_STATE_JS, tabId ?? null, port);
    return ok(r);
  } catch (err) {
    return failWith(err, "get_document_state");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Registration
// ─────────────────────────────────────────────────────────────────────────────

// PR #112 Round 1 P1 fix (Codex + Opus): wrap once at module scope so
// `server.tool` registration AND `run_macro` dispatcher (`./macro.ts`)
// share the SAME wrapped handler + schema. Without this, macro 経路は
// `desktopStateSchema` を直接 z.object(...) で parse して include を
// strip するので per-call `include:["envelope"]` は機能不能 (Opus P1-1)。
//
// `fetchMeta` reads L1 event wallclock + view-poisoned signal via the
// `viewGetFocusedWithWallclock()` napi binding (S3-2). Defensive paths:
// - napi surface missing (non-Windows / native build absent): return
//   `(false, null)` → `buildEnvelope` falls back to `Date.now()` +
//   `confidence: degraded` so LLM clients detect approximation.
// - napi call throws: same fallback path (try/catch).
const fetchEnvelopeMeta = async () => {
  if (
    nativeViewFocus &&
    typeof nativeViewFocus.viewGetFocusedWithWallclock === "function"
  ) {
    try {
      const meta = nativeViewFocus.viewGetFocusedWithWallclock();
      // `latestEventWallclockMs` is napi-rs `Option<u64>` and may be
      // **omitted** (key absent) when no event observed yet — NOT just
      // `=== null`. `meta.latestEventWallclockMs != null` covers both
      // `undefined` (omission) and a hypothetical future explicit `null`
      // (PR #108 same-pattern guard, memory `feedback_napi_default_export.md`).
      return {
        viewPoisoned: meta.viewPoisoned,
        asOfWallclockMs:
          meta.latestEventWallclockMs != null
            ? Number(meta.latestEventWallclockMs)
            : null,
      };
    } catch {
      // Napi call failed at runtime: degrade to Date.now() fallback
      // + confidence: degraded so LLM clients can detect.
      return { viewPoisoned: true, asOfWallclockMs: null };
    }
  }
  return { viewPoisoned: false, asOfWallclockMs: null };
};

/**
 * `desktop_state` registration schema with `include?: string[]` injected
 * (PR #112 Round 1 P1 fix). Tool source files don't declare `include`
 * themselves (ADR-010 §1.5 spirit) — the L5 wrapper helper owns both
 * schema injection and runtime peek+strip.
 *
 * Used by:
 * - `registerDesktopStateTools` (this file)
 * - `./macro.ts` `TOOL_REGISTRY.desktop_state` (so `run_macro` dispatcher
 *   sees the same schema and `include` survives its `z.object(...).parse()`)
 */
export const desktopStateRegistrationSchema = withEnvelopeIncludeSchema(desktopStateSchema);

/**
 * S5 caused_by + based_on projector for `desktop_state` (sub-plan §2.5
 * production wiring). Triggered only when `include=["causal"]` opt-in.
 *
 * Sentinel guard runtime path (Round 3 P1 Opus + Codex 重複 fix): when
 * `getSessionId` returns `"multi:disabled"` (multi-LLM-client detected),
 * immediately return `undefined` — cross-session caused_by leak prevented
 * before history buffer lookup.
 *
 * ViewSnapshot build:
 *   - focus = `viewGetFocused()` (S3-2 既存) → name + hwnd
 *   - dirtyRectsByMonitor = `viewGetDirtyRects(monitor_index)` per known
 *     monitor (S2 既存); single-monitor-only fallback when monitor enum
 *     unavailable (best-effort)
 *   - latestEventId = `l1GetCaptureStats().eventIdHighWater` (既存 OQ #5
 *     resolve、新 binding 不要)
 *   - queryWallclockMs = `Date.now()` at projector invocation
 */
/**
 * `desktop_state` causedByProjector — delegating fn to
 * `genericQueryCausedByProjector` (ADR-011 A-1 land 後の backward compat
 * 維持、`_envelope.ts` extract に伴い 4-axis ViewSnapshot 構築ロジック
 * を共通 projector に集約)。
 *
 * Tool-specific enrichment (e.g. desktop_state 固有の focus/cursor 詳細
 * を causal projection に追加する case) が将来必要になったら、本 fn
 * 内で `genericQueryCausedByProjector` の結果を post-process する形で
 * 拡張可能 (ADR-011 plan §8 OQ #4 carry-over)。現時点では generic と
 * 完全同一挙動 (bit-equal sync sweep、plan §4.1.5)。
 */
const desktopStateCausedByProjector = async (
  args: unknown,
  sessionId: string,
): Promise<{ causedBy?: CausedByShape; basedOn?: BasedOnShape; forceDegraded?: boolean } | undefined> => {
  return await genericQueryCausedByProjector(args, sessionId);
};

/**
 * S5 sessionId resolver for `desktop_state` (sub-plan §1.1 E-2 + §2.5).
 *
 * **ADR-011 A-2 finalize**: A-1 で導入した stub
 * (`getMcpTransportSessionId` / `_isSingleSessionPrototype`) を
 * `_session-context.ts` の AsyncLocalStorage 経路に delegate 統合 (plan
 * §4.2.4 unification)。stub 置換が透過のため `desktopStateGetSessionId`
 * の name + 戻り値 contract は不変、A-1 で配線済の 9 query tool は
 * regression なし。
 *
 * 挙動 (ADR-011 plan §3.2 識別子フロー):
 *   - SDK の `RequestHandlerExtra.sessionId` (ALS 注入) 定義あり →
 *     transportSessionId として返す (multi-session transport の
 *     per-request 識別子、HTTP StreamableHTTP 等)
 *   - prototype gate (env mode + ALS 検出) で multi-session detect →
 *     `"multi:disabled"` sentinel (cross-session causal trail leak 防止)
 *   - default → `"default"` (single-LLM-client prototype、stdio default)
 *
 * Test seam `_setSingleSessionPrototypeForTest` /
 * `_resetSingleSessionPrototypeForTest` は backward compat alias として
 * 保持 — 内部で共有 `_setSingleSessionPinForTest` に forward する
 * (plan §4.2.4 unification + 既存 21 unit test の rewrites 不要)。
 */
export const desktopStateGetSessionId = (_args: unknown): string => {
  const transportSessionId = getMcpTransportSessionIdFromContext();
  if (transportSessionId !== undefined) return transportSessionId;
  if (!isSingleSessionPrototype()) {
    return "multi:disabled";
  }
  return "default";
};

/** @internal Test-only — backward-compat alias for A-1 callers. Forwards
 *  to the shared `_session-context.ts` test seam (plan §4.2.4 unification).
 *  Existing 21 unit tests using this exact name continue to work without rewrites. */
export function _setSingleSessionPrototypeForTest(value: boolean): void {
  _setSingleSessionPinForTest(value);
}

/** @internal Test-only — same forwarding pattern. */
export function _resetSingleSessionPrototypeForTest(): void {
  _resetSingleSessionPinForTest();
}

/**
 * Envelope-aware `desktop_state` handler. Wraps `desktopStateHandler`
 * with `makeQueryWrapper` (S4 query-axis wrapper extended for S5 with
 * `include=["causal"]` opt-in causedByProjector). Used by both
 * `server.tool` and `run_macro` registration sites (PR #112 Opus P1-1).
 *
 * S5 wiring (sub-plan §2.5):
 *   - `getSessionId` resolves transport session → `"default"` fallback or
 *     `"multi:disabled"` sentinel (sub-plan §1.1 E-2)
 *   - `causedByProjector` builds ViewSnapshot from existing napi bindings
 *     (no new binding per OQ #5 resolve), invokes `buildCausedBy` +
 *     `buildBasedOn` in parallel, returns `{ causedBy, basedOn }` (or
 *     `undefined` on sentinel guard)
 *   - When `include` does NOT contain `"causal"`, the projector is not
 *     invoked — existing raw client compat default opt-out (sub-plan §3.6
 *     G5-S5-7)
 */
export const desktopStateRegistrationHandler = makeQueryWrapper(
  desktopStateHandler as (args: Record<string, unknown>) => Promise<ToolResult>,
  "desktop_state",
  {
    fetchMeta: fetchEnvelopeMeta,
    getSessionId: desktopStateGetSessionId,
    causedByProjector: desktopStateCausedByProjector,
  }
);

/**
 * ADR-017 — `include: ['sessionContext']` ↔ `includeSessionContext: true`
 * translation shim. The envelope wrapper (`makeEnvelopeAware`) strips
 * `include` before it reaches `desktopStateHandler`, which is the correct
 * behaviour for the envelope/raw/causal/memory keywords it owns. But
 * ADR-017 specifies the `sessionContext` keyword on the same array as the
 * advertised API surface, so we peek `args.include` BEFORE the envelope
 * wrapper sees it and translate the keyword into the boolean schema field
 * the handler already understands. Both forms remain valid and produce the
 * same `sessionContext` block.
 *
 * The shim leaves `args.include` itself untouched so the envelope wrapper
 * can still resolve envelope opt-in / raw override against it.
 */
export const desktopStateRegistrationHandlerWithIncludeRoute = (
  rawArgs: Record<string, unknown>,
): ReturnType<typeof desktopStateRegistrationHandler> => {
  const include = rawArgs.include;
  const wantsSessionContext =
    rawArgs.includeSessionContext === true ||
    (Array.isArray(include) && include.includes("sessionContext"));
  return desktopStateRegistrationHandler({
    ...rawArgs,
    includeSessionContext: wantsSessionContext,
  });
};

export function registerDesktopStateTools(server: McpServer): void {
  // PR #112 Round 1 P1 (Codex + Opus + user review): pass the module-scope
  // `desktopStateRegistrationSchema` (`include` injected via
  // `withEnvelopeIncludeSchema`) and `desktopStateRegistrationHandler`
  // (envelope-aware wrapper) so `run_macro` dispatcher reuses the SAME
  // wrapped instances (Opus P1-1 同型 strip risk for macro path).
  // (Comments were kept outside the call for the stub-catalog generator's source parser; it
  // now reads tools/list, internal #252, so that constraint is gone.)
  server.tool(
    "desktop_state",
    buildDesc({
      purpose:
        "Read-only observation of the current desktop state. Returns focused window/element, modal flag, attention signal from Auto Perception. " +
        "Phase 4 absorbs former get_active_window / get_cursor_position / get_screen_info / get_document_state via include* flags.",
      details:
        "Always returns: focusedWindow (title, hwnd, processName), focusedElement (name, type, value, automationId), cursorPos {x,y}, cursorOverElement (name, type), cursorOverWindow, hasModal (boolean), pageState ('ready'|'loading'|'dialog'), attention, visibleWindows (windows on screen: not minimised, not on another virtual desktop). " +
        "Optional fields (default off): " +
        "includeCursor:true → cursor {x,y,monitorId} (richer than cursorPos). " +
        "includeScreen:true → screen {virtualScreen, displays[], displayCount, primaryIndex}. " +
        "includeDocument:true → document {url, title, readyState, selection, scroll, pageScroll? {box, y, maxY} when body or an app shell scrolls the page instead of the document, viewport} via CDP (silently omitted on non-Chromium foreground). " +
        "includeSessionContext:true (or include:['sessionContext']) → sessionContext {origin, consoleSessionId, sessionLabel, sessionState, ownWinStation} for Terminal Services session classification (ADR-017, observability-only). " +
        "Chromium: cursorOverElement is null (UIA sparse); focusedElement may fall back to CDP document.activeElement; hints.focusedElementSource reports which path produced the row ('view' = engine-perception latest_focus, 'uia' = direct UIA query, 'cdp' = document.activeElement). " +
        "Does NOT enumerate descendants — use desktop_discover for actionable entity list and window list.",
      prefer:
        "Use after each action to confirm state. Cheapest observation tool — cheaper than any screenshot. " +
        "attention='ok' means safe to proceed; other values require recovery (see suggest[]). " +
        "Set include* flags only when you need the extra data (each adds one syscall or CDP round-trip).",
      // WHERE THE LOCKER'S PROMISE STOPS, said in the place it stops. `key_locker` now
      // says its promise covers what the locker holds and not every password on the
      // machine; this is the behaviour that makes that necessary, and its description
      // advertised `focusedElement (… value …)` while saying nothing about what a
      // credential field puts there. A reader who took the hint seriously and came
      // looking would have found nothing and concluded the exposure was elsewhere
      // (gate 2 on `1c22b3e`, 2026-09-13).
      //
      // THE TWO ROADS ARE NOT THE SAME AND THE CAVEAT MAY NOT SAY THEY ARE. The first
      // version of this sentence read "a masked field comes back without it" —
      // categorical, and true of only one of them. On the CDP road it is enforced and
      // tested: `__isMasked` in `_element-name-js.ts`, pinned by
      // `never-hand-back-a-password.test.ts`. On the UIA road nothing checks:
      // `src/uia/focus.rs` calls `vp.CurrentValue()` on the focused element with no
      // `IsPassword` or control-type gate, so the value is whatever the provider serves.
      // A WinForms `UseSystemPasswordChar` box returns nothing — measured, one
      // mechanism — but a WPF `PasswordBox` or a Qt / Java / Electron provider that does
      // serve `ValuePattern` for a masked control would put plaintext here, and a caller
      // who read the categorical version had been told that cannot happen.
      //
      // That is the same over-generalised promise this change removes from `key_locker`,
      // re-introduced one sentence over on the half nothing enforces (gate 2 on
      // `1f42968`, 2026-09-13). A trailing hedge does not undo a flat leading assertion,
      // so the assertion is gone instead.
      //
      // `IsPassword` is also not the gate anyone would reach for: it comes back False
      // for a genuinely masked WinForms box, so a guard written against it skips nothing.
      //
      // WHICH LEAVES AN ASYMMETRY THIS TOOL CANNOT CLOSE, and the caveat says so rather than
      // implying it. On the CDP road a masked field is named — `hints.focusedElementValueAbsent`
      // is `masked_on_this_road`, because the script that dropped the value reports that it did.
      // On the UIA road the same field arrives as mask characters, one per character of the
      // secret, and NOTHING HERE CAN TELL: `IsPassword` is False, and deciding it from the string
      // (all one repeated glyph?) would be a guess dressed as a fact — the shape four review
      // rounds punished this week. So the sentence warns the caller instead of the code
      // pretending to know. A machine-readable form waits for a check that can actually establish
      // masking on that road; filed, not faked.
      //
      // AND THE HINT'S ABSENCE IS NOT A VERDICT EITHER. The first version of the sentence ended
      // "No hint means the field itself had nothing" — categorical, and false on the UIA road,
      // where a masked WinForms box serves nothing and no hint is set (gate on `93c5f41`, P1).
      // That is the third time on this branch family that a flat claim had to be taken back to a
      // scoped one, always in the direction of saying more than the code establishes. The absence
      // of a reason now means only what it can mean: nothing was DROPPED by the road that
      // answered.
      //
      // AND THE OTHER HALF, WHICH THE FIRST VERSION OF THIS CAVEAT LEFT OUT. "Do not rely on it
      // being absent" says nothing about relying on it being PRESENT, and the value is not always
      // there: `focusedElement` is preferred from the perception view (`buildElementInfoFromView`),
      // and that shape has no `value` field at all. The invariant is about THAT road and no other:
      // the CDP read carries a value too (`CDP_FOCUSED_ELEMENT_SCRIPT` returns `el.value` for an
      // unmasked element, and `buildElementInfoFromCdp` keeps a non-empty one), so what is true is
      // that the VIEW road can never carry one — not that only UIA can (gate on `05f31f6`).
      //
      // MEASURED, all three roads, one focused field at a time (win2, 2026-09-14, `8765f8c`):
      //
      //   road   plain field                     `type=password` field
      //   uia    the value, 12 of 12 characters  12 bullets — i.e. the secret's LENGTH
      //   cdp    the value, 12 of 12 characters  no value at all
      //   view   (0 of 8, no value ever)         —
      //
      // So the masking sentence above is road-dependent in a way worth saying here even though the
      // shipped string stays short: the CDP rule withholds, and the UIA road hands back a row whose
      // length is the secret's. Anyone tightening this caveat should know that "masked fields are
      // withheld" is true of exactly one of the two roads that can carry a value.
      //
      // Getting there cost four rounds on the measuring side, and two of them are worth carrying:
      // Chrome's renderer accessibility makes UIA answer for every field, so the CDP branch is
      // never reached while it is on — `--disable-renderer-accessibility` is the condition that
      // branch is written for, not a trick to reach it. And the CDP fallback here asks
      // `_defaultPort`, not the port the caller connected `browser_open` with: on any other port
      // this road is simply absent (`hints.cdpUnavailable`), which is filed as its own item.
      // Measured on Windows 2026-09-14 (win2, `dev/pr639-post-value-named-window` `a4802dd`): with
      // the same element focused, 24 of 24 reads answered with a value while
      // `hints.focusedElementSource` was `uia`, and 0 of 8 did while it was `view` — the element's
      // NAME identical in every one of them, so a caller cannot tell "this road carries no values"
      // from "the field is empty". `hints.focusedElementSource` is the only thing that separates
      // the two, so the caveat says to read it.
      //
      // WHEN THE VIEW WINS is a predicate, not an event — `shouldAcceptViewFocus` (:317): a
      // latest-focus row with a name, not a Chromium `Pane`, and a recorded window title EXACTLY
      // equal to the foreground title enumerated in the same call — with one equal case refused,
      // because an empty `fgTitle` is rejected before the comparison and the UIA handler writes an
      // empty `window_title` for `hwnd == 0`. The row is global and NO FOCUS
      // EVENT clears it (a dropped focus is skipped, not written); what does clear it — a view
      // that no event has reached yet, a failed handler registration, a poison-eviction respawn —
      // all falls through to the UIA road, and on a Chromium foreground onward to CDP. Either CAN
      // carry a value; only THIS road never does, which is the distinction `05f31f6` drew 30 lines
      // up and this sentence had quietly undone (gate 2). "Can", because both of those roads have
      // their own ways of answering without one. So the road moves
      // with no focus change at all, in BOTH directions: a window that renames itself out of the
      // equality leaves this road and the value appears (Notepad's `*`), and a foreground whose
      // title matches its recorded row again arrives here and the value disappears.
      //
      // Measured inside one window with the click point as the only variable: blank space in the
      // form keeps the UIA road, a different text field moves to the view road from then on (win2,
      // `e1daeb4`); acting on another window moves it too, and so does invoking a button on one,
      // which writes nothing (`3859672`). And the arm that looked like typing was measured in both
      // directions (win2, `a23bda2`): renaming a window from OUTSIDE, with no keystroke and no
      // focus move, takes it off this road and puts the value back; renaming it to its old title
      // puts it back on. Typing was never the cause — a title that MOVES when you edit is.
      //
      // THREE EARLIER FORMS OF THIS SENTENCE WERE WRONG, all wider than the evidence and all in
      // the same direction — "after this server writes", "after acting on another window", "when
      // the focused element changes". The habit they share is naming the most visible change in a
      // round that moved more than one thing; this form is read off the predicate instead.
      caveats:
        "Cannot detect non-UIA elements (custom-drawn UIs, game overlays). hasModal: a window on screen is disabled — what a Save As, a save prompt or an Open File does to the window it blocks, whatever either is titled — or a standard dialog with no owner (a message box) has a title that reads like one (Error, 確認 …). Not seen: a modal an app draws inside its own window, a modal that disables no window on screen (its owner hidden, or a framework that blocks input without disabling it), and browser alert/confirm dialogs. An app that disables its own window while busy reads as a modal. " +
        "includeDocument requires browser_open (CDP active); silently omitted otherwise with hints.documentUnavailable. " +
        "focusedElement.value is the focused field's current text, so a plain credential field's value comes back like any other. Masked fields are withheld on the CDP road by rule; on the UIA road the value is whatever the provider serves and nothing here checks for a masked control — a masked field can arrive as mask characters, one per character of the secret, which nothing here distinguishes from its real value. It is also not always present, and hints.focusedElementValueAbsent says why when it is not: 'view_road_has_no_value' (the perception view is preferred and carries no values at all) or 'masked_on_this_road' (the CDP read dropped a masked field). No hint means nothing was dropped on the road that answered — on the UIA road an absent value can still be a field whose provider will not serve one.",
    }),
    desktopStateRegistrationSchema,
    desktopStateRegistrationHandlerWithIncludeRoute as typeof desktopStateHandler
  );

  // Phase 4: get_history / get_document_state privatized — handlers retained
  // as internal exports. get_history is debug-only; get_document_state is now
  // reachable via desktop_state({includeDocument:true}).
  // (memory: feedback_disable_via_entry_block.md)
}
