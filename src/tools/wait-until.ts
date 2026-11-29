import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ok, buildDesc } from "./_types.js";
import type { ToolResult } from "./_types.js";
import { failWith, failCode } from "./_errors.js";
import { coercedBoolean, coercedJsonObject } from "./_coerce.js";
import { pollUntil } from "../engine/poll.js";
import { makeQueryWrapper, withEnvelopeIncludeSchema, genericQueryCausedByProjector, defaultQuerySessionId } from "./_envelope.js";
import {
  enumWindowsInZOrder,
  getWindowProcessId,
  type WindowZInfo,
} from "../engine/win32.js";
import { getElementBounds } from "../engine/uia-bridge.js";
import { WindowExcludedError } from "../engine/tool-exclusion.js";
import { evaluateInTab, portForTab, listTabsLight } from "../engine/cdp-bridge.js";
import { getProcessIdentityByPid } from "../engine/win32.js";
import { open as fsOpen } from "node:fs/promises";
import { isAbsolute } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// External hooks — set by terminal.ts and browser.ts after they load.
// Avoids a hard import cycle: wait-until is registered first.
// ─────────────────────────────────────────────────────────────────────────────

export type TerminalReadHook = (windowTitle: string) => Promise<{ text: string; marker: string } | null>;
export type BrowserSearchHook = (params: {
  port?: number; tabId?: string;
  by: "text" | "regex" | "role" | "ariaLabel"; pattern: string; scope?: string;
}) => Promise<Array<{ text: string; selector: string }>>;

/**
 * A browser_search that answered a failure other than "found nothing", as the registered hook passes it
 * up: the envelope's code and its words, kept apart so the probe decides on the code and never on words
 * that can carry the caller's pattern (/code-review: a regex "(wait timeout" read as WaitTimeout).
 */
export class BrowserSearchFailure extends Error {
  constructor(readonly code: string, readonly detail: string) {
    super(`${code}: ${detail}`);
    this.name = "BrowserSearchFailure";
  }
}

/**
 * The bridge's words for a tabId that names no open tab (cdp-bridge.ts resolveTab), matched from their
 * start. A tab id never comes back, so the wait answers at once rather than polling to its timeout: on
 * main (mac) url_matches with a closed tab's id waited the full timeoutMs and answered WaitTimeout.
 */
const TAB_NOT_FOUND = /^Tab ".*" not found\. Available tab IDs:/s;
/**
 * Only when the FIRST look misses the tab: a tab that was there and closed during the wait (an OAuth popup
 * that closes itself) is not a wrong argument, so later misses are waited past as before (/code-review).
 */
function tabNotFound(tabId: string | undefined, port: number, cause: unknown): Error {
  return new Error(`InvalidArgs: target.tabId ${JSON.stringify(tabId ?? "")} names no open tab on port ${port} — list the tabs with browser_open`, { cause });
}

/**
 * A tab's CDP session closed under a look. That is the tab's own socket, so it says nothing yet about the
 * browser: win2 saw a tab closed mid-wait answer "CDP connection closed unexpectedly", read as
 * BrowserNotConnected. The browser's tab list tells them apart: no list, the browser is gone; a list
 * without the tab, the tab closed during the wait (waited past, as a tab-not-found after the first look
 * is); the tab still listed, a passing drop the next look reconnects.
 */
async function afterClosedSession(look: LastLook, tabId: string | undefined, port: number, words: string, cause: unknown): Promise<null> {
  const tabs = await listTabsLight(port).catch(() => null);
  if (tabs === null) throw new Error(`BrowserNotConnected: ${words}`, { cause });
  write(look, { error: tabId && !tabs.some((t) => t.id === tabId) ? "the tab closed during the wait" : words });
  return null;
}
const CLOSED_SESSION = /^(CDP connection closed unexpectedly|CDP session is not open)/;

let terminalReadHook: TerminalReadHook | null = null;
let browserSearchHook: BrowserSearchHook | null = null;

/** Register the terminal_read backing for `wait_until(terminal_output_contains)`. Pass null to clear. */
export function setTerminalReadHook(fn: TerminalReadHook | null): void { terminalReadHook = fn; }
/** Register the browser_search backing for `wait_until(element_matches)`. Pass null to clear. */
export function setBrowserSearchHook(fn: BrowserSearchHook | null): void { browserSearchHook = fn; }

// ─────────────────────────────────────────────────────────────────────────────
// Schema
// ─────────────────────────────────────────────────────────────────────────────

export const waitUntilSchema = {
  condition: z.enum([
    "window_appears",
    "window_disappears",
    "focus_changes",
    "value_changes",
    "element_appears",
    "ready_state",
    "terminal_output_contains",
    "element_matches",
    "url_matches",
    "file_contains",
    "process_exited",
  ]).describe("Condition to wait for. See per-condition target requirements."),
  target: coercedJsonObject({
    windowTitle: z.string().optional(),
    elementName: z.string().optional(),
    elementSelector: z.string().optional(),
    pattern: z.string().optional(),
    regex: coercedBoolean().optional(),
    scope: z.string().optional(),
    port: z.coerce.number().optional(),
    tabId: z.string().optional(),
    by: z.enum(["text", "regex", "role", "ariaLabel"]).optional(),
    fromHwnd: z.string().optional(),     // for focus_changes — initial fg HWND as decimal string
    path: z.string().optional()
      .describe("file_contains: the file's absolute path. Lines written after fromOffset are matched against pattern (+regex); the first match comes back cut to 500 chars with the byte offset after it. Read-only, and it reads any file this server's account can read; a file not there yet is waited for. Each look opens the file for a moment, so a writer that opens it exclusively (no sharing) can find it in use then."),
    fromOffset: z.coerce.number().int().min(0).optional()
      .describe("file_contains: byte offset to read from. Default: the file's end when the wait starts (a NEW line). 0 searches what is already written; pass a previous answer's offset to go on from there."),
    pid: z.coerce.number().int().min(1).max(2147483647).optional()
      .describe("process_exited: the process to wait for (or pass windowTitle for the process owning that window). No exit code comes back: this server did not start the process."),
  }).default({}).describe(
    "Target descriptor — fields used depend on condition. Accepts an object literal or a JSON-stringified object."
  ),
  timeoutMs: z.coerce.number().int().min(100).max(60000).default(5000)
    .describe("Maximum time to wait (default 5000ms)"),
  intervalMs: z.coerce.number().int().min(50).max(5000).default(200)
    .describe("Poll interval (default 200ms — terminal_output_contains uses 500 internally)"),
};

