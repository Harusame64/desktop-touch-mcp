import { foldConfusable, wholeLabelMatch, nearLabelMatch } from "./_text-match.js";
import { randomUUID } from "node:crypto";
import type { Rect, UiEntityCandidate } from "../engine/vision-gpu/types.js";
import type {
  UiEntity,
  EntityLease,
  LeaseValidationResult,
} from "../engine/world-graph/types.js";
import { computeLeaseTtlMs, computeSoftExpiresAtMs } from "../engine/world-graph/lease-ttl-policy.js";
import { resolveCandidates } from "../engine/world-graph/resolver.js";
import {
  SessionRegistry,
  parseTargetHwnd,
  type TargetSpec,
  type ExecutorFn,
} from "../engine/world-graph/session-registry.js";
import type { CandidateIngress, ProviderFreshness, ProviderResult } from "../engine/world-graph/candidate-ingress.js";
import { createDesktopExecutor, type ExecutorDeps } from "./desktop-executor.js";
import { probeAim } from "../engine/aim-probe.js";
import { toAim, readWindowIdentityFields, homingCorrectionForSources, observedHwndOfOrigin, type Aim } from "../engine/aim.js";
import { resolveWindowTarget, findPlainTopLevelWindowByTitle } from "./_resolve-window.js";
import type { WindowBlockAnswer, SnapshotWindowAnswer, StaleRereadAnswer, TouchAction, TouchInput, TouchResult, ViewportVerdict } from "../engine/world-graph/guarded-touch.js";
import { deriveViewConstraints, type ViewConstraints, type EntityCapabilities } from "./desktop-constraints.js";
import { UIA_BLIND_WARNINGS } from "./desktop-providers/compose-providers.js";
import { deriveEntityCapabilities } from "./desktop-capabilities.js";
import { bakeEntityCapabilities } from "../capabilities/registry.js";
import { isUiaCacheStale } from "../engine/identity-tracker.js";
import type { AttentionState } from "../engine/perception/types.js";


/**
 * Whether a desktop_discover `query` (lowercased) matches an entity: its label, or for a Word page body the lines
 * visible on it (internal #217 part 2). A label with its row's words added (labelContext) is matched by the control's
 * own name: a query for a row's name ("Beta") does not return that row's "Delete" (internal #420, /code-review on #1026).
 */
export function entityMatchesQuery(e: UiEntity, q: string): boolean {
  // The added words are joined with " — ", or with a space when the label already holds " — " (browser-provider.ts:
  // "Save — draft (1 of 2)"); strip either (/code-review on #1052: "1 of 2" matched that one).
  const ctx = e.labelContext;
  const own = ctx && e.label?.endsWith(` — ${ctx}`) ? e.label.slice(0, -(ctx.length + 3))
    : ctx && e.label?.endsWith(` ${ctx}`) ? e.label.slice(0, -(ctx.length + 1))
    : e.label;
  return !!(own?.toLowerCase().includes(q) || e.locator?.uia?.visibleText?.toLowerCase().includes(q));
}

/** Whether the entity was read by OCR (this read, or a replay of one). */
function isOcrEntity(e: UiEntity): boolean {
  return e.sources.some((s) => s === "ocr" || s === "visual_gpu");
}

/**
 * A label read by OCR, matched more loosely than mouse_click({text}) clicks (public #1087): a substring after folding
 * width, case, spaces, dashes, and the OCR's o/0, l/1/i and ー/・, so "S t a r t" and "Ｓｔａｒｔ" are found by "Start"
 * and "St0p" by "Stop". Listing only: the caller picks from the list and acts by lease, so a looser match here clicks
 * nothing on its own. mouse_click({text}) still needs the whole label as written and never matches through look-alike
 * letters or a Japanese access key (it lists those as near).
 */
export function ocrLabelMatchesQuery(e: UiEntity, query: string): boolean {
  if (!isOcrEntity(e) || !e.label) return false;
  const q = foldConfusable(query);
  if (q === "") return false;
  // A label mouse_click({text}) lists as near, a Japanese access key set aside ("開く(O)..." for "開く...": the key
  // sits inside it, so a substring test misses it), is listed too (/code-review on #1095).
  return foldConfusable(e.label).includes(q) || wholeLabelMatch(e.label, query) !== null || nearLabelMatch(e.label, query);
}

/**
 * 0: a label that is the query as a whole (an OCR label folded, any other by case); 0.5: a label (any source: a UIA
 * menu item carries "(H)" too) that is it once a Japanese access key is set aside ("ヘルプ(H)"), after the labels as written — mouse_click({text}) clicks only those
 * and lists this one as near (#1095); 1: an OCR label equal but for the OCR's misreads ("Mall" for "Mail"), after every exact
 * match from any source (/code-review on #1088); 2: the rest.
 */
export function ocrMatchRank(e: UiEntity, query: string): number {
  if (!e.label) return 2;
  if (!isOcrEntity(e)) {
    if (e.label.toLowerCase() === query.toLowerCase()) return 0;
    return wholeLabelMatch(e.label, query) === "key" ? 0.5 : 2;
  }
  // The same whole-label rule as mouse_click({text}), a Japanese access key set aside ("ヘルプ(H)": internal #452).
  const whole = wholeLabelMatch(e.label, query);
  if (whole === "exact") return 0;
  if (whole === "key") return 0.5;
  if (nearLabelMatch(e.label, query)) return 1;
  return 2;
}

export type { ViewConstraints, EntityCapabilities };

// ── Input / Output types ──────────────────────────────────────────────────────

export interface DesktopSeeInput {
  target?: TargetSpec;
  view?: "action" | "explore" | "debug";
  query?: string;
  maxEntities?: number;
  debug?: boolean;
}

/** Entity as returned to the LLM. Raw coordinates absent unless debug=true or view="debug". */
export interface EntityView {
  entityId: string;
  label?: string;
  /** internal #293 — the label is the text beside a field whose own name is empty, not its name. */
  labelInferred?: true;
  role: string;
  confidence: number;
  sources: string[];
  /**
   * ADR-036 (internal #158) — `observed`: a lane looked at the window and saw it in the read that
   * produced these entities. That read is this call only when `freshness.from` is `read`; on a cache
   * hit it is the earlier read the cache holds (gate 2 — the first wording said "during this call",
   * which a cache hit made false). `stale`: it was handed back from an earlier observation without
   * looking, and may no longer be on screen. Absent: the source did not say. The spec's
   * `Fluent.status` words.
   */
  status?: "observed" | "stale";
  /**
   * When that observation was captured (Unix ms, `Date.now()` clock). Stamped by the lane when it
   * built the candidate, so for a candidate of this read it is AFTER `freshness.observedAtMs` (when
   * the read STARTED), by as much as the lanes before it took: win2 measured about 8.7 s for the OCR
   * lane on 2026-09-23, on a machine whose UIA read took about 8 s (the first wording said "a few ms",
   * which held only where UIA is fast). A `stale` entity carries the older read's date. Absent when
   * it has no usable date.
   */
  observedAtMs?: number;
  primaryAction: string;
  lease: EntityLease;
  rect?: { x: number; y: number; width: number; height: number };
  /**
   * Optional negative capability hints for this entity.
   * Advisory — touch may still succeed or fail irrespective of these hints.
   * Phase 1: type present; values populated in future batches.
   */
  capabilities?: EntityCapabilities;
}

/**
 * Phase 4 (Codex PR #41 round 5 P1): a top-level windows enumeration so the
 * legacy `get_windows` workflow — title-collision disambiguation, hwnd-targeted
 * screenshot / mouse / window_dock — has a public replacement after
 * privatization. CHANGELOG / README advertise this as `desktop_discover.windows[]`.
 *
 * Synchronous-only fields by design: virtual-desktop membership (was
 * `isOnCurrentDesktop` on the legacy `get_windows`) requires an async PowerShell
 * call and would force `see()` to return a Promise of windows. That is not
 * worth the cost for the hwnd workflow this field set primarily serves; the
 * legacy `getWindowsHandler` is still exported as an internal helper for
 * callers that need the full async shape.
 */
export interface DesktopWindowMeta {
  /** Z-order ranking; 0 is frontmost. */
  zOrder: number;
  title: string;
  /** String to dodge 64-bit precision loss when round-tripped through JSON. */
  hwnd: string;
  region: { x: number; y: number; width: number; height: number };
  isActive: boolean;
  isMinimized: boolean;
  isMaximized: boolean;
  /** Best-effort process name (e.g. "chrome.exe"). May be absent on lookup failure. */
  processName?: string;
  /**
   * Internal #247 — present (true) only when DWM hides the window: on another virtual desktop, or a
   * packaged app's window while it is not shown. Such a window can still be running.
   */
  isCloaked?: true;
  /**
   * Internal #247 — present (true) only when the window is hidden and the OS has frozen its process
   * (a packaged app suspended while not shown). It reads nothing through UI Automation, and a
   * capture of it shows its last frame, not its contents now.
   */
  isFrozen?: true;
}

