import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildDesc } from "./_types.js";
import type { ToolResult } from "./_types.js";
import { coercedBooleanWithDefault } from "./_coerce.js";
import { getCdpPort } from "../utils/desktop-config.js";
import { withRichNarration } from "./_narration.js";
import {
  makeCommitWrapper,
  withEnvelopeIncludeForUnion,
  flattenUnionToObjectSchema,
  parseActionArgsOrFail,
} from "./_envelope.js";

// Internal handlers imported from existing files (retained as internal exports)
import { scrollHandler as rawScrollHandler } from "./mouse.js";
import { scrollToElementHandler } from "./scroll-to-element.js";
import { smartScrollHandler } from "./smart-scroll.js";
import { scrollCaptureHandler } from "./scroll-capture.js";
import { scrollReadHandler } from "./scroll-read.js";

const _defaultPort = getCdpPort();

// ─────────────────────────────────────────────────────────────────────────────
// Dispatcher schema (discriminated union)
// ─────────────────────────────────────────────────────────────────────────────

export const scrollSchema = z.discriminatedUnion("action", [
  // action='raw' — raw mouse-wheel scroll (was: scroll)
  z.object({
    action: z.literal("raw"),
    direction: z.enum(["up", "down", "left", "right"]).describe("Scroll direction"),
    amount: z.coerce.number().int().min(1).max(1000).default(3).describe("Number of scroll notches (default 3, max 1000). One notch = one physical wheel detent on every dispatch path. Count screenfuls, not lines: ≈10 notches move one screenful, so amount:3 (default) is about a third of a screen. UIA-capable apps (Notepad, Explorer, WPF) step ≈1/10 of the window's visible area per notch; browsers and WebView-based apps (Chrome, Electron, Tauri) move ≈100 px per notch. Exact distance depends on the app, the window size and the OS wheel-speed setting. The 1000-notch ceiling exists because each notch is dispatched as real wheel input; to reach a specific place in a long document use action='to_element' or action='smart' instead of a huge amount."),
    x: z.coerce.number().optional().describe("X coordinate to scroll at (moves cursor there first)"),
    y: z.coerce.number().optional().describe("Y coordinate to scroll at"),
    speed: z.coerce.number().optional().describe("Cursor movement speed in px/sec (0=teleport, omit=default)"),
    homing: coercedBooleanWithDefault(true).describe("Apply window-movement homing correction to (x,y) before scrolling. Default true."),
    windowTitle: z.string().optional().describe("Partial window title. With x/y (and homing on), the server brings this window forward before moving the cursor; without x/y it is not focused, and the wheel is sent to it."),
    hwnd: z.string().optional().describe("Direct window handle ID (takes precedence over windowTitle)."),
  }),
  // action='to_element' — scroll element into viewport (was: scroll_to_element)
  z.object({
    action: z.literal("to_element"),
    name: z.string().optional().describe(
      "Partial name/label of the element (UIA name match). Use for native app elements. " +
      "At least one of name or selector must be provided."
    ),
    selector: z.string().optional().describe(
      "CSS selector for the element (Chrome/Edge only). " +
      "At least one of name or selector must be provided."
    ),
    windowTitle: z.string().optional().describe(
      "Partial window title (required for native path when name is used)"
    ),
    block: z.enum(["start", "center", "end", "nearest"]).default("center").describe(
      "Vertical alignment after scroll — start/center/end/nearest (Chrome path only, default: center)"
    ),
    tabId: z.string().optional().describe("Tab ID (Chrome path only). Omit for first page tab."),
    port: z.coerce.number().int().min(1).max(65535).default(_defaultPort).describe(
      `CDP port for Chrome path (default ${_defaultPort})`
    ),
  }),
  // action='smart' — smart scroll with multi-strategy fallback (was: smart_scroll)
  z.object({
    action: z.literal("smart"),
    target: z.string().min(1).describe(
      "CSS selector (Chrome/Edge) or partial UIA name (native apps). " +
      "For CDP path, must be a valid CSS selector (starts with #, ., tag, or [ ). " +
      "For UIA path, a partial name match against element Name property."
    ),
    windowTitle: z.string().optional().describe(
      "Partial window title. Required for UIA and image paths. For CDP path, optional."
    ),
    tabId: z.string().optional().describe("CDP tab ID (Chrome path only). Omit for first page tab."),
    port: z.coerce.number().int().min(1).max(65535).default(_defaultPort).describe(
      `CDP port (default ${_defaultPort})`
    ),
    strategy: z.enum(["auto", "cdp", "uia", "image"]).default("auto").describe(
      "auto (default): try CDP → UIA → image in order. cdp: Chrome/Edge only. uia: native Windows UIA. image: image + Win32 binary-search."
    ),
    direction: z.enum(["into-view", "up", "down", "left", "right"]).default("into-view").describe(
      "Scroll direction. into-view: scroll until target element is visible (default). Other values scroll unconditionally."
    ),
    inline: z.enum(["start", "center", "end", "nearest"]).default("center").describe(
      "Vertical alignment after scroll (CDP path). Default: center."
    ),
    maxDepth: z.number().int().min(1).max(10).default(3).describe(
      "Max number of ancestor scroll containers to walk. Default 3."
    ),
    retryCount: z.number().int().min(1).max(4).default(3).describe(
      "Max scroll attempts (image path binary-search). Default 3, cap 4."
    ),
    verifyWithHash: coercedBooleanWithDefault(false).describe(
      "Verify scroll effectiveness via perceptual hash comparison. Automatically enabled for image path."
    ),
    virtualIndex: z.number().int().min(0).optional().describe(
      "Target row index in a virtualised list (0-based). Enables direct TanStack/data-index seeking."
    ),
    virtualTotal: z.number().int().min(1).optional().describe(
      "Total row count in a virtualised list. Required when virtualIndex is set."
    ),
    expandHidden: coercedBooleanWithDefault(false).describe(
      "Scroll even when an overflow:hidden box, or a page locked by html/body overflow:hidden (an open dialog does this), would have to move to show the target (refused by default: a person cannot scroll it). The page's CSS is not changed."
    ),
    hint: z.enum(["above", "below", "left", "right"]).optional().describe(
      "Scroll direction hint for binary-search (image path). Seeds lo/hi bounds to reduce attempts."
    ),
  }),
  // action='capture' — full-page stitched image (was: scroll_capture)
  z.object({
    action: z.literal("capture"),
    windowTitle: z
      .string()
      .describe("Partial title of the window to capture (case-insensitive match)"),
    direction: z
      .enum(["down", "right"])
      .default("down")
      .describe(
        "Scroll direction: 'down' (vertical, uses Page Down key) or 'right' (horizontal, uses mouse scroll). Default 'down'."
      ),
    maxScrolls: z
      .coerce.number()
      .int()
      .min(1)
      .max(30)
      .default(10)
      .describe("Maximum scroll iterations before stopping (default 10, max 30)"),
    scrollDelayMs: z
      .coerce.number()
      .int()
      .min(100)
      .max(3000)
      .default(400)
      .describe(
        "Milliseconds to wait after each scroll for rendering to settle (default 400). Increase for slow/animated pages."
      ),
    maxWidth: z
      .coerce.number()
      .int()
      .positive()
      .default(1280)
      .describe(
        "Max size of the short edge of the final image (default 1280). " +
        "For 'down': caps the image width; height is unconstrained. " +
        "For 'right': caps the image height; width is unconstrained."
      ),
  }),
  // action='read' — scroll + OCR + dedupe: returns stitched text of a long document
  z.object({
    action: z.literal("read"),
    windowTitle: z
      .string()
      .describe("Partial window title to focus and OCR (case-insensitive match)."),
    maxPages: z
      .coerce.number()
      .int()
      .min(1)
      .max(50)
      .default(20)
      .describe("Maximum number of scroll steps / OCR pages (default 20, max 50)."),
    scrollKey: z
      .enum(["PageDown", "Space", "ArrowDown"])
      .default("PageDown")
      .describe(
        "Key sent to scroll one page. PageDown (default): full-page scroll for most apps. " +
        "Space: web/PDF readers. ArrowDown: line-by-line slow scroll."
      ),
    scrollDelayMs: z
      .coerce.number()
      .int()
      .min(100)
      .max(3000)
      .default(400)
      .describe("Milliseconds to wait after each scroll for rendering to settle (default 400)."),
    stopWhenNoChange: coercedBooleanWithDefault(true)
      .describe(
        "Stop automatically when two consecutive pages yield no new lines after deduplication " +
        "(page-end detection). Default true."
      ),
    language: z
      .string()
      .optional()
      .describe(
        "OCR language code (e.g. 'ja', 'en', 'zh'). Omit to use the server's OCR language (DESKTOP_TOUCH_OCR_LANG, else the Windows locale's). Pass the page's " +
        "language when it differs. Windows reads with an installed OCR pack only: when the one asked for has none, " +
        "the reply's language names the one that read, with a warning."
      ),
  }),
]);