// ─────────────────────────────────────────────────────────────────────────────
// Per-condition probe builders
// ─────────────────────────────────────────────────────────────────────────────

function findWindow(partialTitle: string): WindowZInfo | null {
  const q = partialTitle.toLowerCase();
  const wins = enumWindowsInZOrder();
  return wins.find((w) => w.title.toLowerCase().includes(q)) ?? null;
}

function probeWindowAppears(title: string): () => Promise<{ windowTitle: string; hwnd: string; pid: number } | null> {
  return async () => {
    const w = findWindow(title);
    if (!w) return null;
    return {
      windowTitle: w.title,
      hwnd: String(w.hwnd),
      pid: getWindowProcessId(w.hwnd),
    };
  };
}

function probeWindowDisappears(title: string): () => Promise<{ disappeared: boolean } | null> {
  return async () => {
    const w = findWindow(title);
    return w ? null : { disappeared: true };
  };
}

function probeFocusChanges(fromHwnd?: string): () => Promise<{ from: string | null; to: string; toTitle: string } | null> {
  // If fromHwnd not provided, capture current foreground at first call.
  let initial: string | null = fromHwnd ?? null;
  return async () => {
    const wins = enumWindowsInZOrder();
    const fg = wins.find((w) => w.isActive);
    const fgKey = fg ? String(fg.hwnd) : "";
    if (initial === null) {
      initial = fgKey;
      return null;
    }
    if (fgKey && fgKey !== initial) {
      return { from: initial, to: fgKey, toTitle: fg?.title ?? "" };
    }
    return null;
  };
}

/**
 * internal #137 — what the last look saw, for a wait that ends in a timeout.
 *
 * A probe answers `null` for every reason it has: the element was not found, the read failed, the
 * element was found and the thing being waited for did not happen. The envelope then says
 * `WaitTimeout` and those are one answer, so a caller cannot tell "I watched the wrong thing" from
 * "I watched the right thing and it did not move" — MEASURED 2026-09-20 win2 (internal `bdef099`):
 * `value_changes` answered `WaitTimeout` at 3065 ms against a control arm's 3064 ms, and the two
 * were the same envelope.
 *
 * The probe writes what it last saw here, and the timeout carries it. The FIRST suggestion branches
 * on it — the only thing that does — because "wait longer" is the wrong first word for a name that
 * matched nothing.
 */
type LastLook = Record<string, unknown>;

/**
 * Replace the record, never merge into it. Writing key by key left a `why` and an `error` from an
 * earlier poll standing beside a later poll's `resolved: true`, so the "last look" was a composite
 * of two polls that contradicted each other (gate 2).
 */
/**
 * Which client answered, and whether the other one was asked first and threw — internal #142.
 *
 * `via` goes on every look, found or not, because the two clients do not name the same control the
 * same way (internal #136), so WHICH of them answered is part of what the answer means.
 * `nativeFailed` appears only when a read fell back mid-call: MEASURED 2026-09-20 win2 (internal
 * `25da27f`), hanging a window's UI thread makes the native call throw while the PowerShell road
 * answers normally, and before this the only trace was a line on the server's stderr. Since internal #144 a native TIMEOUT whose target does not answer WM_NULL does not fall back: `read_unfinished`, `via: "none"`.
 */
function provenance(answer: { via: string; nativeFailed?: string }): Record<string, unknown> {
  return { via: answer.via, ...(answer.nativeFailed !== undefined && { nativeFailed: answer.nativeFailed }) };
}

/**
 * The suggestions the last look earned, in the order the caller can act on them.
 *
 * Built as a list rather than a ternary chain because two of these can be true at once: a read
 * that fell back AND missed is about the vocabulary first and the name second, while a read that
 * fell back and could not find the window is about the window first. The chain could only ever
 * say one of them (internal #142, measured).
 */