export interface DesktopSeeOutput {
  viewId: string;
  target: { title: string; generation: string };
  entities: EntityView[];
  /**
   * Phase 4: top-level visible windows (Z-order, title, hwnd, region, isActive,
   * processName). Replaces the legacy `get_windows` tool — the entity list
   * (`entities[]`) is targeted at one window/tab; this list lets callers
   * enumerate every candidate window before drilling in.
   */
  windows: DesktopWindowMeta[];
  /** Non-fatal warnings (e.g. provider unavailable, partial results). */
  warnings?: string[];
  /**
   * llm22 F11 — present when the list was cut at its limit (`maxEntities`; 20 by default, 50 with
   * `view:'explore'`): how many it shows and how many the read found. `warnings[]` says
   * `entities_capped` too.
   */
  entitiesCapped?: { shown: number; total: number };
  /**
   * Structured view-level constraints derived from warnings[], and from the call itself: a `query`
   * that matched nothing read sets `query` (internal #211). Absent when neither signalled one.
   * Use these to decide fallback strategy without parsing warnings[] strings.
   * entityZeroReason explains why entities.length === 0 when set.
   */
  constraints?: ViewConstraints;
  /**
   * Soft-expiry advisory (no-compromise lease A): if the LLM is still
   * deciding past this absolute timestamp, it should refresh via
   * desktop_discover even though the leases are still technically valid.
   * Positioned at 60% of the lease TTL window. The hard `expiresAtMs` on
   * each entity's lease remains the only correctness wall.
   */
  softExpiresAtMs: number;
  /**
   * Issue #295 carry-over — freshness signal for the actionable entities
   * surface, mirroring `desktop_state.attention`. Set to `'stale'` when the
   * UIA cache for the resolved target HWND has fully expired
   * (`isUiaCacheStale`) so the LLM does not act on a stale snapshot. Omitted
   * when no HWND can be resolved (no `getFocusedHwnd` wired, target spec
   * lacks an HWND) — absent field reads as "no signal" rather than "fresh".
   *
   * Today this field only carries `'ok' | 'stale'`; the wider
   * `AttentionState` union is declared so future signals (e.g. layer-buffer
   * dirty) can be added without a breaking change.
   */
  attention?: AttentionState;
  /**
   * ADR-036 item 8 — **was this reply observed, or remembered?**
   *
   * What a caller could not tell, measured on real hardware (internal #150): against a window
   * whose UI thread had been hung for 90 s, `desktop_discover` answered in **4 ms with six
   * entities and a fresh generation**, and the probe recorded no `provider.read` row — no lane
   * ran. Its neighbours (`screenshot(detail='text')`, `workspace_snapshot`) were slow and empty on
   * the same window, which at least gives a caller a reason to doubt them. This one was fast and
   * full.
   *
   * **`attention` is a different question and must not be read for this one.** It is
   * `isUiaCacheStale(hwnd)` — whether the UIA cache has passed its TTL — so a window hung inside
   * the TTL is `'ok'`. Measured on 2026-09-22, four arms on the real machine: `attention` was
   * `'ok'` in **all** of them, including the hung window and the one whose read threw, while this
   * field said `cache`, `cache`, `read`, `read`. (An earlier draft of this comment claimed
   * `attention` is absent for a title-addressed target; that is wrong — `resolveTargetHwnd` falls
   * through to `getFocusedHwnd`, which production wires. The measured absence in the 2026-09-21
   * capture came from that rig, not from the road.)
   *
   * **Nothing else changed** — nothing is refused, nothing is re-read, no TTL moved. And
   * `from: "unavailable"` is what an ingress that says nothing gets: "could not tell" belongs on
   * the not-read side, never on the fresh one.
   */
  freshness: SeeFreshness;
}

/**
 * ADR-036 item 8 — read a freshness off a provider result, or answer `unavailable`.
 *
 * The ingress is an exported, injectable interface: what it hands back is runtime input. This
 * decides whether to believe the FRESHNESS, and the rule is the same one the field exists to carry
 * — **anything that cannot be recognised is not a read** (gate 2, 2026-09-22).
 *
 * The rest of the result — `candidates` and `warnings` — is read by {@link readProviderResult},
 * which runs first; when it finds no candidate list it has already set this to `unavailable`
 * (internal #161).
 *
 * A primitive (`"cache"`, `0`, `true`) needs no guard of its own: property access on it does not
 * throw, so it falls through the unknown-`from` branch below and lands on `unavailable`.
 */
function readFreshness(raw: ProviderFreshness | undefined): ProviderFreshness {
  // `null` as well as `undefined`: the line this replaced was
  // `rawResult.freshness ?? { from: "unavailable" }`, and `??` catches `null` too. Guarding only
  // `undefined` made an injected ingress answering `freshness: null` — or any result that has been
  // through a JSON round trip where an absent field became `null` — throw
  // `TypeError: Cannot read properties of null` out of `see()`, failing the whole call. Hardening
  // that fails closed on the one input it did not think of is worse than what it replaced
  // (gate 2, 2026-09-22, measured on this branch — and a `typeof raw !== "object"` clause written
  // beside it was measured to change no outcome at all, so it is not here).
  if (raw === null || raw === undefined) return { from: "unavailable" };
  if (raw.from === "unavailable") return { from: "unavailable" };
  if (raw.from !== "read" && raw.from !== "cache" && raw.from !== "staleCache") {
    return { from: "unavailable" };   // a value from a newer ingress than this build knows
  }
  // A dated variant with no usable date cannot be aged, and an observation nobody can date is not
  // one a caller should act on: `{from:"cache"}` alone used to reach the wire exactly as written.
  return Number.isFinite(raw.observedAtMs)
    ? { from: raw.from, observedAtMs: raw.observedAtMs }
    : { from: "unavailable" };
}

/**
 * Internal #161 — the rest of a provider result, read the way {@link readFreshness} reads its date.
 *
 * `see()` used to dereference `candidates` and `warnings` before anything checked them, so an
 * injected ingress answering `warnings: null` — or a result that has been through a JSON round
 * trip where an empty array came back as `null` — threw out of `see()` and failed the whole call
 * (measured on the #710 branch). One normalisation where the result arrives, not a guard per site.
 *
 * **A missing candidate list is not an empty window.** Defaulting it to `[]` would hand a caller
 * `entities: []` and nothing to doubt, so it says `ingress_fetch_error` — whose advice is to retry —
 * and its freshness becomes `unavailable`: no list was read, whatever the freshness claimed.
 * Candidates that are not objects are dropped with the same warning, and the freshness stands
 * because the ones kept were read — unless none were kept, which is the missing list again. A
 * warning list that is not a list, or entries that are not strings, only lose the unreadable part:
 * diagnostics say nothing about the candidates beside them.
 *
 * Only the shape `see()` dereferences is checked. A candidate object with bad fields inside is the
 * resolver's input as before; this does not claim to validate it.
 */
function readProviderResult(raw: unknown): ProviderResult {
  const result = raw !== null && typeof raw === "object" ? (raw as Partial<ProviderResult>) : {};
  // Each field read by name, not spread: a spread copies own enumerable properties only, so an
  // embedder's class instance whose `freshness` or `target` is a getter lost them here while the
  // line this replaced read them fine (gate 2).
  const kept = {
    target: result.target,
    identity: result.identity,
    identityRead: result.identityRead,
    origin: result.origin,
    freshness: result.freshness,
  };
  const warnings = Array.isArray(result.warnings)
    ? result.warnings.filter((w): w is string => typeof w === "string")
    : [];
  const damaged = (): string[] =>
    warnings.includes("ingress_fetch_error") ? warnings : [...warnings, "ingress_fetch_error"];
  if (!Array.isArray(result.candidates)) {
    return { ...kept, candidates: [], warnings: damaged(), freshness: { from: "unavailable" } };
  }
  const candidates = result.candidates.filter(
    (c): c is UiEntityCandidate => c !== null && typeof c === "object",
  );
  if (candidates.length === result.candidates.length) return { ...kept, candidates, warnings };
  // "The ones kept were read" is the whole reason the freshness stands, and it is empty when
  // nothing was kept: `[null]` would otherwise go out as `entities: []` dated `cache`, while
  // `null` — the same information — says `unavailable` (gate 2).
  return candidates.length > 0
    ? { ...kept, candidates, warnings: damaged() }
    : { ...kept, candidates, warnings: damaged(), freshness: { from: "unavailable" } };
}

/** ADR-036 item 8 — {@link ProviderFreshness}, plus how old it is at the moment of the reply. */
export type SeeFreshness =
  | { from: "read" | "cache" | "staleCache"; observedAtMs: number; ageMs?: number }
  | { from: "unavailable"; observedAtMs?: undefined; ageMs?: undefined };

export interface DesktopTouchInput {
  lease: EntityLease;
  action?: TouchAction;
  text?: string;
  /**
   * ADR-024 Seed-2 S5b — per-call post-action snapshot closure, forwarded
   * verbatim to `GuardedTouchLoop.touch`. See {@link TouchInput.postSnapshot}.
   * Built by `desktop-register.ts` for the visual-only fold; undefined on every
   * other path (passthrough — `facade.touch` hands `input` straight to the loop).
   */
  postSnapshot?: TouchInput["postSnapshot"];
}

export type DesktopTouchOutput = TouchResult;