export type ScrollArgs = z.infer<typeof scrollSchema>;

export const scrollDispatchHandler = async (args: ScrollArgs): Promise<ToolResult> => {
  // ADR-018 Phase 2a — strict per-action gate (§2.5.2). The registered wire
  // schema is the flat `flattenUnionToObjectSchema` output; re-parse against
  // the real (include-injected) union so per-action constraints still apply.
  const parsed = parseActionArgsOrFail<ScrollArgs>(scrollUnionWithInclude, args, "scroll");
  if (!parsed.ok) return parsed.result;
  const a = parsed.value;
  switch (a.action) {
    case "raw":
      return rawScrollHandler(a);
    case "to_element":
      return scrollToElementHandler(a);
    case "smart":
      return smartScrollHandler(a);
    case "capture":
      return scrollCaptureHandler(a);
    case "read":
      return scrollReadHandler(a);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Registration
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Walking skeleton expansion phase swimlane 1 (L5 commit tool wrapper):
 * `scroll` is wrapped via `makeCommitWrapper` (lease-less commit variant —
 * `leaseValidator` omitted; scroll dispatches to wheel/UIA/CDP/OCR
 * actions without a lease 4-tuple, mirroring PR #123 keyboard / PR #126
 * clipboard discriminatedUnion (3b) family pattern).
 *
 * `withRichNarration` (inner) → `makeCommitWrapper` (outer):
 *   - withRichNarration enriches the handler's ToolResult with post.* state
 *     (rich-narrate UIA-diff path is unreachable since `narrate` isn't in
 *     the scroll schema — falls through to withPostState only)
 *   - makeCommitWrapper handles L1 ToolCallStarted/Completed push +
 *     envelope assembly + compat hoist + tool_call_id seq
 *
 * Module-scope export so `run_macro` (`TOOL_REGISTRY.scroll` in
 * `macro.ts`) shares the same wrapped instance (PR #112 shared
 * registration handler pattern, strip risk prevention).
 *
 * Trunk pattern conformance: engine-perception layer 改変ゼロ
 * (expansion-pr-guard.yml + check-expansion-disjoint.mjs)、handler internal
 * logic + Zod schema + 戻り値 shape 不変 (ADR-010 §1.5)。
 */
// ADR-018 Phase 2a — `scrollUnionWithInclude` (include-injected union) feeds
// BOTH the flat wire schema (`registerTool` inputSchema) AND the in-handler
// `parseActionArgsOrFail` strict gate. Do not pass the bare `scrollSchema`.
const scrollUnionWithInclude = withEnvelopeIncludeForUnion(scrollSchema);
export const scrollRegistrationSchema = flattenUnionToObjectSchema(scrollUnionWithInclude);

export const scrollRegistrationHandler = makeCommitWrapper(
  withRichNarration(
    "scroll",
    scrollDispatchHandler as (args: Record<string, unknown>) => Promise<ToolResult>,
    // `selector` supersedes: `action:'to_element'` branches on `if (selector)` into the CDP path
    // and never reads `windowTitle` (`scroll-to-element.ts`), and `action:'smart'` reaches a tab
    // the same way. A background CDP scroll leaves the foreground alone, so a stale title beside a
    // selector would have credited whatever window happened to be in front (gate on `75b9268`,
    // the same shape as `terminal`'s `paneId`).
    //
    // TWO NAMES FOR THE SAME THING, which is why the first version of this missed half of it:
    // `to_element` calls the element `selector` and `smart` calls it `target` (`smart-scroll.ts`
    // builds the CDP strategy from `target`, and `strategy:'auto'` takes the CDP road whenever
    // `isSelectorLike(target)`). Declaring only `selector` left `scroll({action:'smart',
    // strategy:'cdp', target, windowTitle})` attaching the foreground's field to a background tab
    // scroll — the same defect, one argument name over (gate on `a2a9376`).
    //
    // Declared as PRESENCE rather than as the handler's branch condition, which is
    // action-dependent and shared with a UIA meaning (both arguments also name a UIA element for
    // the native path). Re-deriving that branch here would be a second copy of it, and the cost of
    // being conservative is a withheld read-back the caller can still ask for.
    { windowTitleKey: "windowTitle", supersedingKeys: ["selector", "target"] },
  ) as (args: Record<string, unknown>) => Promise<ToolResult>,
  "scroll",
  {
    // leaseValidator omitted = lease-less commit variant
    // getSessionId / argsSummary / clock も default 利用 = mechanical コピー最小
  },
);

export function registerScrollTools(server: McpServer): void {
  server.registerTool(
    "scroll",
    {
      description: buildDesc({
        purpose: "Scroll a window or page. 5 strategies via action: 'raw' (wheel notches), 'to_element' (UIA name/automationId or CSS selector), 'smart' (auto-detect target with multi-strategy fallback), 'capture' (full-page stitched image), 'read' (scroll+OCR+dedupe → stitched text).",
        details: "action='raw': send raw mouse-wheel notches at (x,y) or current cursor; the window is brought forward only with x/y. One amount unit is one wheel notch, and ≈10 notches move one screenful (see amount). action='to_element': scroll a named element into viewport (UIA or CDP). action='smart': handles nested scroll layers, virtualised lists, sticky-header occlusion. action='capture': stitches full-page images (caps at ~700KB raw); sizeReduced=true means downscaled. action='read': scrolls page-by-page, OCRs each viewport, deduplicates overlapping lines, returns stitched text; language is the server's OCR language (DESKTOP_TOUCH_OCR_LANG, else the OS locale) if omitted.",
        prefer: "Use action='to_element' or action='smart' for click target out-of-viewport recovery (entity_outside_viewport) — scrolling only helps when the target scrolled out of its own window; if desktop_act reported origin_window_not_visible, restore the window with focus_window and re-run desktop_discover instead. Use action='capture' for reading long pages as images. Use action='read' for extracting text from long native-app documents (PDF readers, text editors, terminals) where copy-paste is unavailable. For simple scroll without target, use action='raw'.",
        caveats: "action='capture' returns stitched image — pixels do NOT match screen coords when sizeReduced=true, use for reading only, not mouse_click. action='smart' CDP path requires browser_open. action='to_element' native path requires element to implement UIA ScrollItemPattern. action='read' uses OCR (imperfect accuracy) and requires the window to be visible; for browser pages prefer browser_eval or browser_overview for accurate DOM text. action='capture' needs the window in front throughout: code:'ForegroundRestricted' if it cannot get it (nothing sent) or loses it before the first frame (context.lostPartWay: at most Ctrl+Home reached the target), code:'WindowOnOtherDesktop' off this desktop, code:'WindowBlockedByDialog' when its dialog disables it, stoppedReason:'foreground_lost' (frames kept) after that. action='read' needs it only for its key fallback: stoppedReason:'foreground_refused' (pages kept). action='raw' typed errors: code:'ScrollNotDelivered' on silent drop (overlay / non-scrollable / UIPI low-IL), and before sending when a Chrome/Edge page shows nowhere (focus_window({hwnd})); already-at-boundary is success via pre/post-percent disambiguation. hints.verifyDelivery.{channel,reason} per ADR-018 §2.6 — channel is the transport used ('uia'/'cdp'/'postmessage'/'wheel_send_input'); reason='pixel_delta_observed' = pixel evidence only (weak). reason='page_handled_wheel'/'hit_path_unobservable' (cdp) = unverifiable: the page cancelled the wheel / nothing scrollable seen at (x,y). action='smart' typed errors: code:'OverflowHiddenAncestor' (a hidden box or locked page in the way: follow suggest), code:'VirtualScrollExhausted' (provide virtualIndex), code:'TargetClipped' (ancestor clips it), code:'TargetOutOfView' (left outside the window); image road: code:'WindowOnOtherDesktop' / 'WindowBlockedByDialog'.",
        examples: [
          "scroll({action:'raw', direction:'down', amount:5, windowTitle:'Chrome'})",
          "scroll({action:'to_element', name:'OK', windowTitle:'Dialog'})",
          "scroll({action:'smart', target:'#create-release-btn'})",
          "scroll({action:'capture', windowTitle:'Chrome', maxScrolls:10})",
          "scroll({action:'read', windowTitle:'Acrobat', maxPages:15}) // OCR + dedupe long PDF",
        ],
      }),
      inputSchema: scrollRegistrationSchema,
    },
    scrollRegistrationHandler as (args: Record<string, unknown>) => Promise<ToolResult>
  );
}