function earnedAdvice(look: LastLook): string[] {
  const why = look["why"];
  const fellBack = look["nativeFailed"] !== undefined;
  const answered = look["via"];
  const lines: string[] = [];

  // Said FIRST only where it is the thing to fix: a name that missed on a road the caller did not
  // choose. The two clients name some controls differently (internal #136).
  const vocabulary =
    "This read fell back to the PowerShell UIA client, which names some controls differently from the native engine ('Minimize' against '最小化', and twenty of Notepad's twenty-six elements differ). The name you passed may be the native engine's — check WHICH client's name you are using before changing it; context.lastLook.nativeFailed says why the road changed";
  if (fellBack && answered === "powershell" && why === "element_not_found") lines.push(vocabulary);

  if (why === "window_not_found") {
    lines.push("No window matched target.windowTitle while waiting — the element was never looked for. Check the title with {tool:list_window_titles} before waiting longer or re-checking the element name");
  } else if (why === "element_not_found") {
    lines.push("No element by that name was found while waiting — check target.elementName against what {tool:reidentify_element} returns before waiting longer");
  } else if (why === "no_rectangle") {
    lines.push("The element was found but has no rectangle — it is collapsed, zero-size or offscreen. Bring it into view (scroll it, or expand the panel holding it) rather than waiting longer");
  } else if (why === "unreadable") {
    // Two different things wear this name, and only one of them is about the engine (gate 2):
    // the native road discards the distinction, while the PowerShell road reaches `unreadable`
    // only when the script said something this server does not recognise — and then the words are
    // in `context.lastLook.error`, which the first version of this sentence never mentioned.
    lines.push(answered === "native"
      ? "The read answered 'not there' without saying whether the WINDOW or the ELEMENT was missing. Check the window title first with {tool:list_window_titles}, then the element name — this build's UIA engine cannot tell the two apart"
      : "The UIA client answered with something this server does not recognise — the words are in context.lastLook.error. Read those before changing the target");
  } else if (why === "read_unfinished") {
    lines.push("The read ran out of its own budget before answering, so nothing was observed at all — unlike the other silences, this one is not a statement about the window or the element. Some window on this desktop is answering slowly, not necessarily the one you named. The read's own budget is fixed and a longer timeoutMs buys more attempts rather than a longer look, so this helps only if the slowness passes");
  } else if (why === "read_failed") {
    lines.push("The read itself failed, so nothing was learned about the window or the element — the error is in context.lastLook.error. Retry before changing the target");
  } else if (why === "file_not_found") {
    lines.push("The file did not exist during the wait — check target.path (the app may write its log elsewhere, or only after it starts)");
  } else if (why === "file_unreadable") {
    lines.push("The file could not be read — the error is in context.lastLook.error. Check the path and its permissions");
  } else if (why === "no_match") {
    lines.push("The file was read and no new line matched target.pattern — context.lastLook.offset is how far it was read. Pass that as target.fromOffset to go on from there, or target.fromOffset:0 to search the lines already written");
  } else if (why === "process_running") {
    lines.push("The process was still running at the deadline. Increase timeoutMs, or close the app first");
  }

  // …and NOWHERE ELSE. The same fact used to be said again after every other silence, on the
  // reasoning that a changed road changes what a name MEANS even where the name is not the thing
  // to fix first. Two gate-2 rounds narrowed that trailing line — first off `via: "none"` (no
  // client spoke, so it asserted exactly what `UiaVia`'s own doc says `none` exists to prevent),
  // then off a look that RESOLVED (a `value_changes` wait whose value was read on every poll
  // opened with "the name you passed may be the native engine's" about a name that demonstrably
  // worked, displacing "Increase timeoutMs") — and the third round found the remainder holds no
  // true case at all:
  //
  //   `window_not_found` — the element was never looked for, and a window title is not UIA
  //   vocabulary. `read_unfinished` — nothing was observed. `read_failed`, and `unreadable` on the
  //   PowerShell road — the read failed, so no name missed anything. There the envelope opened
  //   with "nothing was learned about the window or the element" and line two told the caller
  //   their name might be wrong: the same "asserts an observation that never happened" rule this
  //   file states a hundred lines down about `baseline: ""`, one silence over.
  //
  // A MISS is the only look a vocabulary can explain, and `element_not_found` is the only `why`
  // that is one — so the line is said once, above, where it is earned.
  return lines;
}

function write(look: LastLook, seen: Record<string, unknown>): void {
  for (const key of Object.keys(look)) delete look[key];
  Object.assign(look, seen);
}

function probeElementAppears(windowTitle: string, elementName: string | undefined, look: LastLook): () => Promise<{ name: string; controlType?: string; automationId?: string; rect: unknown } | null> {
  return async () => {
    if (!elementName) return null;
    try {
      const answer = await getElementBounds(windowTitle, elementName);
      const bounds = answer.found;
      if (bounds && bounds.boundingRect) {
        // What it RESOLVED, not only that it did: the same read already carries the type and the
        // AutomationId, and a caller that got the wrong element has no other way to see it.
        return {
          name: bounds.name,
          ...(bounds.controlType !== undefined && { controlType: bounds.controlType }),
          ...(bounds.automationId ? { automationId: bounds.automationId } : {}),
          rect: bounds.boundingRect,
        };
      }
      // `resolved` is about the ELEMENT, and the ternary above proves one came back by that name
      // when `bounds` is set — it simply has no rectangle (a collapsed panel, an offscreen control;
      // `uia-bridge.ts` nulls the rect for an empty or infinite one). Calling that "never resolved"
      // put the wrong advice first, which is this change's own defect shape (gate 2).
      // The read's own account of the silence, not this probe's guess at it. `element_not_found`
      // used to be written here for every empty answer, including a window title that matched no
      // window at all (internal #142, measured) — the caller was then told to check a name that
      // was never the problem.
      write(look, bounds
        ? { resolved: true, why: "no_rectangle", ...provenance(answer) }
        : { resolved: false, why: answer.why, ...provenance(answer), ...(answer.error ? { error: answer.error } : {}) });
      return null;
    } catch (e) {
      // A window this server may not act through is a REFUSAL, not a thing that has not happened
      // yet: swallowing it polled the key locker for the whole timeout and answered `WaitTimeout`,
      // while the product has a `WindowExcluded` code that says nothing was done and why.
      //
      // **Rethrown with the code SPELLED INTO THE MESSAGE**, which is how this product carries a
      // declared code out through `failWith`: `classify` reads the message, never the class or the
      // name (`_errors.ts`), so the first version of this rethrow arrived as a bare `ToolError`
      // with no advice at all — the four hand-written `WindowExcluded` lines never fired, and the
      // description had just been corrected to say `ToolError` means a validation error (gate 2).
      // `probeUrlMatches` below does the same with `BrowserNotConnected:`.
      if (e instanceof WindowExcludedError) {
        throw new Error(`WindowExcluded: ${e.message}`, { cause: e });
      }
      // Defensive, not a live road: `getElementBounds` catches everything internally on both
      // clients, so with the exclusion rethrown above nothing else throws here today. It stands for
      // a future producer that does (gate 2).
      write(look, { resolved: false, why: "read_failed", via: "none", error: e instanceof Error ? e.message : String(e) });
      return null;
    }
  };
}

function probeReadyState(_windowTitle?: string): () => Promise<{ ready: true } | null> {
  // For now: ready when the window is visible AND not minimized.
  return async () => {
    if (!_windowTitle) return null;
    const w = findWindow(_windowTitle);
    if (!w) return null;
    if (w.isMinimized) return null;
    return { ready: true };
  };
}