// ── CandidateProvider ─────────────────────────────────────────────────────────

/**
 * Returns UiEntityCandidates for a given see request.
 * May be sync or async — facade.see() awaits via Promise.resolve().
 *
 * Production implementations:
 *   - game target    → CandidateProducer (visual_gpu lane)
 *   - browser target → CDP AX + OCR fallback
 *   - terminal       → terminal buffer + OCR fallback
 *   - native UI      → UIA (async getUiElements)
 *
 * All sources converge to UiEntityCandidate before entering the facade.
 */
export type CandidateProvider = (input: DesktopSeeInput) => UiEntityCandidate[] | Promise<UiEntityCandidate[]>;

export type { ExecutorFn };

// ── Facade options ────────────────────────────────────────────────────────────

export interface DesktopFacadeOptions {
  /**
   * Fixed executor — overrides executorDeps.
   * Use in tests to provide a fully-controlled mock.
   */
  executorFn?: ExecutorFn;
  /**
   * Injectable backends for createDesktopExecutor.
   * When set, each session gets a target-aware executor via createDesktopExecutor(target, deps).
   * When omitted, production native bindings are used (UIA/CDP/nutjs).
   */
  executorDeps?: ExecutorDeps;
  /**
   * ADR-036 — how to read a window's identity, for the paths that have to read one themselves.
   *
   * Production leaves it unset and `win32.getWindowIdentity` is used. A test sets it to make the
   * difference between "the fallback did not run" and "it ran and could not answer" visible —
   * on any machine without the native binding those two are the same output, which is how a
   * guard that stopped running would keep passing.
   */
  readWindowIdentity?: (hwnd: bigint) => { pid: number; processName: string; processStartTimeMs: number };
  /**
   * Override modal detection. Default: session-aware check (a UIA `Window` entity in the snapshot, internal #126).
   * Set to () => false to disable. Issue #63 (Codex P1): when overridden alone, `blockingElement`
   * on the modal_blocking response is intentionally dropped to prevent identity mismatch with
   * a custom predicate. Override `findBlockingModal` alongside to surface a matching blocker.
   */
  isModalBlocking?: (entity: UiEntity) => boolean;
  /**
   * Override blocking-modal identity lookup. The returned entity's identity is surfaced as
   * `blockingElement` on the modal_blocking response — with the blocker's own window handle when it
   * recorded one, so the caller can reach it by `desktop_discover target.hwnd` (internal #126). Issue #63. When overridden alone (without
   * `isModalBlocking`), the predicate is derived from this finder for consistency.
   */
  findBlockingModal?: (entity: UiEntity) => UiEntity | null;
  /**
   * Override the viewport check (ADR-029 Phase 1). Return `null` to let the
   * touch proceed, or a block reason. Default: conservative pass (`null`).
   * Production implementation provided by desktop-register.ts (G1-B).
   */
  checkViewport?: (entity: UiEntity) => ViewportVerdict;
  /**
   * internal #126 — ask the OS whether the entity's window is disabled by a dialog it owns.
   * Production implementation provided by desktop-register.ts.
   */
  findBlockingWindow?: (entity: UiEntity, aim: Aim | undefined) => WindowBlockAnswer;
  /**
   * internal #211 items 2 and 9 — ask the OS about one `Window` of the snapshot by its own handle.
   * Production implementation provided by desktop-register.ts.
   */
  judgeSnapshotWindow?: (window: UiEntity, entity: UiEntity, aim: Aim | undefined) => SnapshotWindowAnswer;
  /**
   * G1 (ADR-036 §10) — read a `stale` entity's place again before the press.
   * Production implementation provided by desktop-register.ts.
   */
  rereadStale?: (entity: UiEntity, aim: Aim | undefined) => Promise<StaleRereadAnswer>;
  /**
   * Return a focus fingerprint for the currently focused element, or undefined if unknown.
   * Production: uses win32.enumWindowsInZOrder() for window-level focus detection (G1-C).
   * When not set, focus_shifted is never emitted (conservative default).
   */
  getFocusedEntityId?: () => string | undefined;
  /**
   * Override lease TTL in ms — bypasses view/entityCount policy when set.
   * Use in tests to inject a fixed TTL. Production callers should omit this
   * to let lease-ttl-policy.ts compute a response-size-aware TTL.
   */
  defaultTtlMs?: number;
  /** Injectable clock for testing. */
  nowFn?: () => number;
  /** Override post-touch candidate source (default: re-calls candidateProvider). */
  postTouchCandidates?: (input: DesktopSeeInput) => UiEntityCandidate[];
  /** Session eviction TTL in ms (default: 120 000 = 2 min). */
  sessionTtlMs?: number;
  /**
   * Interval (ms) at which `evictStaleSessions()` is invoked automatically.
   * Set to 0 (default) to disable the timer — tests rely on this so each
   * facade is deterministic. Production wiring (`getDesktopFacade`) opts in
   * by passing a positive value (typically 30 000 ms). The timer is .unref'd
   * so it never holds the process open on its own.
   */
  sessionEvictionIntervalMs?: number;
  /**
   * Candidate ingress. When set, see() calls ingress.getSnapshot(key) instead of
   * candidateProvider(input) directly. Production's `SnapshotIngress` reads on every call
   * (internal #218); an injected one may remember, and says so in `freshness`.
   */
  ingress?: CandidateIngress;
  /**
   * Phase 4 (Codex PR #41 round 5 P1): inject a windows enumerator for the
   * top-level `windows[]` field that replaces the legacy `get_windows` tool.
   * Production uses win32.enumWindowsInZOrder + getWindowProcessId. Tests can
   * inject a fake list to avoid platform Win32 calls. When omitted (or it
   * throws) the field defaults to `[]` so see() never fails on enumeration
   * problems.
   */
  windowsProvider?: () => DesktopWindowMeta[];
  /**
   * Issue #295 carry-over — resolver for the foreground HWND so see() can
   * surface `attention: 'stale'` when the UIA cache for that HWND is fully
   * expired. Only consulted when `input.target?.hwnd` is absent. Tests omit
   * to avoid Win32 calls; production wires this in `desktop-register.ts`
   * via `enumWindowsInZOrder`. When omitted (or it throws/returns null)
   * and no `target.hwnd` was supplied, `attention` is left absent.
   */
  getFocusedHwnd?: () => bigint | null;
}

export type { CandidateIngress };

export type { ExecutorDeps };

// ── Helpers ───────────────────────────────────────────────────────────────────

function primaryActionFrom(entity: UiEntity): string {
  return entity.affordances[0]?.verb ?? "read";
}

/**
 * The `target.title` the reply carries. An hwnd target reports the window's own title; it used to
 * report the hwnd itself, so a caller that addressed by hwnd got a number where the field says
 * title (internal #211 item 5). Whether the hwnd counts is `parseTargetHwnd`'s answer, the one the
 * providers use: a usable handle comes first (compared as a number, so `0x…` names the same
 * window), and an unusable one (`"0"`, text) gives way to `windowTitle`, as the read did.
 *
 * The title is the one the candidates were read with: the ingress resolves a handle alone to a
 * handle and a title (`ProviderResult.target`), and a remembered read hands back that target, so
 * the title matches the entities and the lease even if the window has since retitled. When the caller sent a
 * title with the handle, or the ingress said nothing (a direct provider), the title comes from this
 * reply's `windows` list,
 * and a window that list does not hold still reports the hwnd, as before. A windowTitle target
 * reports what the caller passed.
 */
function targetTitle(
  target: TargetSpec | undefined,
  windows: readonly DesktopWindowMeta[],
  resolved: TargetSpec | undefined,
): string {
  if (!target) return "(current)";
  const pinned = parseTargetHwnd(target);
  if (pinned !== undefined) {
    // Only a title the ingress resolved for a handle alone counts. When the caller sent a windowTitle
    // along with the handle, the title is the caller's text: production's ingress fetches by the
    // session key (`window:<hwnd>`), which drops it, so its target carries the handle's real title
    // (internal #223) — and a direct provider hands the caller's target back — so neither is used.
    if (target.windowTitle === undefined && resolved?.windowTitle && parseTargetHwnd(resolved) === pinned) {
      return resolved.windowTitle;
    }
    const title = windows.find((w) => parseHwnd(w.hwnd) === pinned)?.title;
    return title ? title : target.hwnd!;
  }
  return target.windowTitle ?? target.hwnd ?? target.tabId ?? "(current)";
}

/**
 * internal #223 — whether a call that named both a handle and a title named two different windows:
 * the title the read resolved for the handle does not contain the one sent (case-insensitively, the
 * substring rule a title lookup uses). The handle wins, as it always has — it is an identity, and a
 * title can be stale — and the reply says so (the user's choice, 2026-09-30). MEASURED win2
 * (`101f43b8`): `{hwnd: Notepad A, windowTitle: "QB23"}` read A with no warning while "QB23" was
 * another open window.
 *
 * The title compared is the READ's (`resolved`, when it is for this handle), not the `windows`
 * list's: the read may have moved to the popup blocking the window, whose title is the one the caller
 * sent, and the list leaves out untitled and small windows (gate 2). The list answers only when the
 * read did not resolve a title. `@active` is a keyword, not a title, and a blank title names nothing.
 */