function probeValueChanges(windowTitle: string, elementName: string | undefined, look: LastLook): () => Promise<{ before: string; after: string } | null> {
  let baseline: string | null = null;
  return async () => {
    if (!elementName) return null;
    try {
      const answer = await getElementBounds(windowTitle, elementName);
      const bounds = answer.found;
      // THE DISTINCTION THIS CONDITION COULD NOT MAKE: no element at all, and an element whose
      // value never moved, both ended as `value ?? ""` and then as the same timeout. A missing
      // element is not a value of "" — `resolved` says which, and the baseline says what was being
      // compared against, which the probe has held all along and never returned.
      //
      // ON THE TIMEOUT ROAD ONLY, and the success road keeps a defect of its own that this does not
      // touch (gate 2): a baseline read from a live element, then a window that closes, still reads
      // as `"" !== "draft"` and answers `ok:true` with a change that never happened. `first` is the
      // old `baseline === null` guard renamed, not a fix for it — the first poll never produced
      // that answer either. Filed, not fixed here: saying it costs a shape this change does not
      // carry.
      const resolved = bounds !== null && bounds !== undefined;
      const cur = bounds?.value ?? "";
      const first = baseline === null;
      if (first) baseline = cur;
      // The readings are printed only where there was something to read. `baseline: ""` beside
      // `resolved: false` asserts an observation that never happened, and "" is exactly the value a
      // missing element is not (gate 2, the same shape one level down).
      write(look, resolved
        ? { resolved, baseline, latest: cur, ...provenance(answer) }
        : { resolved, why: answer.why, ...provenance(answer), ...(answer.error ? { error: answer.error } : {}) });
      if (!first && baseline !== null && cur !== baseline) {
        return { before: baseline, after: cur };
      }
      return null;
    } catch (e) {
      if (e instanceof WindowExcludedError) {
        throw new Error(`WindowExcluded: ${e.message}`, { cause: e });
      }
      // Defensive, not a live road: `getElementBounds` catches everything internally on both
      // clients, so with the exclusion rethrown above nothing else throws here today. It stands for
      // a future producer that does (gate 2).
      write(look, { resolved: false, why: "read_failed", via: "none", error: e instanceof Error ? e.message : String(e) });
      return null;
    }
  };
}

function probeTerminalOutput(windowTitle: string, pattern: string, regex: boolean): () => Promise<{ matchedLine: string; marker: string } | null> {
  let lastMarker: string | null = null;
  const matcher = regex
    ? new RegExp(pattern)
    : { test: (s: string) => s.includes(pattern) };
  return async () => {
    if (!terminalReadHook) {
      // Hook not yet wired (terminal.ts not loaded). Treat as no-match.
      return null;
    }
    const r = await terminalReadHook(windowTitle);
    if (!r) return null;
    if (r.marker === lastMarker) return null;
    lastMarker = r.marker;
    const lines = r.text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] ?? "";
      if (matcher.test(line)) {
        return { matchedLine: line, marker: r.marker };
      }
    }
    return null;
  };
}

/**
 * Issue #23: probe the active tab's URL via CDP. `pattern` is matched as
 * a regex when `regex:true`, otherwise as a substring (case-sensitive both
 * ways — use a regex with `i` flag for case-insensitive substring search).
 *
 * When `port` is omitted, uses the port the tab was listed on (`portForTab`, llm22 F13), else the
 * configured CDP port from `desktop-touch-config.json` (`getCdpPort()`), matching how other browser
 * tools resolve their default. Plain `DEFAULT_CDP_PORT` would silently
 * disagree with the configured port and emit BrowserNotConnected even
 * when the browser is connected (Codex PR #58 P1).
 *
 * Returns null while waiting and surfaces a "BrowserNotConnected" error if
 * CDP is unreachable so pollUntil can short-circuit.
 */
function probeUrlMatches(
  pattern: string,
  regex: boolean,
  look: LastLook,
  port?: number,
  tabId?: string,
): () => Promise<{ url: string } | null> {
  const matcher = regex ? new RegExp(pattern) : null;
  // The tab's own port when none is given (gate 2 on #776, llm22 F13).
  const effectivePort = port ?? portForTab(tabId);
  let looks = 0;
  return async () => {
    const first = looks++ === 0;
    try {
      const url = (await evaluateInTab("location.href", tabId ?? null, effectivePort)) as string | null;
      if (typeof url !== "string") {
        write(look, {});
        return null;
      }
      // Cleared, not filled: the URL can carry an OAuth code, and only a page that did not answer
      // is worth saying on a timeout.
      write(look, {});
      const matched = matcher ? matcher.test(url) : url.includes(pattern);
      return matched ? { url } : null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (TAB_NOT_FOUND.test(msg)) {
        if (first) throw tabNotFound(tabId, effectivePort, err);
        write(look, { error: "the tab closed during the wait" });
        return null;
      }
      // A CDP call that did not answer in time is a page that is slow to answer (a script holding
      // its thread, a dialog open), not a browser that is gone. Read as BrowserNotConnected, a busy
      // page ended the wait at 15 s with "re-attach via browser_open" against a live connection.
      // The bridge's exact prefix, as maybeBrowserEvalTimeoutFailure (browser.ts) keys off it.
      if (msg.startsWith("CDP timeout:")) {
        write(look, { error: msg });
        return null;
      }
      if (CLOSED_SESSION.test(msg)) return afterClosedSession(look, tabId, effectivePort, msg, err);
      if (/not connected|econnrefused|cdp/i.test(msg)) {
        if (msg.startsWith("BrowserNotConnected:")) throw err;
        throw new Error("BrowserNotConnected: " + msg, { cause: err });
      }
      // Every road out writes the record, so an earlier poll's CDP timeout is not reported as the
      // last look after later polls answered (/code-review).
      write(look, {});
      return null;
    }
  };
}