function titleDisagreesWithHandle(
  target: TargetSpec | undefined,
  windows: readonly DesktopWindowMeta[],
  resolved: TargetSpec | undefined,
): boolean {
  const pinned = parseTargetHwnd(target);
  const asked = target?.windowTitle?.trim();
  if (pinned === undefined || !asked || asked === "@active") return false;
  const own = parseTargetHwnd(resolved) === pinned && resolved?.windowTitle
    ? resolved.windowTitle
    : windows.find((w) => parseHwnd(w.hwnd) === pinned)?.title;
  return own !== undefined && !own.toLowerCase().includes(asked.toLowerCase());
}

function parseHwnd(hwnd: string): bigint | undefined {
  try {
    return BigInt(hwnd);
  } catch {
    return undefined;
  }
}

/**
 * Issue #295 carry-over — resolve the HWND (as bigint) that the UIA cache
 * stale check should consult. Returns:
 *   - `BigInt(target.hwnd)` when the caller pinned a specific HWND;
 *   - `getFocusedHwnd()`'s return value when no HWND was supplied and the
 *     injectable resolver was wired (production: foreground from
 *     `enumWindowsInZOrder`);
 *   - `null` when neither path produces a value (test wiring without
 *     focus, or `BigInt()` parse failure on a malformed `target.hwnd`).
 *
 * Never throws — every defensive branch falls through to `null` so the
 * stale check is best-effort. The wider see() path is unaffected.
 */
function resolveTargetHwnd(
  target: TargetSpec | undefined,
  getFocusedHwnd: (() => bigint | null) | undefined,
): bigint | null {
  // ADR-036 — one answer to "is this a handle" (`parseTargetHwnd`); what to do when the answer
  // is "no" stays this site's own decision, and here it is to fall through to the foreground.
  const pinned = parseTargetHwnd(target);
  if (pinned !== undefined) return pinned;
  if (target?.hwnd) return null;
  if (!getFocusedHwnd) return null;
  try {
    return getFocusedHwnd();
  } catch {
    return null;
  }
}

// ── DesktopFacade ─────────────────────────────────────────────────────────────

/**
 * DesktopFacade — `desktop_discover` / `desktop_act` surface for Anti-Fukuwarai v2.
 *
 * Session isolation: each unique target (hwnd / tabId / windowTitle) gets its own
 * generation counter and LeaseStore. Leases from window A are never invalidated by
 * a `see()` call targeting window B.
 *
 * Raw coordinates are excluded from LLM responses unless `debug: true` or `view: "debug"`.
 */
export class DesktopFacade {
  private readonly registry: SessionRegistry;
  private readonly candidateProvider: CandidateProvider;
  private readonly opts: DesktopFacadeOptions;
  private _evictionTimer: ReturnType<typeof setInterval> | undefined;

  constructor(candidateProvider: CandidateProvider, opts: DesktopFacadeOptions = {}) {
    this.candidateProvider = candidateProvider;
    this.opts = opts;
    this.registry = new SessionRegistry();
    const intervalMs = opts.sessionEvictionIntervalMs ?? 0;
    if (intervalMs > 0) {
      this._evictionTimer = setInterval(() => {
        // Never let a transient eviction error escape the timer — it would
        // crash the host process. Worst case is one missed sweep.
        try { this.evictStaleSessions(); } catch { /* swallow */ }
      }, intervalMs);
      // Don't keep the process alive just for this timer.
      if (typeof this._evictionTimer.unref === "function") this._evictionTimer.unref();
    }
  }