function probeElementMatches(
  by: "text" | "regex" | "role" | "ariaLabel",
  pattern: string,
  look: LastLook,
  port?: number,
  tabId?: string,
  scope?: string
): () => Promise<{ selector: string; text: string } | null> {
  let looks = 0;
  return async () => {
    const first = looks++ === 0;
    if (!browserSearchHook) return null;
    try {
      const results = await browserSearchHook({ port, tabId, by, pattern, scope });
      write(look, {});
      if (results.length > 0) {
        return { selector: results[0]!.selector, text: results[0]!.text };
      }
      return null;
    } catch (err) {
      if (err instanceof BrowserSearchFailure) {
        const { code, detail } = err;
        // The words after the last "<code>: " (failWith writes "browser_search failed: <Code>: …").
        const words = detail.includes(`${code}: `) ? detail.slice(detail.lastIndexOf(`${code}: `) + code.length + 2) : detail;
        // What never compiles never will: answered at once, with the code first so the words are not read
        // for one. browser_search answers an invalid regex as BrowserSearchNoResults, with its own prefix.
        // First, since its words carry the pattern, which can hold anything below (codex on #1044).
        if (detail.startsWith("browser_search: InvalidRegex")) {
          throw new Error("InvalidArgs: target.pattern is not a valid regular expression", { cause: err });
        }
        // A browser that is gone: answered at once. A session that closed under the poll is told apart by
        // the tab list, as url_matches does. The bridge's own words, matched where failWith puts them, not
        // anywhere in the text.
        if (code === "BrowserNotConnected") throw new Error(`BrowserNotConnected: ${words}`, { cause: err });
        const bridgeWords = detail.replace(/^browser_search failed: /, "");
        if (CLOSED_SESSION.test(bridgeWords)) return afterClosedSession(look, tabId, port ?? portForTab(tabId), bridgeWords, err);
        if (TAB_NOT_FOUND.test(bridgeWords)) {
          if (first) throw tabNotFound(tabId, port ?? portForTab(tabId), err);
          write(look, { error: "the tab closed during the wait" });
          return null;
        }
        if (/is not a valid selector/.test(detail)) {
          throw new Error("InvalidArgs: target.scope is not a valid CSS selector", { cause: err });
        }
        // A CDP call that timed out (a busy page), a scope that matches nothing yet, anything else: may
        // pass, so waited past and named on the timeout. A CDP timeout is kept from its own prefix, as
        // url_matches records it.
        const cdp = detail.indexOf("CDP timeout:");
        write(look, { error: cdp >= 0 ? detail.slice(cdp) : `${code}: ${words}` });
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      // Bubble up "browser not connected" — no point polling against a dead CDP.
      if (/not connected|econnrefused|cdp/i.test(msg)) {
        if (msg.startsWith("BrowserNotConnected:")) throw err;
        throw new Error("BrowserNotConnected: " + msg, { cause: err });
      }
      write(look, { error: msg });
      return null;
    }
  };
}

/** file_contains: the longest line handed back (a log line, not a page of text). */
const MAX_LINE = 500;
/** file_contains: bytes read in one look, read in chunks of CHUNK, so a backlog is gone through within a few looks. */
const LOOK_BYTES = 16 << 20;
const CHUNK = 1 << 20;
/** file_contains: a "line" longer than this with no newline is let go of, so one-line files do not grow without end. */
const MAX_CARRY = 1 << 20;

/**
 * Public #1069 — `file_contains`: a line matching the pattern is written to a file (an app's own log, which is not in a
 * terminal pane). Only lines written after `fromOffset` are looked at: by default the file's end when the wait starts
 * (read on the first look, inside the deadline), so it waits for a line to APPEAR; `fromOffset: 0` searches what is
 * already there too. It answers the first matching line (cut to MAX_LINE characters) and the byte offset after it, to
 * wait for the next one from there. It reads and never writes. Like terminal(action='run'), which this server already
 * has, it reads whatever file the server's account can read: it is a read, and a client grants it as one.
 *
 * Lines are found in the bytes (0x0A, or 0x0A 0x00 at an even offset in UTF-16LE), and each is decoded on its own, so
 * the offsets are byte-exact whatever the encoding (a CP932 log decodes with replacement characters but keeps its
 * offsets). UTF-16LE is told by the byte-order mark at the file's start. A file not there yet is waited for; a file
 * that was replaced (another inode or birth time), shrank, or was rewritten in place (the bytes last read are no longer
 * where they were) is read again from its start. A last line without a
 * newline is tried only once the whole file has been read and the line stayed the same for a look, so a line still
 * being written, or cut by a chunk, is not matched half-way.
 */
function probeFileContains(path: string, matcher: { test(s: string): boolean }, fromOffset: number | undefined, look: LastLook): () => Promise<{ path: string; matchedLine: string; offset: number } | null> {
  let offset = -1;          // next byte to read; -1 until the first look
  let lineStart = 0;        // byte offset where `carry` starts
  let carry = Buffer.alloc(0);
  let lastTail: string | null = null;
  /** After a line too long to keep was let go of: the rest of it, up to its newline, is not a line of its own. */
  let skipping = false;
  let enc: "utf8" | "utf16le" | null = null;
  let identity = "";
  /** The last bytes read before `offset`: a file rewritten in place (same inode, truncated and written again) no longer has them there. */
  let anchor = Buffer.alloc(0);
  const cut = (line: string) => (line.length > MAX_LINE ? line.slice(0, MAX_LINE) + "…" : line);
  const decode = (b: Buffer) => {
    const t = b.toString(enc ?? "utf8");
    return t.endsWith("\r") ? t.slice(0, -1) : t;
  };
  const newlineAt = (b: Buffer, from: number): number => {
    if (enc === "utf16le") {
      for (let k = from + ((lineStart + from) % 2); k + 1 < b.length; k += 2) if (b[k] === 0x0a && b[k + 1] === 0x00) return k;
      return -1;
    }
    return b.indexOf(0x0a, from);
  };
  const reset = () => { offset = 0; lineStart = 0; carry = Buffer.alloc(0); lastTail = null; enc = null; anchor = Buffer.alloc(0); skipping = false; };
  return async () => {
    // Opened first and asked through the handle, so what is measured is what is read (CodeQL js/file-system-race).
    let fh;
    try {
      fh = await fsOpen(path, "r");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EISDIR") throw new Error(`InvalidArgs: target.path is a folder, not a file: ${JSON.stringify(path)}`, { cause: e });
      write(look, code === "ENOENT" ? { why: "file_not_found" } : { why: "file_unreadable", error: String(e) });
      if (offset < 0 && code === "ENOENT") offset = fromOffset ?? 0;
      return null;
    }
    let size: number;
    try {
      const st = await fh.stat();
      if (st.isDirectory()) throw new Error(`InvalidArgs: target.path is a folder, not a file: ${JSON.stringify(path)}`);
      const id = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
      if (offset < 0) { offset = fromOffset ?? st.size; lineStart = offset; identity = id; }
      if (id !== identity || st.size < offset) { reset(); identity = id; }
      if (anchor.length > 0) {
        const now = Buffer.alloc(anchor.length);
        const { bytesRead } = await fh.read(now, 0, anchor.length, offset - anchor.length);
        if (bytesRead !== anchor.length || !now.equals(anchor)) reset();
      } else if (offset > 0) {
        // Starting mid-file: what is before the start is the anchor, so a rewrite before anything new is read is seen.
        const n = Math.min(64, offset);
        const first = Buffer.alloc(n);
        const { bytesRead } = await fh.read(first, 0, n, offset - n);
        anchor = Buffer.from(first.subarray(0, bytesRead));
      }
      if (enc === null) {
        const head = Buffer.alloc(3);
        const { bytesRead } = await fh.read(head, 0, 3, 0);
        // Decided only once the header can be read whole (codex on #1071): a log empty when the wait starts may yet
        // open with a UTF-16LE mark, and a UTF-8 mark may arrive in two writes.
        // Only bytes that could still be the start of a mark wait (codex on #1071: a status file holding "1" is read).
        const undecided = bytesRead === 0
          || (bytesRead === 1 && (head[0] === 0xff || head[0] === 0xef))
          || (bytesRead === 2 && head[0] === 0xef && head[1] === 0xbb);
        if (undecided) { write(look, { why: "no_match", offset: lineStart }); return null; }
        enc = bytesRead >= 2 && head[0] === 0xff && head[1] === 0xfe ? "utf16le" : "utf8";
        const bom = enc === "utf16le" ? 2 : bytesRead === 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
        if (offset < bom) { offset = bom; lineStart = bom; }
      }
      let budget = Math.min(st.size - offset, LOOK_BYTES);
      while (budget > 0) {
        const buf = Buffer.alloc(Math.min(budget, CHUNK));
        const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        budget -= bytesRead;
        anchor = Buffer.from(Buffer.concat([anchor, buf.subarray(0, bytesRead)]).subarray(-64));
        let b = Buffer.concat([carry, buf.subarray(0, bytesRead)]);
        let from = 0;
        if (skipping) {
          // The rest of a let-go line (codex on #1071: its suffix "ready" is not a line "ready").
          const nl = newlineAt(b, 0);
          // A UTF-16LE newline's 0x0A may have come without its 0x00 yet (codex on #1071): its last byte is kept.
          const keep = enc === "utf16le" ? 1 : 0;
          if (nl < 0) { lineStart += b.length - keep; carry = Buffer.from(b.subarray(b.length - keep)); continue; }
          from = nl + (enc === "utf16le" ? 2 : 1);
          skipping = false;
        }
        for (let nl = newlineAt(b, from); nl >= 0; nl = newlineAt(b, from)) {
          const width = enc === "utf16le" ? 2 : 1;
          const line = decode(b.subarray(from, nl));
          const end = lineStart + nl + width;
          if (matcher.test(line)) return { path, matchedLine: cut(line), offset: end };
          from = nl + width;
        }
        lineStart += from;
        b = b.subarray(from);
        if (b.length > MAX_CARRY) {
          const keep = enc === "utf16le" ? 1 : 0;
          lineStart += b.length - keep;
          b = b.subarray(b.length - keep);
          skipping = true;
        }
        carry = Buffer.from(b);
      }
      size = st.size;
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("InvalidArgs:")) throw e;
      write(look, { why: "file_unreadable", error: String(e) });
      return null;
    } finally {
      await fh.close().catch(() => undefined);
    }
    // A last line with no newline: only when the file was read to its end and the line stayed as it was for a look.
    // Not while the rest of a let-go line is being skipped: what is kept then is part of it (codex on #1071).
    if (offset >= size && carry.length > 0 && !skipping) {
      const tail = decode(carry);
      if (tail === lastTail && matcher.test(tail)) return { path, matchedLine: cut(tail), offset: lineStart + carry.length };
      lastTail = tail;
    } else {
      lastTail = null;
    }
    write(look, { why: "no_match", offset: lineStart });
    return null;
  };
}