  /**
   * Resolve entities for the given target and view mode.
   * Bumps the target's generation — prior leases for this target become stale.
   * Leases for other targets are unaffected.
   * Async because CandidateProvider may return a Promise (e.g. UIA getUiElements).
   */
  async see(input: DesktopSeeInput = {}): Promise<DesktopSeeOutput> {
    const key = this.registry.resolveKey(input.target);
    const session = this.registry.getOrCreate(key, this._sessionOpts());

    // ADR-020 PR-P2-2 (Codex Round 1 P2: location fix / Round 2 P2: peek-not-consume
    // / Round 3 P2: CAS-guarded commit):
    //   - read the round-trip wallclock at see() entry, BEFORE any async snapshot
    //     /window collection (R1: avoids backend latency contaminating the value)
    //   - use peek (no clear) so a transient snapshot failure that throws below does
    //     NOT silently discard the sample (R2: clearing one-shot before TTL is
    //     actually computed loses the round-trip permanently)
    //   - peek returns { elapsedMs, sampleSeq }; we hold the CAS token (sampleSeq,
    //     a monotonic counter) and pass it to commit. HTTP-mode facade is
    //     process-global, so a concurrent desktop_act between peek and commit could
    //     otherwise stomp the new sample when we clear. CAS commit with the
    //     monotonic seq keeps the newer sample for the next see() (R3) and is
    //     immune to same-millisecond collisions that a timestamp token would suffer
    //     under concurrent requests (R4).
    const peekedRoundTrip = session.leaseStore.peekObservedRoundTripMs();
    const observedRoundTripMs = peekedRoundTrip?.elapsedMs;

    // ADR-036 probe — the first seam. `lastTarget` is set from the RAW target here, while the
    // providers below read a normalized one; the two are recorded separately so the divergence is
    // a row rather than a claim.
    probeAim("see.enter", {
      key,
      viewId: session.viewId,
      rawTarget: input.target ?? null,
      hasIngress: Boolean(this.opts.ingress),
    });
    session.lastTarget = input.target;
    const prevViewId = session.viewId;
    const newViewId = randomUUID();
    session.seq++;
    session.generation = `${newViewId}:${session.seq}`;
    session.viewId = newViewId;

    // **Taken before the read, not after.** `observedAtMs` is documented as when the read that
    // produced the entities STARTED, which is what the ingress stamps (it takes `now` before
    // awaiting `fetchFn`). Inside the object literal below, `Date.now()` runs AFTER the provider's
    // await resolves, so this road alone would date the reply to the end of its own read and
    // report `ageMs: 0` for a read that took a second (caught re-reading the shipped sentence
    // against the code, 2026-09-22).
    const directReadStartedAtMs = Date.now();
    // Use the ingress if available; fall back to direct provider.
    // Read through `readProviderResult` on both roads: the ingress and the direct provider are
    // both injectable, and what they hand back is runtime input (internal #161).
    let rawResult = readProviderResult(this.opts.ingress
      ? await this.opts.ingress.getSnapshot(key)
      : {
          candidates: await Promise.resolve(this.candidateProvider(input)),
          warnings: [] as string[],
          // ADR-036 item 8 — this road has no cache to serve from: it asks the provider on every
          // call, so it is the one place that can say "read" without being told (internal #150).
          // `Date.now()`, the clock `ageMs` is computed in — not `nowFn`, which an embedder may
          // point at a monotonic counter (gate 2, 2026-09-22).
          freshness: { from: "read" as const, observedAtMs: directReadStartedAtMs },
        });

    // internal #310 — an unusable hwnd beside a title or tab is keyed by that title or tab, so the
    // providers never see the hwnd and cannot say they could not read it. The reply still does.
    if (input.target?.hwnd && parseTargetHwnd(input.target) === undefined &&
        !rawResult.warnings.includes("target_hwnd_unparseable")) {
      rawResult = { ...rawResult, warnings: [...rawResult.warnings, "target_hwnd_unparseable"] };
    }

    // H4: view=debug escalation (Rule-B) — surface visual_not_attempted when the
    // visual backend is unready, regardless of whether compose's Rule-A fired.
    // Scope: Rule-B only handles the "visual unready" path (visual_provider_unavailable /
    // visual_provider_warming). Rule-A' (warm-but-empty) and Rule-C (CDP+visual both
    // empty) are compose-side concerns and are NOT repeated here to avoid dual sourcing.
    // When compose has already applied Rule-A the alreadyEscalated guard prevents duplication.
    if (input.view === "debug") {
      const hasVisualUnready = rawResult.warnings.some(
        (w) => w === "visual_provider_unavailable" || w === "visual_provider_warming"
      );
      const alreadyEscalated = rawResult.warnings.includes("visual_not_attempted");
      if (hasVisualUnready && !alreadyEscalated) {
        rawResult = { ...rawResult, warnings: [...rawResult.warnings, "visual_not_attempted"] };
      }
    }
    // ADR-036 — the session remembers the target the PROVIDERS read, not the words the caller
    // typed. Until this line, `lastTarget` held the raw input: a bare `desktop_discover()` left
    // the write path with no window while the view it had just returned described one, so the
    // executor was handed `"@active"` as a title, failed at UIA for nine seconds, and pressed a
    // remembered coordinate (measured on the real machine, 2026-09-09).
    //
    // `??` and not an unconditional assignment: a provider that resolved nothing says nothing, and
    // "we could not work out which window" must not overwrite what the caller did tell us. The
    // non-ingress path (`candidateProvider`) returns candidates only, so it also falls back here.
    //
    // From an ingress that remembers, the target comes from the entry the candidates came from:
    // the aim and the view describe the same window even when the foreground has moved on.
    if (rawResult.target) session.lastTarget = rawResult.target;

    // ADR-036 item 2 — and the aim, as one value, with who owned the window when it was read.
    //
    // The identity comes from the provider result, not from a read taken here: a read takes time,
    // and a remembered one (an injected ingress) longer, so those are different moments, and a window that closed and had its handle recycled in between
    // would be baselined against its new owner — the comparison would then answer "same" and wave
    // an action through to a window nobody discovered (gate 1, 2026-09-09). The identity belongs to
    // the observation, so it travels with it.
    //
    // `_aimFor` reads one only when the result carried none — the direct `candidateProvider` path,
    // which has no cache and so has no gap to fall through. Absence stays absence: no native
    // binding, a window already gone, an unreadable handle all leave the aim without an identity,
    // which the comparison reads as "cannot tell" rather than as "changed".
    session.lastAim = rawResult.identityRead
      // The read looked. Whatever it found — including nothing — is the baseline, and reading again
      // here would replace "could not tell who owned it" with "here is who owns it NOW". After a
      // slow or remembered read that can be a different window: the one that inherited the handle after the candidates were
      // taken, recorded as though it had been discovered (PR 側 codex, 2026-09-09).
      // The origin rectangle rides with it, for the same reason: it is the window position these
      // candidates' coordinates were measured against, and item 5's correction is the difference
      // between it and the position at act time.
      ? { ...toAim(session.lastTarget), identity: rawResult.identity, origin: rawResult.origin }
      // Nothing looked: the direct `candidateProvider` path, which has no cache and therefore no
      // gap between the read and this line.
      : await this._aimFor(session.lastTarget);


    // ADR-036 probe — what the session is left holding, next to what the candidates say they
    // describe. `targetIds` is the set the providers stamped: if it disagrees with `lastTarget`,
    // the read and the write are about different windows and nothing downstream can tell.
    probeAim("see.store", {
      key,
      viewId: session.viewId,
      lastTarget: session.lastTarget ?? null,
      lastTargetFrom: rawResult.target ? "resolved" : "caller",
      aimHasIdentity: session.lastAim?.identity !== undefined,
      identityRead: rawResult.identityRead === true,
      candidateCount: rawResult.candidates.length,
      targetIds: [...new Set(rawResult.candidates.map((c) => String(c.target?.id ?? "")))].slice(0, 8),
      warnings: rawResult.warnings,
    });
    let resolved = resolveCandidates(rawResult.candidates, session.generation);

    // internal #211 (S9, win2): a query that matches nothing says so, with why it may have missed —
    // an empty list alone read the same whether the text was off-screen, a value UIA does not
    // expose (a spreadsheet cell's number), cut by the read's cap, or simply absent.
    // Only over a read that returned something: an empty or failed read is its own reason, and
    // the lane warnings already say it (gate 2).
    let queryFoundNothing = false;
    if (input.query) {
      const query = input.query;
      const q = query.toLowerCase();
      const read = resolved.length;
      // internal #217 part 2 — a Word page body also by the lines visible on it; its label is its name.
      resolved = resolved.filter((e) => entityMatchesQuery(e, q) || ocrLabelMatchesQuery(e, query));
      // A label read by OCR that is the query as a whole comes first, then one that is it but for a Japanese access key
      // (any source, #1095), then one equal but for the OCR's misreads, then
      // the rest in their order: the cap keeps the whole matches, and the first one is not a sentence that contains
      // the word ("Press Start to begin", public #1087).
      resolved = resolved
        .map((e, i) => ({ e, i, rank: ocrMatchRank(e, query) }))
        .sort((a, b) => (a.rank - b.rank) || (a.i - b.i))
        .map(({ e }) => e);
      queryFoundNothing = read > 0 && resolved.length === 0;
    }

    const max = input.maxEntities ?? (input.view === "explore" ? 50 : 20);
    // llm22 drive F11 (win2, 2026-10-04): Explorer's default view filled its 20 with frame, nav and
    // address bar, and the files and the "6 items" count were cut with nothing saying so — an agent
    // read that as "no files". A list cut at the cap says so, with how many were read.
    const readCount = resolved.length;
    resolved = resolved.slice(0, max);
    const capped = readCount > max ? { shown: max, total: readCount } : undefined;

    session.entities = resolved;
    // Internal #163 — from the candidates, before the resolver drops stale copies. See the field.
    session.discoverSawVisualGpu = rawResult.candidates.some((c) => c.source === "visual_gpu" && !c.provisional);
    // ADR-024 Seed-2 — persist whether this discover saw a *visual-only* target
    // for the desktop_act wrapper to gate post-action roiCapture. Visual-only =
    // UIA-blind (PWA/Electron/canvas/RDP) AND no structured observation source.
    // UIA-blindness ALONE is not sufficient: the terminal route runs UIA as an
    // *additive* provider (compose-providers.ts), so a terminal whose UIA tree
    // looks blind still surfaces uia_blind_* warnings — but the terminal buffer is
    // a structured source, so a post-action screenshot must be suppressed there
    // (feedback_minimize_screenshot_reliance; Codex PR #425 P2). Browser (CDP) is
    // likewise structured. So require a blind warning AND the absence of any
    // terminal/cdp candidate. The blind predicate stays the same SSOT set as the
    // OCR lane's `uiaBlindForOcr` (UIA_BLIND_WARNINGS).
    const uiaBlind = rawResult.warnings.some((w) => UIA_BLIND_WARNINGS.has(w));
    const hasStructuredSource = rawResult.candidates.some(
      (c) => c.source === "terminal" || c.source === "cdp",
    );
    session.lastDiscoverVisualOnly = uiaBlind && !hasStructuredSource;
    this.registry.replaceViewId(prevViewId, newViewId, key);

    // Phase 4 (Codex PR #41 round 5 P1): top-level windows enumeration.
    // Pulled forward (was after lease issue) so the TTL policy can size the
    // payloadBytes estimate against the full response shape.
    // Failure to enumerate is non-fatal — surface an empty list rather than
    // failing the whole call, since see()'s primary contract is entity
    // discovery for the targeted window.
    let windows: DesktopWindowMeta[] = [];
    if (this.opts.windowsProvider) {
      try {
        windows = this.opts.windowsProvider();
      } catch {
        windows = [];
      }
    }

    // H1 + no-compromise A: TTL is response-size aware. Estimate payload
    // bytes from entity / window / warning counts (the shape is stable enough
    // that a coefficient-based estimate is within ~30% of the real serialized
    // size — close enough for a soft TTL knob; we'd otherwise have to
    // serialize twice).
    const estimatedPayloadBytes =
      500 +
      resolved.length * 250 +
      windows.length * 180 +
      rawResult.warnings.length * 80;

    // ADR-020 PR-P2-2: both branches normalised to { ttlMs, refreshRequired }
    // so downstream sees a single shape. observedRoundTripMs was consumed at
    // see() entry (Codex Round 1 P2 fix) so it reflects "act → next see()
    // start" wallclock, not "act → end-of-snapshot-collection".
    const policyTtl: { ttlMs: number; refreshRequired: boolean } =
      this.opts.defaultTtlMs !== undefined
        ? { ttlMs: this.opts.defaultTtlMs, refreshRequired: false }
        : computeLeaseTtlMs({
            view: input.view,
            entityCount: resolved.length,
            payloadBytes: estimatedPayloadBytes,
            observedRoundTripMs,
          });

    const nowFn = this.opts.nowFn ?? Date.now;
    const issuedAtMs = nowFn();

    const entityViews: EntityView[] = resolved.map((e) => {
      const lease = session.leaseStore.issue(e, newViewId, policyTtl.ttlMs);
      const view: EntityView = {
        entityId: e.entityId,
        label: e.label,
        ...(e.labelInferred === true && { labelInferred: true as const }),
        role: e.role,
        confidence: e.confidence,
        sources: [...e.sources],
        ...(e.status !== undefined && { status: e.status }),
        ...(Number.isFinite(e.observedAtMs) && { observedAtMs: e.observedAtMs }),
        primaryAction: primaryActionFrom(e),
        lease,
      };
      // The schema promises raw rects for view:"debug" as well as for `debug: true`. Two OCR labels
      // that read the same ("OK" under "Printer", "OK" under "Scanner") differ only by position.
      if (input.debug || input.view === "debug") view.rect = e.rect;
      return view;
    });

    // ADR-036 item 8 — say whether this reply was observed or remembered (internal #150).
    //
    // Read off `rawResult`, which is where the fact is known: production's ingress hands back
    // `read` when it fetched for this call and `unavailable` when the fetch threw; an injected one
    // may say `cache` or `staleCache` for a remembered read (internal #218). **An ingress
    // that says nothing gets `unavailable`, not `read`** — "could not tell" belongs on the
    // not-read side, and an absent field would be read as "no signal" by a caller with no way to
    // check.
    // **`Date.now()`, not `nowFn`** (gate 2, 2026-09-22). `observedAtMs` is stamped by the ingress
    // with `Date.now()`, so ageing it against an injected clock subtracts two unrelated numbers —
    // an embedder passing `() => performance.now()` (a pattern this repo already uses) would ship
    // a plausible-looking age computed from a monotonic counter.
    const replyAtMs = Date.now();
    // **And the ingress is an injectable interface, so what comes back is runtime input, not a
    // compile-time guarantee.** The type says an `unavailable` freshness has no date and every
    // other value has one; a double, an older implementation, or a future value nobody here knows
    // about can say otherwise. Anything this does not recognise — an unknown `from`, or a dated
    // variant with no usable date — lands on the not-read side, which is this change's own rule
    // applied to its own input (measured: an ingress answering `{from:"cache"}` with no date put
    // exactly `{"from":"cache"}` on the wire before this).
    const observed: ProviderFreshness = readFreshness(rawResult.freshness);
    // **A negative age is dropped, not clamped to zero** (gate 2, 2026-09-22). Both sides read
    // `Date.now()` now, but an embedder-supplied ingress stamping from its own clock, or a
    // backwards step between the stamp and this line, still makes the difference negative.
    // `Math.max(0, …)` turned that into the maximally fresh value for an entry that may be 29 s
    // old, which is this change's own rule ("could not tell" goes to the not-read side) broken in
    // one line.
    const ageMs =
      observed.observedAtMs !== undefined && replyAtMs >= observed.observedAtMs
        ? replyAtMs - observed.observedAtMs
        : undefined;

    const output: DesktopSeeOutput = {
      viewId: newViewId,
      target: { title: targetTitle(input.target, windows, rawResult.target), generation: session.generation },
      entities: entityViews,
      windows,
      softExpiresAtMs: computeSoftExpiresAtMs(issuedAtMs, policyTtl.ttlMs),
      // Built by hand rather than spread, so the type enforces what the doc claims: an
      // `unavailable` freshness has no date and no age, and every other value has both
      // (gate 2, 2026-09-22 — the previous shape let an ingress hand back `{from:"cache"}` with no
      // date, or `{from:"unavailable", observedAtMs}`, and a caller branching on `ageMs` to mean
      // "there is an observation" would have been wrong in both directions).
      freshness:
        observed.from === "unavailable"
          ? { from: "unavailable" }
          : {
              from: observed.from,
              observedAtMs: observed.observedAtMs,
              ...(ageMs !== undefined && { ageMs }),
            },
    };
    const warnings = [
      ...(titleDisagreesWithHandle(input.target, windows, rawResult.target)
        ? [...rawResult.warnings, "target_title_mismatch"]
        : rawResult.warnings),
      ...(capped ? ["entities_capped"] : []),
    ];
    if (warnings.length > 0) output.warnings = warnings;
    if (capped) output.entitiesCapped = capped;

    // H2: derive structured constraints from warnings for LLM fallback decisions. A query that
    // matched nothing goes into the constraints only: `warnings[]` non-empty is documented as
    // "results may be partial", and a complete read whose filter matched nothing is not (gate 2).
    const constraints = deriveViewConstraints(
      queryFoundNothing ? [...rawResult.warnings, "query_no_match"] : rawResult.warnings,
      entityViews.length,
    );
    // …and the advice for it is "scroll it into view and call again", which a remembered read
    // would answer with the list from before the scroll: a scroll made with another tool does not
    // mark it stale. So an ingress that remembers is told the read that missed is over.
    if (queryFoundNothing) this.opts.ingress?.invalidate(key, "manual");
    if (constraints) output.constraints = constraints;

    // Issue #296 — attach `capabilities` per entity, derived from the UIA
    // `controlType` + `patterns` already carried through by the resolver.
    // Pure derivation, no extra UIA round-trip. `constraints` is passed in
    // so a UIA-blind view (`uia: 'provider_failed'`) can bias UIA-sourced
    // entities toward mouse even when their pattern set looks fine.
    //
    // Issue #296 Phase 2 — also stash `unsupportedExecutors` on the resolved
    // UiEntity so `desktop-executor.ts` can short-circuit a UIA route before
    // paying the `InvokePatternNotSupported` round-trip. `resolved` and
    // `session.entities` alias the same array, so the touch path picks this
    // up automatically.
    // ADR-020 SR-1 PR-SR1-1 (case β entity bake、北極星 8): the registry
    // lookup result is baked onto the engine `UiEntity` in a single batch
    // (`preferredExecutors / unsupportedExecutors / fallbackHint`) via
    // `bakeEntityCapabilities`. The previous inline writeback handled only
    // `unsupportedExecutors`; SR-1 extends this to all three advisory fields
    // so `createDesktopExecutor` can consume them via `entity.*` without
    // re-invoking the registry (which would conflict with the session-bound
    // `executorFactory` lifetime).
    for (let i = 0; i < entityViews.length; i++) {
      const entity = resolved[i];
      if (entity === undefined) continue;
      const cap = deriveEntityCapabilities(entity, constraints);
      if (cap) {
        entityViews[i]!.capabilities = cap;
        bakeEntityCapabilities(entity, cap);
      }
    }

    // Issue #295 carry-over — surface attention='stale' when the UIA cache
    // for the resolved target HWND is fully expired. Mirrors `desktop_state`
    // behaviour so the LLM gets the same freshness signal regardless of
    // which observation tool it chose. We only set the field when we can
    // resolve an HWND (explicit target.hwnd or injected getFocusedHwnd);
    // when neither is available we leave the field absent rather than
    // synthesising a false 'ok'.
    const resolvedHwnd = resolveTargetHwnd(input.target, this.opts.getFocusedHwnd);
    if (resolvedHwnd !== null) {
      try {
        if (isUiaCacheStale(resolvedHwnd)) {
          output.attention = "stale";
        } else {
          output.attention = "ok";
        }
      } catch {
        // best-effort — never block see() on a cache lookup
      }
    }

    // Codex PR #55 P2: refresh lastAccessMs at the END of see() too, in case
    // candidateProvider / ingress took longer than the eviction interval to
    // complete. getOrCreate stamps the start time; without this completion
    // refresh, a multi-minute see() could be evicted mid-call.
    session.lastAccessMs = (this.opts.nowFn ?? Date.now)();

    // ADR-020 PR-P2-2 (Codex Round 2 P2 fix + Round 3/4 P2 CAS guard): commit
    // the peeked round-trip sample only after the successful see() has applied
    // it to TTL computation. If snapshot/window collection above threw, the
    // function exited without reaching this line and the sample stays staged
    // for the next see() call. CAS token (sampleSeq monotonic counter)
    // protects against a concurrent recordAct() between peek and commit —
    // newer sample wins, even when same-millisecond timestamps would collide.
    if (peekedRoundTrip !== undefined) {
      session.leaseStore.commitObservedRoundTripMs(peekedRoundTrip.sampleSeq);
    }

    return output;
  }

  /**
   * Pre-flight lease validation without executing a touch (ADR-010 P1
   * S4 sub-plan §3.4). Used by `makeCommitWrapper`'s `leaseValidator`
   * option so the L5 envelope wrapper can produce a typed-reason
   * failure envelope (`LeaseExpired` etc.) BEFORE the side-effecting
   * handler runs — the wrapper short-circuits via
   * `if_unexpected.most_likely_cause` + `try_next` and does not call
   * `touch()`.
   *
   * Routes to the session that issued the lease via its viewId,
   * mirroring `touch()`'s lookup. Returns `entity_not_found` when
   * the session has been evicted (same semantic as `touch()` so
   * production envelope shape is consistent).
   *
   * Side-effect-free (only refreshes the session's lastAccessMs).
   */
  /**
   * ADR-019 Stage 5 helper — resolve the HWND associated with the session
   * that issued `viewId`. Tries, in order:
   *   1. `session.lastTarget.hwnd` (caller explicitly pinned an HWND);
   *   2. `this.opts.getFocusedHwnd()` (foreground fallback — production
   *      wires this to `enumWindowsInZOrder`, so the typical
   *      `desktop_discover()` / `desktop_discover({ windowTitle })`
   *      flow lands here and Stage 5 stays effective).
   * Returns `null` when the session has been evicted (the lease's viewId
   * no longer maps to a live session) or no HWND can be resolved by
   * either step. Never throws.
   *
   * PR-SR4-4 Round 1 P2 — `BigInt(target.hwnd)` parse failure no longer
   * short-circuits to `null`: instead it logs the audit trail (preserving
   * the PR #325 Round 1 P3-2 stderr surface) and falls through to the
   * foreground resolver. This keeps Stage 5 effective when a stale lease
   * has a malformed pinned hwnd but a usable focused HWND is available —
   * the same dormancy class this PR claims to eliminate. The previous
   * implementation pinned that as a separate dormancy bug (parse failure
   * → silent skip even when foreground would have worked); pinned in
   * `tests/unit/desktop-facade.test.ts` "malformed target.hwnd falls back
   * to getFocusedHwnd".
   *
   * Why the session-eviction guard is explicit (rather than letting the
   * foreground resolver fire anyway): if `touch()` has just rejected the
   * lease with `entity_not_found`, Stage 5 is not invoked in the first
   * place. But if eviction races in between (`touch()` succeeded, then
   * the session was swept before this call), attaching an observation
   * from whatever happens to be in foreground would mislabel the
   * observation as belonging to a window the LLM never asked about —
   * a correctness regression vs. honestly omitting the field.
   *
   * Implementation note: open-codes the (target.hwnd → focused) ladder
   * rather than reusing `resolveTargetHwnd` because the parse-failure
   * fall-through semantics here are intentionally **different from
   * `see()`'s UIA-cache stale check** (which wants null on parse failure
   * so a malformed pinned hwnd does not silently use the foreground
   * window as a stale-check target).
   */
  resolveHwndForViewId(viewId: string): bigint | null {
    const session = this.registry.getByViewId(viewId, this.opts.nowFn);
    if (!session) return null;
    const target = session.lastTarget;
    // ADR-036 item 2 — read the aim, not the spec. The aim already answered "which window" once,
    // at the read, and asking a second time is how two answers appear: this site used to parse the
    // spec itself while the executor parsed it separately, and for a bare `desktop_discover()`
    // neither of them found anything the providers had already resolved.
    const aimed = session.lastAim?.hwnd;
    if (aimed !== undefined) return aimed;
    if (target?.hwnd) {
      // The aim did not resolve one, so the spec is inspected here for the audit line only: this
      // site's own handling of "not a handle", deliberately different from `resolveTargetHwnd`'s
      // null.
      const pinned = parseTargetHwnd(target);
      if (pinned !== undefined) return pinned;
      try {
        BigInt(target.hwnd);
        console.error(
          `[desktop] Stage 5 — target.hwnd is "${target.hwnd}", which names no window; falling back to foreground resolver`,
        );
      } catch (err) {
        // Audit trail (PR #325 Round 1 P3-2 — preserves the original
        // stderr surface so a production race where `lastTarget.hwnd`
        // becomes malformed (CDP tab path, stale lease, etc.) is still
        // observable rather than silently disabled.
        console.error(
          `[desktop] Stage 5 — BigInt(target.hwnd) failed for viewId=${viewId}: ${err instanceof Error ? err.message : String(err)}; falling back to foreground resolver`,
        );
        // Intentionally fall through to the foreground resolver below.
      }
    }
    if (!this.opts.getFocusedHwnd) return null;
    try {
      return this.opts.getFocusedHwnd();
    } catch {
      return null;
    }
  }