/**
 * Public #1069 — `process_exited`: the process with `pid` (or the one owning the window `windowTitle`, resolved when
 * the wait starts) is gone. A pid the OS gave to a newer process counts as gone: on Windows the start time read at the
 * start must still match. The exit code is not known: this server did not start the process, so it is not its parent.
 */
function probeProcessExited(pid: number, startTimeMs: number, look: LastLook): () => Promise<{ pid: number; exited: true; exitCode: null; exitCodeUnavailable: string } | null> {
  const gone = { pid, exited: true as const, exitCode: null, exitCodeUnavailable: "this server did not start the process, so its exit code cannot be read" };
  return async () => {
    try {
      process.kill(pid, 0);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return gone;
      // EPERM: it exists and is not ours to signal. Anything else is not an answer about the process.
      if (code !== "EPERM") throw new Error(`InvalidArgs: target.pid ${pid} cannot be looked up (${String(code ?? e)})`, { cause: e });
    }
    if (startTimeMs > 0) {
      const now = getProcessIdentityByPid(pid).processStartTimeMs;
      if (now > 0 && now !== startTimeMs) return gone;
    }
    write(look, { why: "process_running", pid });
    return null;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler
// ─────────────────────────────────────────────────────────────────────────────

type WaitArgs = {
  condition:
    | "window_appears" | "window_disappears" | "focus_changes" | "value_changes"
    | "element_appears" | "ready_state" | "terminal_output_contains" | "element_matches"
    | "url_matches" | "file_contains" | "process_exited";
  target: {
    windowTitle?: string;
    elementName?: string;
    elementSelector?: string;
    pattern?: string;
    regex?: boolean;
    scope?: string;
    port?: number;
    tabId?: string;
    by?: "text" | "regex" | "role" | "ariaLabel";
    fromHwnd?: string;
    path?: string;
    fromOffset?: number;
    pid?: number;
  };
  timeoutMs: number;
  intervalMs: number;
};

export const waitUntilHandler = async ({ condition, target, timeoutMs, intervalMs }: WaitArgs): Promise<ToolResult> => {
  try {
    let probe: () => Promise<unknown | null>;
    let interval = intervalMs;
    /** internal #137 — what the probe last saw, read only when the wait times out. */
    const lastLook: LastLook = {};

    switch (condition) {
      case "window_appears":
        if (!target.windowTitle) {
          return failWith("target.windowTitle is required for window_appears", "wait_until");
        }
        probe = probeWindowAppears(target.windowTitle);
        break;
      case "window_disappears":
        if (!target.windowTitle) {
          return failWith("target.windowTitle is required for window_disappears", "wait_until");
        }
        probe = probeWindowDisappears(target.windowTitle);
        break;
      case "focus_changes":
        probe = probeFocusChanges(target.fromHwnd);
        break;
      case "element_appears":
        if (!target.windowTitle || !target.elementName) {
          return failWith("target.windowTitle and target.elementName are required for element_appears", "wait_until");
        }
        probe = probeElementAppears(target.windowTitle, target.elementName, lastLook);
        // UIA probe spawns PS (~300ms each) — clamp interval to 500ms to avoid
        // saturating PowerShell startup cost with rapid polls.
        interval = Math.max(intervalMs, 500);
        break;
      case "value_changes":
        if (!target.windowTitle || !target.elementName) {
          return failWith("target.windowTitle and target.elementName are required for value_changes", "wait_until");
        }
        probe = probeValueChanges(target.windowTitle, target.elementName, lastLook);
        interval = Math.max(intervalMs, 500);
        break;
      case "ready_state":
        probe = probeReadyState(target.windowTitle);
        break;
      case "terminal_output_contains":
        if (!target.windowTitle || !target.pattern) {
          return failWith("target.windowTitle and target.pattern are required for terminal_output_contains", "wait_until");
        }
        if (!terminalReadHook) {
          return failWith(
            "terminal(action='read') hook not registered (terminal tools may not be loaded)",
            "wait_until"
          );
        }
        probe = probeTerminalOutput(target.windowTitle, target.pattern, target.regex ?? false);
        interval = Math.max(intervalMs, 500); // terminal output benefits from longer interval
        break;
      case "url_matches":
        // Issue #23: wait for the active tab's URL to match a pattern.
        // SPA route changes / redirects / OAuth flows produce a URL change
        // before the DOM stabilises — polling location.href is the cheap,
        // reliable signal.
        if (!target.pattern) {
          return failWith("target.pattern is required for url_matches", "wait_until");
        }
        probe = probeUrlMatches(target.pattern, target.regex ?? false, lastLook, target.port, target.tabId);
        break;
      case "element_matches":
        if (!target.by || !target.pattern) {
          return failWith("target.by and target.pattern are required for element_matches", "wait_until");
        }
        if (!browserSearchHook) {
          return failWith(
            "browser_search hook not registered (browser tools may not be loaded)",
            "wait_until"
          );
        }
        probe = probeElementMatches(target.by, target.pattern, lastLook, target.port, target.tabId, target.scope);
        break;
      case "file_contains": {
        if (!target.path || !target.pattern) {
          return failCode("InvalidArgs", "target.path and target.pattern are required for file_contains", { suggest: ["Pass target.path (an absolute path) and target.pattern"] });
        }
        if (!isAbsolute(target.path)) {
          return failCode("InvalidArgs", `target.path must be an absolute path: ${JSON.stringify(target.path)}`, { suggest: ["Pass the file's full path, as the app writes it"] });
        }
        let matcher: { test(s: string): boolean };
        if (target.regex) {
          try { matcher = new RegExp(target.pattern); } catch (e) {
            return failCode("InvalidArgs", `target.pattern is not a valid regular expression: ${(e as Error).message}`, { suggest: ["Fix the pattern, or drop target.regex to match it as plain text"] });
          }
        } else {
          const p = target.pattern;
          matcher = { test: (s: string) => s.includes(p) };
        }
        // The file is first read by the first look, inside the deadline (a slow share answers within timeoutMs too).
        probe = probeFileContains(target.path, matcher, target.fromOffset, lastLook);
        break;
      }
      case "process_exited": {
        let pid = target.pid;
        if (pid === undefined && target.windowTitle) {
          const w = findWindow(target.windowTitle);
          if (!w) {
            return failCode("WindowNotFound", `process_exited: no window matches ${JSON.stringify(target.windowTitle)}, so there is no process to wait for`, {
              suggest: ["Check the title with {tool:list_window_titles}, or pass target.pid", "If the window has already closed, its process may already have exited: check with {tool:list_window_titles} before waiting on it again"],
            });
          }
          pid = getWindowProcessId(w.hwnd);
          if (!pid) {
            return failCode("WindowNotFound", `process_exited: the window ${JSON.stringify(w.title)} closed, or its process could not be read, as it was found`, {
              suggest: ["The window closed as it was found, so its process may already have exited. Pass target.pid to wait on the process itself"],
            });
          }
        }
        if (!pid) {
          return failCode("InvalidArgs", "target.pid or target.windowTitle is required for process_exited", { suggest: ["Pass target.pid, or target.windowTitle for the process that owns that window"] });
        }
        probe = probeProcessExited(pid, getProcessIdentityByPid(pid).processStartTimeMs, lastLook);
        break;
      }
      default: {
        const _exhaust: never = condition;
        return failWith(`Unsupported condition: ${String(_exhaust)}`, "wait_until");
      }
    }

    const r = await pollUntil(probe, { intervalMs: interval, timeoutMs });
    if (r.ok) {
      return ok({ ok: true, condition, elapsedMs: r.elapsedMs, observed: r.value });
    }

    // Copied now: a poll dropped at the deadline still runs and may write the record after this.
    const look: LastLook = { ...lastLook };
    const unfinished = r.unfinishedPollMs;
    const slowPage = typeof look["error"] === "string" && look["error"].startsWith("CDP timeout:");
    return failCode(
      "WaitTimeout",
      `wait_until(${condition}) timed out after ${r.elapsedMs}ms`,
      {
        // internal #137 — the first suggestion is the one the last look earned. "Increase timeoutMs"
        // is the right advice for a thing that has not happened YET, and the wrong advice for a
        // name that matched nothing: waiting longer for an element that was never there is the
        // recovery a caller would otherwise try three times.
        suggest: [
          // The ground is `why`, not `resolved`: an element that was found and has no rectangle IS
          // resolved, and telling its caller to re-check the name sends them to a tool that does not
          // list it either (gate 2). The tool is named by capability, so the sentence says
          // `get_ui_elements` at the kill-switch corner where `desktop_discover` is not registered.
          //
          // internal #142 — `window_not_found` and `unreadable` used to arrive here spelled
          // `element_not_found`, so a wait against a title that matches NO WINDOW was answered
          // with "check target.elementName" (measured 2026-09-20 win2). The element name was never
          // the problem, and no amount of re-reading it would have been.
          // internal #142 — one line per silence, and the ORDER decided by what the caller can
          // act on. MEASURED 2026-09-20 win2 (internal `c4374e9`): with an unrelated window hung,
          // the native read throws, the PowerShell road COMPLETES, and it genuinely has no element
          // called `最小化` — it calls that control `Minimize`. So `element_not_found` is TRUE and
          // "check target.elementName" is the wrong recovery: the name was right and the ROAD was
          // wrong. The first round put the vocabulary line second and the machine showed an
          // envelope opening with advice that could not work.
          // First only when NO look answered in the whole wait: then nothing was observed at all.
          // A last look cut after others answered is often an ordinary read that started near the
          // deadline, so it is said after the advice the earlier looks earned (/code-review).
          ...(unfinished !== undefined && r.answeredPolls === 0
            ? [`No look answered within timeoutMs (the first had run ${unfinished}ms), so nothing was observed. The window or page is answering slowly — a page busy with a script or holding a dialog does this`]
            : []),
          ...(slowPage
            ? ["The page did not answer within the CDP call's own 15 s, so it was not read — it is busy (a script holding it, or a dialog open). Wait for it or close the dialog before waiting again"]
            : []),
          ...earnedAdvice(look),
          ...(unfinished !== undefined && r.answeredPolls > 0
            ? [`The last look was still running when timeoutMs ran out (it had run ${unfinished}ms)${Object.keys(look).length > 0 ? "; context.lastLook is the one before it" : ""}`]
            : []),
          "Increase timeoutMs",
          "Verify the target is correct",
          "Inspect intermediate state with screenshot(detail='meta')",
        ],
        context: {
          condition, target, timeoutMs,
          // What the last poll saw. Absent when the probe had nothing to say (a condition that does
          // not look at an element), rather than an empty object that reads as "it saw nothing".
          ...(Object.keys(look).length > 0 ? { lastLook: look } : {}),
          ...(unfinished !== undefined ? { lastPoll: { answered: false, ranMs: unfinished } } : {}),
        },
      },
    );
  } catch (err) {
    return failWith(err, "wait_until", { condition, target });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Registration
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Walking skeleton expansion phase swimlane 2 (L5 query tool wrapper):
 * `wait_until` is wrapped via `makeQueryWrapper`. PR #122 screenshot 同型
 * pattern (read-only condition polling、L1 events 不発、causedByProjector
 * 省略 fast path)。
 */
export const waitUntilRegistrationSchema = withEnvelopeIncludeSchema(waitUntilSchema);

export const waitUntilRegistrationHandler = makeQueryWrapper(
  waitUntilHandler as (args: Record<string, unknown>) => Promise<ToolResult>,
  "wait_until",
  {
    causedByProjector: genericQueryCausedByProjector,
    getSessionId: defaultQuerySessionId,
  },
);

export function registerWaitUntilTool(server: McpServer): void {
  server.tool(
    "wait_until",
    buildDesc({
      purpose: "Server-side poll for an observable condition — replaces run_macro({sleep:N}) and screenshot-polling loops.",
      details: "condition selects what to watch: window_appears/window_disappears (target.windowTitle required), focus_changes (optional target.fromHwnd), element_appears/value_changes (target.windowTitle + target.elementName required, UIA; min 500ms interval, except before the last look), ready_state (target.windowTitle; visible + not minimized), terminal_output_contains (target.windowTitle + target.pattern required [+target.regex:true], needs terminal tools loaded), element_matches (target.by + target.pattern required, needs browser tools loaded), url_matches (target.pattern required [+target.regex:true]; matches the active tab's location.href via CDP — use for SPA route changes, redirects, OAuth flows), file_contains (target.path + target.pattern: a new line in a file, e.g. an app's log), process_exited (target.pid or target.windowTitle). Returns {ok:true, elapsedMs, observed} on success. timeoutMs default 5000 (max 60000).",
      prefer: "Use terminal_output_contains to detect CLI command completion. Use element_matches for browser DOM readiness after navigation.",
      caveats: "element_matches/url_matches need a browser CDP connection (browser_open first). On timeout: {ok:false, code:'WaitTimeout', error, suggest:[...]}; suggest[] may open with a line earned by the last poll — read it, do not index. element_appears/value_changes spawn a UIA process per poll and on timeout return context.lastLook: did the element resolve, why not, and for value_changes baseline/latest — the field's VALUE, so a masked credential arrives as mask characters; for url_matches and element_matches, context.lastLook.error says why the last read failed (CDP timeout, a scope matching nothing). For any condition, a poll unfinished at timeoutMs gives context.lastPoll {answered:false, ranMs}. Other codes: 'InvalidArgs' (a regex or scope that won't compile, an unknown tabId), 'ToolError' (validation / missing hook — read the message), 'BrowserNotConnected' (re-attach via browser_open), 'WindowNotFound' (process_exited: no window by that title), and 'WindowExcluded' for a target this server may not act through, answered at once rather than polled. Branch on code.",
      examples: [
        "wait_until({condition:'window_appears', target:{windowTitle:'Save As'}, timeoutMs:10000})",
        "wait_until({condition:'terminal_output_contains', target:{windowTitle:'Terminal', pattern:'$ '}, timeoutMs:30000})",
        "wait_until({condition:'element_matches', target:{by:'text', pattern:'Submit', scope:'#checkout-form'}})",
        "wait_until({condition:'url_matches', target:{pattern:'/dashboard'}, timeoutMs:15000})",
        "wait_until({condition:'url_matches', target:{pattern:'^https://app\\\\.example\\\\.com/orders/[0-9]+$', regex:true}})",
        "wait_until({condition:'process_exited', target:{windowTitle:'Installer'}, timeoutMs:30000})",
        "wait_until({condition:'file_contains', target:{path:'C:\\\\app\\\\log\\\\app.log', pattern:'ready'}, timeoutMs:30000})",
      ],
    }),
    waitUntilRegistrationSchema,
    waitUntilRegistrationHandler as typeof waitUntilHandler
  );
}