  /**
   * ADR-024 Seed-2 S5c-1a — resolve the HWND of the window the lease's session
   * actually targets, for the visual-only frame-diff pre/post capture.
   *
   * This deliberately does NOT reuse `resolveHwndForViewId` (the ADR-019 Stage 5
   * resolver, which foreground-falls-back for `windowTitle` targets). That
   * fallback is sound for Stage 5 because its DXGI poll runs *after* the action,
   * by which point clicking the target has usually brought it to the foreground.
   * The frame-diff captures its PRE frame *before* the click, so a `windowTitle`
   * target that is not yet foreground would otherwise diff the wrong (foreground)
   * window and report `no_change` (Codex PR #431 P2). Resolve `windowTitle → hwnd`
   * via the same `resolveWindowTarget` the discover providers use
   * (`compose-providers.ts`), so we capture the exact window discover enumerated.
   * A pinned `hwnd` is used directly; a target with neither (the bare
   * `desktop_discover()` foreground flow) falls back to the foreground HWND, which
   * is the honest target there. Returns `null` when the session is gone or no
   * window resolves. Never throws.
   */
  async resolveTargetHwndForFrameDiff(viewId: string): Promise<bigint | null> {
    const session = this.registry.getByViewId(viewId, this.opts.nowFn);
    if (!session) return null;
    const target = session.lastTarget;
    // ADR-036 item 2 — the aim answered this at the read, including for the bare flow whose
    // comment below says "falls back to the foreground": since the session took the resolved
    // target, that flow HAS a handle, and it is the one discover enumerated rather than whatever
    // is in front now. The ladder underneath is kept for sessions whose read resolved nothing.
    const aimed = session.lastAim?.hwnd;
    if (aimed !== undefined) return aimed;
    // "Not a handle" falls through to title / foreground here.
    const pinned = parseTargetHwnd(target);
    if (pinned !== undefined) return pinned;
    if (target?.windowTitle) {
      // `resolveWindowTarget` deliberately returns null for a plain top-level
      // window (it only special-cases `@active` + dialogs, _resolve-window.ts
      // Case 3), so a plain title would otherwise fall through to foreground —
      // defeating the fix (Codex PR #431 round 2 P2). Resolve plain titles via
      // the top-level-by-title SSOT first (the same predicate discover's title
      // flow relies on), then fall back to `resolveWindowTarget` for the
      // `@active` / dialog cases.
      try {
        const win = findPlainTopLevelWindowByTitle(target.windowTitle, { excludeMinimized: true });
        if (win) return typeof win.hwnd === "bigint" ? win.hwnd : BigInt(win.hwnd);
      } catch {
        // enum failure — fall through.
      }
      try {
        const resolved = await resolveWindowTarget({ windowTitle: target.windowTitle });
        if (resolved) return resolved.hwnd;
      } catch {
        // Resolution failure — fall through to foreground.
      }
    }
    // Bare `desktop_discover()` (no hwnd / no title) → foreground is the target.
    if (!this.opts.getFocusedHwnd) return null;
    try {
      return this.opts.getFocusedHwnd();
    } catch {
      return null;
    }
  }

  /**
   * ADR-024 Seed-2 — read the visual-only flag persisted at the most recent
   * `desktop_discover` for this session's view, used by the `desktop_act` wrapper
   * to gate post-action `roiCapture`. Returns `false` when the session is gone or
   * no discover has run yet (safe default = no capture).
   */
  resolveVisualOnlyForViewId(viewId: string): boolean {
    const session = this.registry.getByViewId(viewId, this.opts.nowFn);
    return session?.lastDiscoverVisualOnly ?? false;
  }

  /**
   * ADR-024 Seed-2 S5 — screen-absolute rect + label of the entities the most
   * recent `desktop_discover` returned for this session's view. The post-action
   * ROI capture dedups its OCR preview against these (OQ-10): an ROI entity is a
   * duplicate only when it overlaps a discover entity **and** carries the same
   * label, so an in-place text change (toggle "Off"→"On" at the same rect) is
   * preserved rather than dropped (Codex PR #429 P2). Returns `[]` when the
   * session is gone or no discover has run.
   */
  getDiscoverEntitiesForViewId(viewId: string): Array<{ rect: Rect; label: string }> {
    const session = this.registry.getByViewId(viewId, this.opts.nowFn);
    if (!session) return [];
    return session.entities
      .filter((e): e is typeof e & { rect: Rect } => e.rect !== undefined)
      .map((e) => ({ rect: e.rect, label: e.label ?? "" }));
  }

  /**
   * ADR-024 Seed-2 S5c-1a — screen-absolute centre of the entity a lease points
   * at, used as the focal `hint.point` for the visual-only frame-diff motion
   * verdict (`verifyLocalRepaint`). Without a focal point the diff runs over the
   * whole window, so a small localized change (a click that repaints ~few % of
   * the window) is diluted below the SSIM delivery threshold and degrades to
   * `indeterminate`. The clicked entity's centre is where the change is expected,
   * so a padded region around it captures the repaint. Returns `null` when the
   * session/entity is gone or the entity carries no rect.
   *
   * ADR-036 item 5 — **corrected by the same homing rule as the press**, when the caller has a
   * current window rectangle to correct against. This was the one consumer of the remembered point
   * that did not move with the press (gate 2, second pass): in the measured win2 case the window
   * was dragged 71 px, the press was correctly redirected, and the SSIM region stayed centred
   * where the repaint no longer was — for a drag past the padding the region stops intersecting
   * the window at all, the diff falls back to whole-window SSIM, and a correct press is reported
   * as `indeterminate`. The same decision function, not a second copy of the rule.
   */
  resolveEntityCenterForViewId(
    viewId: string,
    entityId: string,
    windowRect?: { x: number; y: number; width: number; height: number },
  ): { x: number; y: number } | null {
    const session = this.registry.getByViewId(viewId, this.opts.nowFn);
    if (!session) return null;
    const entity = session.entities.find((e) => e.entityId === entityId);
    if (!entity?.rect) return null;
    const x = Math.round(entity.rect.x + entity.rect.width / 2);
    const y = Math.round(entity.rect.y + entity.rect.height / 2);
    // No rectangle to compare against means the caller could not read one; every non-applied
    // branch of the correction hands the point back unchanged, so this is the old behaviour.
    if (!windowRect) return { x, y };
    // Through the SAME entry point as the press — there is only the one, which is why the policy
    // now lives inside it rather than in front of it. This caller is
    // how the defect got reproduced inside its own fix: the press path learned to decline for
    // coordinates the bracketed origin cannot describe, and this one went on correcting them
    // (win2, auditing the review, 2026-09-10).
    //
    // **And the two points can still disagree, by a moment rather than by a rule.** `windowRect`
    // was read for the PRE-frame, before the press; `resolvePressPoint` reads its own rectangle at
    // dispatch. A window that moves between them is homed here against the older one, so the SSIM
    // region can sit off the repaint the press caused — and on the BitBlt fallback the post-frame
    // is captured from that same older rectangle, so a real repaint reads `indeterminate` (PR 側
    // codex, 2026-09-10, P2). Left as it is on purpose: the cost is a diagnostic verdict and never
    // a press, closing it means threading the executor's resolved point back into verification,
    // and the window that moves in that gap is the same one the ladder is about — measure it
    // before rebuilding the seam for it.
    const homed = homingCorrectionForSources(entity.sources, session.lastAim?.origin, windowRect, x, y, {
      capturedIn: observedHwndOfOrigin(entity.origin),
      originOf: session.lastAim?.hwnd,
    });
    return { x: homed.x, y: homed.y };
  }

  /**
   * ADR-036 item 2 — build the aim for a resolved target, reading the window's identity once.
   *
   * Only for results that carried no identity of their own: the direct `candidateProvider` path,
   * and any test double. The ingress path takes its identity with the snapshot instead, because a
   * remembered read would otherwise baseline against a window that arrived after the read.
   *
   * The identity is read through `win32` directly rather than through `identity-tracker.ts`, whose
   * entry point (`observeTarget`) RECORDS what it sees: this is the read half of a comparison, and
   * a read that updates a baseline would compare the world against itself.
   */
  private async _aimFor(target: TargetSpec | undefined): Promise<Aim> {
    const aim = toAim(target);
    if (aim.hwnd === undefined) return aim;
    try {
      // Injectable so a test can tell "the fallback did not run" from "the fallback ran and this
      // machine cannot answer". Without that, the two look identical everywhere except Windows,
      // and a guard that stopped running would pass its own suite (found by mutating it).
      const win32 = await import("../engine/win32.js");
      const identity = readWindowIdentityFields(aim.hwnd, {
        identity: this.opts.readWindowIdentity ?? win32.getWindowIdentity,
        className: win32.getWindowClassName,
        title: win32.getWindowTitleW,
      });
      // Absence is not a value: a build that cannot ask leaves the aim without an identity, and
      // nothing downstream may read that as a changed window.
      //
      // NO `origin` here, deliberately. This fallback runs AFTER the candidates were fetched,
      // so a rectangle read now describes the window at a later moment than the coordinates it
      // would be compared against — and a homing correction built on that difference shifts an
      // already-correct point (gate 1, 2026-09-09). The ingress path can bracket its lanes and
      // check the window did not move; this one has nothing to bracket, so it records no origin
      // and no correction runs. Production always has the ingress; this is the direct
      // `candidateProvider` road.
      return identity ? { ...aim, identity } : aim;
    } catch {
      return aim;
    }
  }

  /**
   * ADR-024 Seed-2 S5b (D6) — true when the most recent discover for this view
   * produced any `visual_gpu`-sourced entity. The fold replaces the post
   * snapshot with an OCR-only re-observation; a `visual_gpu` candidate the OCR
   * lane cannot reproduce (e.g. an icon with no text) would then read as removed
   * in the diff. So when this is true the handler does NOT fold — it keeps the
   * S5 2-OCR path (full `composeCandidates` post preserves every lane). The
   * fold is limited to the OCR-only visual-only targets it can serve faithfully.
   */
  discoverHasVisualGpuForViewId(viewId: string): boolean {
    const session = this.registry.getByViewId(viewId, this.opts.nowFn);
    if (!session) return false;
    // Internal #163 — the candidates' answer, not `entities`: the resolver now drops a stale copy of
    // what OCR saw, and deciding the road from what is left moved blind windows onto the fold (win2,
    // arm H3). Falls back to `entities` for a session filed before the field existed.
    return session.discoverSawVisualGpu ?? session.entities.some((e) => e.sources.includes("visual_gpu"));
  }

  /**
   * ADR-024 Seed-2 S5b — the EXACT `target.id` the discover OCR lane used for
   * this view (`ocr-provider.ts`: `target.hwnd ?? target.windowTitle ?? "@active"`).
   * The fold's carry-forward candidates must carry the SAME `target.id` so their
   * entityId (`sha1(window:targetId | label | snapRect)`) matches the
   * pre-snapshot — otherwise the touched entity reads as `entity_disappeared`
   * (R1). Returns `null` when the session is gone. The handler does NOT skip the fold then: the fold
   * carries no entities, so every discover entity reads as gone (gate 2 on public #720; this line used
   * to say the fold was skipped).
   *
   * Parity used to be CLAIMED here and was false. The comment said the OCR lane "receives the
   * SAME raw `target` object", so `@active` / `windowTitle` / `hwnd` keyed identically in both
   * places. They did not: `composeCandidates` normalized the target before the fan-out, so the
   * lane computed its id from a resolved handle while this computed one from the raw
   * `lastTarget` — and a bare `desktop_discover()` therefore keyed `"@active"` here against
   * `"2624042"` there, which the S5b fold reads as `entity_disappeared` (ADR-036).
   *
   * Parity is now REAL, and by construction rather than by argument: `see()` stores the resolved
   * target the providers were read against, so this and the lane derive their id from the same
   * object. Left as `hwnd ?? windowTitle ?? "@active"` — the lane's own expression — because the
   * two have to agree on the shape as well as the value.
   *
   * (A `lastTarget` change between discover and act bumps the generation → the stale lease fails
   * validation before the fold, so the read here always matches the lease's discover.)
   */
  resolveOcrTargetIdForViewId(viewId: string): string | null {
    const session = this.registry.getByViewId(viewId, this.opts.nowFn);
    const target = session?.lastTarget;
    if (!target) return null;
    return target.hwnd ?? target.windowTitle ?? "@active";
  }

  validateLeaseOnly(lease: EntityLease): LeaseValidationResult {
    const session = this.registry.getByViewId(lease.viewId, this.opts.nowFn);
    if (!session) {
      // internal #361: a view a later discover replaced is "re-run discover", not "the element is gone".
      return { ok: false, reason: this.registry.isReplacedViewId(lease.viewId) ? "generation_mismatch" : "entity_not_found" };
    }
    return session.leaseStore.validate(lease, session.generation, session.entities);
  }

  /**
   * Validate a lease and execute a guarded touch.
   * Routes to the session that issued the lease via its viewId.
   * Returns "entity_not_found" if the issuing session has been evicted.
   */
  async touch(input: DesktopTouchInput): Promise<DesktopTouchOutput> {
    // Pass nowFn so getByViewId can refresh lastAccessMs against the same
    // injected clock the eviction sweep uses. Codex PR #55 P2: without
    // this refresh, an in-flight workflow (see → think → touch) crossing
    // the eviction interval (default 30s timer over a 120s sessionTtlMs)
    // could find its session evicted at the moment of touch.
    const session = this.registry.getByViewId(input.lease.viewId, this.opts.nowFn);
    if (!session) {
      // internal #361: as in validateLeaseOnly.
      return {
        ok: false,
        reason: this.registry.isReplacedViewId(input.lease.viewId) ? "lease_generation_mismatch" : "entity_not_found",
        diff: [],
      };
    }
    try {
      return await session.loop.touch(input);
    } finally {
      // internal #211 item 9(1): the read an act was made against is not the world after it —
      // whether it pressed (the window changed) or was refused because the read was stale. An ingress
      // that remembers is told so (production's reads every call anyway, internal #218).
      this.opts.ingress?.invalidate(session.key, "manual");
    }
  }

  /** Evict sessions that have not been accessed within `sessionTtlMs`. */
  evictStaleSessions(): void {
    this.registry.evictStale(
      this.opts.sessionTtlMs ?? 120_000,
      this.opts.nowFn
    );
  }

  /** Dispose the facade and its ingress. */
  dispose(): void {
    if (this._evictionTimer !== undefined) {
      clearInterval(this._evictionTimer);
      this._evictionTimer = undefined;
    }
    this.opts.ingress?.dispose();
  }

  // ── private ─────────────────────────────────────────────────────────────────

  /**
   * Build SessionCreateOpts from facade-level config.
   * Called on every see() but only used on first session creation for a given key.
   * No per-input state is forwarded — post-touch snapshots receive the bare target.
   */
  private _sessionOpts(): import("../engine/world-graph/session-registry.js").SessionCreateOpts {
    const candidateProvider = this.candidateProvider;
    const postTouchCandidates = this.opts.postTouchCandidates;
    return {
      snapshotFn:      (target) => candidateProvider({ target }),
      postSnapshotFn:  postTouchCandidates ? (target) => postTouchCandidates({ target }) : undefined,
      // executorFn takes precedence; executorFactory provides target-aware executor for production.
      executorFn:         this.opts.executorFn,
      executorFactory:    this.opts.executorFn
        ? undefined
        : (target) => createDesktopExecutor(target, this.opts.executorDeps),
      isModalBlocking:    this.opts.isModalBlocking,
      findBlockingModal:  this.opts.findBlockingModal,
      checkViewport:      this.opts.checkViewport,
      findBlockingWindow: this.opts.findBlockingWindow,
      judgeSnapshotWindow: this.opts.judgeSnapshotWindow,
      rereadStale:        this.opts.rereadStale,
      getFocusedEntityId: this.opts.getFocusedEntityId,
      defaultTtlMs:       this.opts.defaultTtlMs,
      nowFn:              this.opts.nowFn,
    };
  }
}
