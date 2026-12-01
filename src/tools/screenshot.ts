import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { captureScreen, captureDisplay, captureWindowBackground, captureWindowWithFallback, capturedFrameRect } from "../engine/image.js";
import type { CaptureSource, CaptureFallbackReason } from "../engine/image.js";
import { captureAndDiff, captureAllLayers, hasBuffer } from "../engine/layer-buffer.js";
import type { WindowInfo } from "../engine/layer-buffer.js";
import { getWindows } from "../engine/nutjs.js";
import { enumMonitors, getVirtualScreen, getWindowTitleW, getWindowRectByHwnd, enumWindowsInZOrder, getWindowRenderState } from "../engine/win32.js";
import { getUiElements, extractActionableElements, WINUI3_CLASS_RE, detectUiaBlind, uiaReadIsSparse } from "../engine/uia-bridge.js";
import type { UiElementsResult } from "../engine/uia-bridge.js";
import { recognizeWindow, recognizeWindowByHwnd, ocrWordsToLines, ocrWordsToActionable, runOcr, mergeNearbyWords, undoTextAngle, ocrCaptureOptions, runSomPipeline, snapToDictionary, detectOcrLanguage, ocrLanguageWarning, FRAME_UNMAPPED_WARNING } from "../engine/ocr-bridge.js";
import type { OcrDictionaryEntry, OcrWord } from "../engine/ocr-bridge.js";
import { WindowExcludedError } from "../engine/tool-exclusion.js";
import { refuseIfFrozen, WindowFrozenError } from "../engine/window-frozen.js";
import { refuseIfMinimized, WindowMinimizedError } from "../engine/window-minimized.js";
import { updateWindowCache, saveSnapshot } from "../engine/window-cache.js";
import { CHROMIUM_TITLE_RE } from "./workspace.js";
import { computeViewportPosition } from "../utils/viewport-position.js";
import { ok, buildDesc } from "./_types.js";
import type { ToolResult } from "./_types.js";
import { buildImageResponse, buildImageBlocks, pngDimensions, captureBlockText, captureGeometry } from "./screenshot-response.js";
import { failWith, failArgs } from "./_errors.js";
import { coercedBooleanWithDefault } from "./_coerce.js";
import {
  makeQueryWrapper,
  withEnvelopeIncludeSchema,
  genericQueryCausedByProjector,
  defaultQuerySessionId,
} from "./_envelope.js";
import {
  observeTarget,
  buildCacheStateHints,
  toTargetHints,
  takeLastInvalidation,
  handleObservationKey,
} from "../engine/identity-tracker.js";
import { getTextViaTextPattern } from "../engine/uia-bridge.js";
import { stripAnsi, tailLines } from "../engine/ansi.js";
import { getWindowClassName } from "../engine/win32.js";
import { isTerminalWindow, isOcrOnlyTerminalWindow } from "../utils/terminal-process.js";
import { resolveWindowTarget, findPlainTopLevelWindowsByTitle } from "./_resolve-window.js";
import { windowIdentityFor } from "./_capture-space.js";

// ─────────────────────────────────────────────────────────────────────────────
// Schemas (plain objects — used by server.tool() and the macro registry)
// ─────────────────────────────────────────────────────────────────────────────

export const screenshotSchema = {
  windowTitle: z
    .string()
    .optional()
    .describe("Capture only the window whose title contains this string. Use '@active' for the current foreground window. Prefer over full-screen when target window is known."),
  hwnd: z
    .string()
    .optional()
    .describe("Direct window handle ID (takes precedence over windowTitle). Obtain from desktop_discover (windows[].hwnd). String type to avoid 64-bit precision issues."),
  displayId: z
    .coerce.number()
    .int()
    .min(0)
    .optional()
    .describe("Capture a specific monitor (0 = primary). Use desktop_state({includeScreen:true}) to list displays."),
  region: z
    .object({
      x: z.coerce.number().describe("Left edge. Without windowTitle: virtual screen coordinates. With windowTitle: window-local coordinates from the origin the reply reports (0 = its left edge)."),
      y: z.coerce.number().describe("Top edge. Without windowTitle: virtual screen coordinates. With windowTitle: window-local coordinates from the origin the reply reports (0 = its top edge)."),
      width: z.coerce.number().positive(),
      height: z.coerce.number().positive(),
    })
    .optional()
    .describe(
      "Capture only this sub-region. " +
      "Without windowTitle: virtual screen coordinates. " +
      "With windowTitle: window-local coordinates from the origin the reply reports — useful to exclude browser chrome (tabs/address bar). " +
      "Example: windowTitle='Chrome', region={x:0, y:120, width:1920, height:900} skips the 120px browser chrome."
    ),
  maxDimension: z
    .coerce.number()
    .int()
    .positive()
    .default(768)
    .describe("Max width or height in pixels (default 768). Use 1280 to read small text, code, or fine UI details. Ignored when dotByDot=true."),
  dotByDot: coercedBooleanWithDefault(false)
    .describe(
      "1:1 pixel mode — no scaling, WebP compression. " +
      "Window captures include 'origin: (x,y)' so you can compute screen position: screen_x = origin_x + image_x. " +
      "A frame from the window's composition surface (WGC: mode='background' with fullContent on a window visible on the current desktop — not minimised or cloaked — when it can be, or normal mode's rescue) starts at the window's visible frame, and its origin is that frame's corner; " +
      "when the visible frame cannot be read, no origin is given — the text says so; use desktop_discover for coordinates. " +
      "When dotByDotMaxDimension is also set, scale factor is included: screen_x = origin_x + image_x / scale."
    ),
  dotByDotMaxDimension: z
    .coerce.number()
    .int()
    .positive()
    .optional()
    .describe(
      "Cap the longest edge (pixels) when dotByDot=true. Reduces payload while preserving coordinate math. " +
      "Example: 1280 on a 1920×1080 screen → scale≈0.667. " +
      "Response includes scale factor: screen_x = origin_x + image_x / scale. " +
      "Recommended for Chrome: dotByDot=true, dotByDotMaxDimension=1280, grayscale=true."
    ),
  grayscale: coercedBooleanWithDefault(false)
    .describe(
      "Convert to grayscale before encoding. Reduces file size ~50% for text-heavy content (e.g. AWS console, code editors). " +
      "Avoid when color is meaningful (charts, status indicators)."
    ),
  webpQuality: z
    .coerce.number()
    .int()
    .min(1)
    .max(100)
    .default(60)
    .describe("WebP quality when dotByDot=true or diffMode=true. 40=layout only, 60=general (default), 80=fine text."),
  diffMode: coercedBooleanWithDefault(false)
    .describe(
      "Layer diff mode — compares each window against the buffered previous frame. " +
      "First call = full I-frame (all windows). Subsequent calls = only changed windows (P-frame). " +
      "Implicitly enables dotByDot. Best used with windowTitle=undefined to snapshot all windows."
    ),
  detail: z
    .enum(["meta", "text", "image", "som", "ocr"])
    .optional()
    .describe(
      "Response detail level (omit to let the server pick a smart default):\n" +
      "  omitted — auto: 'image' when dotByDot/region/displayId is specified, else 'meta'\n" +
      "  'meta'  — window title + screen region only (~20 tok/window, cheapest)\n" +
      "  'text'  — UIA element tree as JSON with text values (~100-300 tok/window, no image)\n" +
      "  'image' — actual screenshot pixels. Returns a cheap by-ref resource_link by default (no inline base64); pass confirmImage=true to ALSO embed the inline image.\n" +
      "  'som'   — Set-of-Marks elements + annotated image (bypasses UIA entirely). Returns the OCR elements[] plus a cheap by-ref resource_link by default (no inline base64); pass confirmImage=true to ALSO embed the annotated bitmap. Its captureId lets mouse_click({captureId, element}) click an element by its number, following the window if it moved.\n" +
      "  'ocr'   — Windows OCR words with screen-pixel clickAt coords (Phase 4: absorbs former screenshot_ocr). " +
      "Use when UIA returns no actionable elements (WinUI3 custom-drawn UIs, game overlays, PDF viewers). " +
      "Note: detail='text' auto-falls back to OCR via ocrFallback='auto'; choose detail='ocr' only when forcing OCR unconditionally."
    ),
  mode: z
    .enum(["normal", "background"])
    .default("normal")
    .optional()
    .describe(
      "Capture mode.\n" +
      "  'normal'     — default. Window-targeted captures (windowTitle / hwnd) use Win32 PrintWindow; when it returns no data or an all-black frame, the window's composition surface (WGC) is tried next if the window is visible on the current desktop (not minimised or cloaked), and BitBlt last. The route used is reported in hints.captureSource ('printwindow' | 'wgc' | 'bitblt-fallback'). Fullscreen / displayId captures use BitBlt.\n" +
      "  'background' — a capture of the window itself, not of the screen: its composition surface (WGC) when it can be for a window visible on the current desktop (not minimised or cloaked) with fullContent, else Win32 PrintWindow. Requires windowTitle (or hwnd). Pair with fullContent for GPU-rendered apps."
    ),
  fullContent: coercedBooleanWithDefault(true)
    .optional()
    .describe(
      "When mode='background', use PW_RENDERFULLCONTENT to capture GPU-rendered windows (Chrome, Electron, WinUI3). Default true. " +
      "Set false for legacy mode (faster but GPU windows may appear black). Ignored unless mode='background'."
    ),
  confirmImage: coercedBooleanWithDefault(false)
    .describe(
      "Embed inline image pixels in the response. " +
      "detail='image' now returns a cheap by-ref resource_link WITHOUT this flag (it is no longer blocked); " +
      "confirmImage=true ADDITIONALLY embeds the inline image for immediate vision. " +
      "detail='som' likewise returns its elements[] + a by-ref resource_link by default; confirmImage=true ADDITIONALLY inlines the annotated SoM bitmap. " +
      "Prefer detail='text' / diffMode=true / dotByDot=true first — " +
      "set confirmImage=true only when inline visual inspection is genuinely required."
    ),
  ocrFallback: z
    .enum(["auto", "always", "never"])
    .default("auto")
    .describe(
      "OCR fallback behaviour when detail='text'. " +
      "'auto' (default): fire Windows OCR if UIA returns 0 actionable elements OR hints.uiaSparse=true (UIA returned <5 elements, typical for Chrome, or nothing but the window's title bar, or the title bar and one element with no name and no pattern, typical for canvas apps). " +
      "'always': always augment actionable[] with OCR words. " +
      "'never': disable OCR entirely."
    ),
  ocrLanguage: z
    .string()
    .optional()
    .describe("BCP-47 language tag for the OCR engine (e.g. 'ja', 'en-US'). When omitted: the server's OCR language (DESKTOP_TOUCH_OCR_LANG, else the system locale). Used when detail='text' (OCR fallback), 'som' or 'ocr'. With no OCR pack installed for it, Windows reads with another installed language and hints.warnings says so (ocr_language_fallback)."),
  preprocessPolicy: z
    .enum(["auto", "aggressive", "minimal"])
    .default("auto")
    .describe(
      "OCR preprocessing scale policy for detail='som' and OCR fallback paths. " +
      "'auto' (default): clamp scale to 1 on OOM (>8MP) or high-DPI (≥150%). " +
      "'aggressive': relaxes DPI clamp to 175%, preserving upscale on 150%-DPI monitors (e.g. Outlook PWA). Also auto-enables adaptive binarization. " +
      "'minimal': always scale=1 regardless of DPI/resolution."
    ),
  preprocessAdaptive: coercedBooleanWithDefault(false)
    .describe(
      "When true, apply Sauvola adaptive binarization after contrast stretch. " +
      "Improves recognition of thin text on low-contrast or gradient backgrounds. " +
      "Automatically enabled when preprocessPolicy='aggressive'. " +
      "Requires Rust native engine; silently skipped otherwise."
    ),
};

export const screenshotOcrSchema = {
  windowTitle: z.string().describe("Title (partial match) of the window to OCR. Use '@active' for the current foreground window."),
  hwnd: z.string().optional().describe("Direct window handle ID (takes precedence over windowTitle). String to avoid 64-bit precision issues."),
  language: z.string().optional().describe("BCP-47 language tag (e.g. 'ja', 'en-US'). When omitted: the server's OCR language (DESKTOP_TOUCH_OCR_LANG, else the system locale)."),
  region: z
    .object({
      x: z.coerce.number(),
      y: z.coerce.number(),
      width: z.coerce.number().positive(),
      height: z.coerce.number().positive(),
    })
    .optional()
    .describe("Optional sub-region in window-local coordinates, from the origin the reply reports"),
};

export const screenshotBgSchema = {
  windowTitle: z
    .string()
    .describe("Title (partial match) of the window to capture. Use '@active' for the current foreground window."),
  hwnd: z
    .string()
    .optional()
    .describe("Direct window handle ID (takes precedence over windowTitle). String to avoid 64-bit precision issues."),
  region: z
    .object({
      x: z.coerce.number().describe("Left edge in window-local coordinates (0 = window left)"),
      y: z.coerce.number().describe("Top edge in window-local coordinates (0 = window top)"),
      width: z.coerce.number().positive(),
      height: z.coerce.number().positive(),
    })
    .optional()
    .describe(
      "Capture only this sub-region of the window (window-local image coordinates). " +
      "Coordinates are in image pixels, not screen pixels (may differ on high-DPI). " +
      "Useful to exclude browser chrome (tabs/address bar): e.g. {x:0, y:120, width:1920, height:900}."
    ),
  maxDimension: z
    .coerce.number()
    .int()
    .positive()
    .default(768)
    .describe("Max width or height in pixels (default 768). Use 1280 to read small text or fine UI details."),
  dotByDot: coercedBooleanWithDefault(false)
    .describe(
      "1:1 pixel mode — no scaling, WebP compression. " +
      "When region is also specified, origin reflects the window + region offset for coordinate math."
    ),
  dotByDotMaxDimension: z
    .coerce.number()
    .int()
    .positive()
    .optional()
    .describe(
      "Cap the longest edge (pixels) when dotByDot=true. " +
      "Response includes scale factor: screen_x = origin_x + image_x / scale."
    ),
  grayscale: coercedBooleanWithDefault(false)
    .describe("Convert to grayscale. Reduces file size ~50% for text-heavy content."),
  webpQuality: z
    .coerce.number()
    .int()
    .min(1)
    .max(100)
    .default(60)
    .describe("WebP quality when dotByDot=true."),
  fullContent: coercedBooleanWithDefault(true)
    .describe(
      "Use PW_RENDERFULLCONTENT flag (default true) to capture GPU-rendered windows (Chrome, Electron, WinUI3). " +
      "Set false for legacy mode (faster, but GPU windows may appear black). " +
      "If this call hangs on a game/video window, retry with fullContent=false."
    ),
};

export const getScreenInfoSchema = {};

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build action-oriented UIA data for a window.
 * Returns the structured result and the raw UIA output (needed for hints).
 */
async function buildUiaData(title: string, hwnd?: bigint, cached?: boolean, pinned = false): Promise<{
  result: ReturnType<typeof extractActionableElements>;
  raw: UiElementsResult | null;
  cacheHit: boolean;
}> {
  try {
    // pinned: read the window `hwnd` names (internal #393); otherwise `hwnd` only keys the cache.
    const raw = await getUiElements(title, 6, 120, 8000, pinned && hwnd !== undefined ? { pinnedHwnd: hwnd, cached } : { hwnd, cached });
    const cacheHit = !!(raw as { _cacheHit?: boolean })._cacheHit;
    return { result: extractActionableElements(raw), raw, cacheHit };
  } catch {
    return {
      result: { window: title, actionable: [], texts: [] },
      raw: null,
      cacheHit: false,
    };
  }
}

/**
 * internal #393: the window a handle names, from the window list, else from the handle's own rect (the list
 * leaves untitled windows out). null when neither can place it — the caller does not fall back to a title.
 */
function windowOfHandle(
  wins: ReadonlyArray<{ hwnd: bigint; title: string; region: { x: number; y: number; width: number; height: number } }>,
  hwnd: bigint,
): { hwnd: bigint; title: string; region: { x: number; y: number; width: number; height: number } } | null {
  const listed = wins.find((w) => w.hwnd === hwnd);
  if (listed) return { hwnd: listed.hwnd, title: listed.title, region: listed.region };
  const rect = getWindowRectByHwnd(hwnd);
  return rect !== null ? { hwnd, title: "", region: rect } : null;
}

/**
 * The homing snapshot is filed under a title and read back by title, which finds the first window with it.
 * A window reached by its handle is filed only when it is that first window, so a later click by title is not
 * homed by a same-titled twin's position (gate 2 on #963).
 */
function saveSnapshotIfTitleFindsIt(
  wins: ReadonlyArray<{ hwnd: bigint; title: string; region: { x: number; y: number; width: number; height: number } }>,
  title: string | undefined,
  win: { hwnd: bigint; region: { x: number; y: number; width: number; height: number } } | null | undefined,
): void {
  if (!title || !win) return;
  const first = wins.find((w) => w.title.toLowerCase().includes(title.toLowerCase()));
  if (first?.hwnd === win.hwnd) saveSnapshot(title, win.region);
}

/** @deprecated Use buildUiaData for full detail=text handling */
async function buildUiaText(title: string): Promise<string> {
  const { result } = await buildUiaData(title);
  return JSON.stringify(result, null, 2);
}

/** Convert enumWindowsInZOrder result to WindowInfo array for layer-buffer. */
async function buildWindowInfoList(): Promise<WindowInfo[]> {
  const wins = enumWindowsInZOrder();
  return wins
    .filter((w) => w.region.width >= 100 && w.region.height >= 50)
    .slice(0, 20)
    .map((w) => ({
      hwnd: BigInt(w.hwnd as unknown as number),
      title: w.title,
      region: w.region,
      zOrder: w.zOrder,
    }));
}

/** Format origin text for dotByDot captures including optional scale factor. */
function formatOriginText(
  originX: number,
  originY: number,
  imgWidth: number,
  imgHeight: number,
  scale: number | undefined
): string {
  if (scale !== undefined) {
    const s = scale.toFixed(4);
    return (
      `Screenshot (dot-by-dot, scaled): ${imgWidth}x${imgHeight}px | ` +
      `origin: (${originX}, ${originY}) | scale: ${s}\n` +
      `  To click image pixel (ix, iy): mouse_click(x=ix, y=iy, origin={x:${originX}, y:${originY}}, scale=${s}) — server converts. When the capture block has a captureId, mouse_click can take it instead of origin and scale.\n` +
      `  Manual math: screen_x = ${originX} + image_x / ${s}, screen_y = ${originY} + image_y / ${s}`
    );
  }
  return (
    `Screenshot (dot-by-dot): ${imgWidth}x${imgHeight}px | origin: (${originX}, ${originY})\n` +
    `  To click image pixel (ix, iy): mouse_click(x=ix, y=iy, origin={x:${originX}, y:${originY}}) — server converts. When the capture block has a captureId, mouse_click can take it instead of origin and scale.\n` +
    `  Manual math: screen_x = ${originX} + image_x, screen_y = ${originY} + image_y`
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Public #1067 (/code-review): of the windows a title matches, one that is not minimized; a minimized one only when
 * every match is, so a shown window is not refused for a minimized twin listed before it.
 */
function pickByTitle<T extends { title: string; isMinimized?: boolean }>(wins: T[], title: string): T | undefined {
  const q = title.toLowerCase();
  const hits = wins.filter((w) => w.title.toLowerCase().includes(q));
  return hits.find((w) => !w.isMinimized) ?? hits[0];
}

export const screenshotHandler = async (args: {
  windowTitle?: string;
  hwnd?: string;
  displayId?: number;
  region?: { x: number; y: number; width: number; height: number };
  maxDimension: number;
  dotByDot: boolean;
  dotByDotMaxDimension?: number;
  grayscale: boolean;
  webpQuality: number;
  diffMode: boolean;
  detail: "meta" | "text" | "image" | "som" | "ocr" | undefined;
  mode?: "normal" | "background";
  fullContent?: boolean;
  confirmImage: boolean;
  ocrFallback: "auto" | "always" | "never";
  ocrLanguage?: string;
  preprocessPolicy: "auto" | "aggressive" | "minimal";
  preprocessAdaptive: boolean;
}): Promise<ToolResult> => {
  // Phase 4: Dispatch detail='ocr' / mode='background' to the absorbed
  // internal handlers (former screenshot_ocr / screenshot_background).
  //
  // detail and mode are NOT freely composable today:
  //   - detail='ocr' returns OCR words and ignores mode (uses foreground capture
  //     internally; not adapted to PrintWindow).
  //   - mode='background' returns image pixels via PrintWindow and does NOT run
  //     the UIA / SoM / OCR pipelines — so detail in {'text','som','ocr'} cannot
  //     coexist with it.
  // Reject incompatible combinations early instead of silently dropping one
  // dimension. Compatible: mode='background' + detail in {undefined,'image','meta'}.
  // (Codex PR #41 P2.)
  if (args.mode === "background" && args.detail && args.detail !== "image" && args.detail !== "meta") {
    return failArgs(
      `screenshot(mode='background') only supports detail in {'image','meta'}; got detail='${args.detail}'. Use detail='ocr'/'text'/'som' with the default foreground mode, or drop mode='background' to combine.`,
      "screenshot",
    );
  }
  if (args.detail === "ocr") {
    if (!args.windowTitle && !args.hwnd) {
      return failArgs(
        "screenshot(detail='ocr') requires windowTitle or hwnd",
        "screenshot",
      );
    }
    return screenshotOcrHandler({
      windowTitle: args.windowTitle ?? "@active",
      hwnd: args.hwnd,
      language: args.ocrLanguage ?? detectOcrLanguage(),
      region: args.region,
    });
  }
  // mode='background' + detail='meta' is metadata-only — bypass the bg
  // capture and let the default handler emit the meta payload (no image
  // bytes, no PrintWindow). For all other detail values, run the bg image
  // capture; legacy `screenshot_background` returned image bytes without an
  // extra acknowledgement, and the Phase 4 absorption preserves that
  // contract — passing `mode:'background'` is itself the explicit
  // acknowledgement that image pixels are wanted. confirmImage stays the
  // gate ONLY for foreground `detail='image'` (handled inside the default
  // handler below). (Codex PR #41 round 5 P2 — restore migration parity.)
  if (args.mode === "background" && args.detail !== "meta") {
    if (!args.windowTitle && !args.hwnd) {
      return failArgs(
        "screenshot(mode='background') requires windowTitle or hwnd",
        "screenshot",
      );
    }
    return screenshotBgHandler({
      windowTitle: args.windowTitle ?? "@active",
      hwnd: args.hwnd,
      region: args.region,
      maxDimension: args.maxDimension,
      dotByDot: args.dotByDot,
      dotByDotMaxDimension: args.dotByDotMaxDimension,
      grayscale: args.grayscale,
      webpQuality: args.webpQuality,
      fullContent: args.fullContent ?? true,
    });
  }

  const {
    windowTitle,
    hwnd: hwndParam,
    displayId,
    region,
    maxDimension,
    dotByDot,
    dotByDotMaxDimension,
    grayscale,
    webpQuality,
    diffMode,
    detail,
    confirmImage,
    ocrFallback,
    ocrLanguage = detectOcrLanguage(),
    preprocessPolicy = "auto",
    preprocessAdaptive = false,
  } = args;
  // Compute effective detail: explicit value wins; otherwise infer from context.
  // dotByDot / region / displayId imply the caller wants pixels, so default to 'image'.
  // detail='ocr' was already short-circuited above, so the narrow type excludes it here.
  const effectiveDetail: "meta" | "text" | "image" | "som" = detail ?? (
    dotByDot || region !== undefined || displayId !== undefined ? "image" : "meta"
  );

  try {
    // Resolve hwnd / @active → effective window title
    const resolvedWin = await resolveWindowTarget({ hwnd: hwndParam, windowTitle });
    const effectiveTitle = resolvedWin?.title ?? windowTitle;
    const screenshotWarnings: string[] = [...(resolvedWin?.warnings ?? [])];

    // ── ADR-026 Phase 2: the detail='image'/'som' heavy-payload guard is GONE ──
    // The guard existed to block accidental large inline-base64 payloads. Phase 1
    // moved detail='image' to the by-ref model (cheap resource_link by default);
    // Phase 2 does the same for detail='som' below. With pixels deferred to a
    // ref, there is nothing heavy to guard, so the whole mechanism — the block
    // and the DESKTOP_TOUCH_DISABLE_IMAGE_GUARD escape hatch — is removed. som
    // now returns its structured elements[] + a cheap ref by default, with the
    // annotated bitmap inlined only when confirmImage=true.

    // ── detail=som: Set-of-Marks image + OCR elements ────────────────────────
    if (effectiveDetail === "som") {
      // An untitled window named by its handle is a target too (gate 2 on #963): runSomPipeline takes the handle.
      if (!effectiveTitle && resolvedWin?.hwnd == null) {
        return failWith(
          "detail='som' requires windowTitle or hwnd to target a specific window.",
          "screenshot"
        );
      }

      // Pass hwnd when resolveWindowTarget found one; otherwise pass null and
      // let runSomPipeline do its own title-based window search (avoiding a
      // redundant enumWindowsInZOrder call).
      const resolvedTitle = resolvedWin?.title ?? effectiveTitle ?? "";
      // Public #1067 (/code-review): a minimized window's SoM is marks on its caption buttons. By title the search is
      // still runSomPipeline's, unless a minimized window is among the matches: then the shown match is passed on (so
      // the minimized twin is not taken), and a title whose every match is minimized is refused.
      let targetHwnd = resolvedWin?.hwnd ?? null;
      if (targetHwnd === null && effectiveTitle) {
        const q = effectiveTitle.toLowerCase();
        const hits = enumWindowsInZOrder().filter((w) => w.title.toLowerCase().includes(q));
        if (hits.some((w) => w.isMinimized)) targetHwnd = pickByTitle(hits, effectiveTitle)?.hwnd ?? null;
      }
      refuseIfFrozen(targetHwnd, "screenshot");
      refuseIfMinimized(targetHwnd, "screenshot");

      const somResult = await runSomPipeline(resolvedTitle, targetHwnd, ocrLanguage, 2, preprocessPolicy, preprocessAdaptive);
      const somLangWarning = ocrLanguageWarning(ocrLanguage); // internal #357 (gate 2 on #961)
      if (somLangWarning !== null) screenshotWarnings.push(somLangWarning);
      // ADR-026 §3: persist the annotated SoM bitmap + return a by-ref link by
      // default; confirmImage additionally inlines it. elements[] stay cheap text
      // (AC7: SoM kept). Never silent-empty — when som rendered, a ref is always
      // attached (R6 degrade falls back to inline + warning).
      // Public #1070: saved with the window and each element's centre, so mouse_click({captureId, element}) can click
      // an element by its number and follow the window if it moved since.
      let somBlocks: ToolResult["content"] = [];
      let somCaptureId: string | undefined;
      let somWarning: string | undefined;
      if (somResult.somImage) {
        const dims = pngDimensions(somResult.somImage.base64) ?? { width: 0, height: 0 };
        const origin = somResult.origin;
        const hwndStr = somResult.resolvedHwnd;
        // The rect read with the origin, before the OCR: one read after it would make a window that moved during the
        // read look as if it had not (/code-review on #1089).
        const rect = somResult.windowRect ?? null;
        const ident = hwndStr !== undefined ? windowIdentityFor(hwndStr) : null;
        const geometry = origin ? {
          origin,
          scale: 1,
          ...(hwndStr !== undefined && {
            window: { hwnd: hwndStr, title: somResult.resolvedWindowTitle, rect, ...(ident && { pid: ident.pid, processStartTimeMs: ident.processStartTimeMs }) },
          }),
          marks: somResult.elements.map((el) => ({ id: el.id, x: el.clickAt.x - origin.x, y: el.clickAt.y - origin.y })),
        } : undefined;
        const built = buildImageBlocks({
          base64: somResult.somImage.base64,
          mimeType: somResult.somImage.mimeType,
          width: dims.width,
          height: dims.height,
          wantInline: confirmImage,
          meta: { tag: somResult.resolvedWindowTitle, ...(geometry && { geometry }) },
          describe: (i) =>
            `Set-of-Marks annotated bitmap ${i.width}×${i.height} (${i.bytes} bytes). ` +
            `Open only if you need to see the marks — the elements[] above already carry IDs and clickAt coords.`,
        });
        somBlocks = built.blocks;
        somWarning = built.warning;
        if (geometry) somCaptureId = built.captureId;
      }
      const content: ToolResult["content"] = [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              window: somResult.resolvedWindowTitle,
              detail: "som",
              ...(somCaptureId !== undefined && { captureId: somCaptureId }),
              elements: somResult.elements,
              preprocessScale: somResult.preprocessScale,
              ...(screenshotWarnings.length > 0 ? { hints: { warnings: screenshotWarnings } } : {}),
            },
            null,
            2
          ),
        },
        ...somBlocks,
      ];
      if (somWarning) content.push({ type: "text" as const, text: JSON.stringify({ hints: { warnings: [somWarning] } }) });

      return { content };
    }

    // ── diffMode: layer-based differential capture ───────────────────────────
    if (diffMode) {
      const windowInfos = await buildWindowInfoList();
      updateWindowCache(enumWindowsInZOrder());
      const isFirstFrame = !hasBuffer();
      const diffs = isFirstFrame
        ? await captureAllLayers(windowInfos, webpQuality)
        : await captureAndDiff(windowInfos, webpQuality);

      const newCount = diffs.filter((d) => d.type === "new").length;
      const changedCount = diffs.filter((d) => d.type === "content_changed").length;
      const movedCount = diffs.filter((d) => d.type === "moved").length;
      const unchangedCount = diffs.filter((d) => d.type === "unchanged").length;
      const closedCount = diffs.filter((d) => d.type === "closed").length;

      const frameType = isFirstFrame ? "I-frame (full)" : "P-frame (diff)";
      const summary =
        `Layer diff [${frameType}]: ${windowInfos.length} windows — ` +
        `${newCount} new, ${changedCount} changed, ${movedCount} moved, ${unchangedCount} unchanged, ${closedCount} closed`;

      const content: ToolResult["content"] = [{ type: "text" as const, text: summary }];

      for (const diff of diffs) {
        if (diff.type === "closed") {
          content.push({ type: "text" as const, text: `[CLOSED] "${diff.title}"` });
          continue;
        }
        if (diff.type === "unchanged") continue;

        const regionStr = `(${diff.region.x},${diff.region.y}) ${diff.region.width}x${diff.region.height}`;
        if (diff.type === "moved") {
          const prev = diff.previousRegion;
          const prevStr = prev ? `(${prev.x},${prev.y})→` : "";
          content.push({ type: "text" as const, text: `[MOVED]   "${diff.title}" ${prevStr}${regionStr} (content same, no image)` });
        } else if (diff.image) {
          // ADR-026 §3: each changed/new frame → persist + by-ref link (default),
          // inline only with confirmImage. The verdict/region label stays bit-equal.
          content.push({ type: "text" as const, text: `[${diff.type === "new" ? "NEW" : "CHANGED"}] "${diff.title}" at ${regionStr}` });
          const { blocks, warning } = buildImageBlocks({
            base64: diff.image.base64,
            mimeType: diff.image.mimeType,
            width: diff.image.width,
            height: diff.image.height,
            wantInline: confirmImage,
            meta: { tag: diff.title },
            describe: (i) =>
              `Changed window "${diff.title}" ${i.width}×${i.height} (${i.bytes} bytes). ` +
              `Open only if you need to see the change — the label above already names the window and region.`,
          });
          content.push(...blocks);
          if (warning) content.push({ type: "text" as const, text: JSON.stringify({ hints: { warnings: [warning] } }) });
        }
      }

      if (screenshotWarnings.length > 0) {
        content.push({ type: "text" as const, text: JSON.stringify({ hints: { warnings: screenshotWarnings } }) });
      }
      return { content };
    }
    if (effectiveDetail === "meta") {
      const wins = enumWindowsInZOrder();
      updateWindowCache(wins);
      const metaList = wins
        .filter((w) => w.region.width >= 50 && w.region.height >= 50)
        .map((w) => ({
          title: w.title,
          region: w.region,
          zOrder: w.zOrder,
          isActive: w.isActive,
        }));

      // If windowTitle filter specified, narrow down
      const filtered = effectiveTitle
        ? metaList.filter((w) => w.title.toLowerCase().includes(effectiveTitle.toLowerCase()))
        : metaList;

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(
            {
              detail: "meta",
              windows: filtered,
              ...(screenshotWarnings.length > 0 ? { hints: { warnings: screenshotWarnings } } : {}),
            },
            null,
            2
          ),
        }],
      };
    }

    // ── detail=text: UIA element tree as JSON ────────────────────────────────
    if (effectiveDetail === "text") {
      // internal #362 / #393: a window given by its handle (hwnd, @active, a dialog preferred over its owner)
      // is read from that handle on every road below — its class, its tree, its OCR, its snapshot and its
      // identity — untitled included. Only a window named by title is found by title.
      const handleWin = resolvedWin?.hwnd != null ? resolvedWin : null;
      const handleClass = handleWin !== null ? getWindowClassName(handleWin.hwnd) : "";
      const handleIsTerminal = handleWin !== null && isTerminalWindow(handleClass);
      // internal #363: a terminal UI Automation cannot read (mintty) named by its handle, untitled included.
      const handleIsOcrTerminal = handleWin !== null && isOcrOnlyTerminalWindow(handleClass);
      if (effectiveTitle || handleWin !== null) {
        const wins = enumWindowsInZOrder();
        updateWindowCache(wins);
        // A window named by its handle stays on that handle below, the frozen check and every read included
        // (agy on #962, internal #393: a same-titled window's tree came back from the cache).
        const handlePinned = handleWin !== null;
        const byHandle = handlePinned ? windowOfHandle(wins, handleWin!.hwnd) ?? undefined : undefined;
        // A console the CALLER named by hwnd is observed under that handle, so two same-titled windows are not
        // taken for one that restarted; so is an untitled one, whose "" would key every such window. @active
        // named a title, and keeps the title's restart question (ADR-036, codex on #960). One rule, every road.
        const byHandleKey = hwndParam !== undefined || !effectiveTitle;

        // Resolve the full window title from the partial match, then test the
        // Chromium regex against the resolved title — not the user-supplied
        // substring (which typically won't contain the "- Google Chrome" suffix).
        const resolvedWin2 = handlePinned
          ? byHandle
          : resolvedWin
            ? wins.find((w) => w.title === resolvedWin.title) ?? pickByTitle(wins, effectiveTitle!)
            : pickByTitle(wins, effectiveTitle!);
        // Save screenshot-time snapshot for homing — survives external cache
        // mutations from focus_window / window_dock between screenshot and click.
        // The window read is passed, so a shown window taken over a minimized twin (which the title finds first, and
        // homing too) saves no snapshot rather than the twin's zeroed region (codex on #1072).
        saveSnapshotIfTitleFindsIt(wins, effectiveTitle, handlePinned ? byHandle : resolvedWin2);
        // || not ??: a handle placed by its rect carries title "", and the caller's own title then stands (agy on #963).
        const resolvedTitle = resolvedWin2?.title || effectiveTitle || "";
        const targetHwnd = handlePinned ? handleWin!.hwnd : (resolvedWin2?.hwnd ?? null);
        // Internal #247 (codex on 45cf57d1): before any UIA read — the 90 s UIA cache would serve a
        // tree read while the app was shown as its contents now, and with actionable elements in it
        // no OCR (where the other refusals sit) runs at all.
        refuseIfFrozen(targetHwnd, "screenshot");
        const isChromium = CHROMIUM_TITLE_RE.test(resolvedTitle);

        // terminalGuard — for terminal hosts, UIA actionable is meaningless; use TextPattern.
        // Decided by the window's class, not by the process that owns it (internal #229).
        // getWindowClassName answers "" for a window it cannot read.
        const isTerminal = handlePinned ? handleIsTerminal : targetHwnd !== null && isTerminalWindow(getWindowClassName(targetHwnd));
        // Public #1067: a minimized window's tree is its caption buttons, or the controls as they were (a warm cache).
        // A terminal's text is read through TextPattern, not from where the window is, so it keeps its road (not
        // measured minimized; /code-review: refusing it would drop a read that may work).
        if (!isTerminal) refuseIfMinimized(targetHwnd, "screenshot");
        if (isTerminal) {
          const obs = observeTarget(byHandleKey ? handleObservationKey(targetHwnd!) : effectiveTitle!, targetHwnd!, resolvedTitle);
          const identityHints = toTargetHints(obs.identity);
          const invalidation = obs.invalidatedBy
            ? { reason: obs.invalidatedBy, previousTarget: obs.previousTarget }
            : takeLastInvalidation();
          // Read the window resolved above, not the first one with this title (a same-titled twin, or an
          // untitled console whose "" title names every window).
          const raw = (await getTextViaTextPattern(resolvedTitle, undefined, { pinnedHwnd: targetHwnd! }).catch(() => null)) ?? "";
          const cleaned = stripAnsi(raw);
          const text = tailLines(cleaned, 80);
          const cacheStateHints = buildCacheStateHints(targetHwnd, invalidation);
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                window: resolvedTitle,
                actionable: [],
                textContent: text,
                hints: {
                  terminalGuard: true,
                  target: identityHints,
                  ...(Object.keys(cacheStateHints).length > 0 ? { caches: cacheStateHints } : {}),
                  ...(screenshotWarnings.length > 0 ? { warnings: screenshotWarnings } : {}),
                },
              }, null, 2),
            }],
          };
        }

        // internal #363: a terminal whose text UI Automation does not expose (Git Bash's mintty) is read
        // from its pixels, as text, in the terminal's shape: the handle named, or with none named, the window
        // found by title (a named handle is never swapped for a same-titled window, gate 2 on #962).
        const ocrTerminalHwnd = handleIsOcrTerminal
          ? handleWin!.hwnd
          : handleWin === null && targetHwnd !== null && isOcrOnlyTerminalWindow(getWindowClassName(targetHwnd)) ? targetHwnd : null;
        const ocrTerminalWin = ocrTerminalHwnd !== null ? windowOfHandle(wins, ocrTerminalHwnd) ?? undefined : undefined;
        // Set when the OCR road was tried and gave nothing: the road below lists the controls and does not OCR
        // again (by title, after a by-handle read failed).
        let ocrTerminalTried = false;
        if (ocrTerminalHwnd !== null && ocrTerminalWin !== undefined && ocrFallback !== "never") {
          // An OCR that cannot run (no win-ocr.exe, a failed capture) or reads nothing leaves the window on the
          // road below, which still lists its controls, with a warning saying so. A refusal (an excluded or
          // frozen window) is not read around.
          let words: OcrWord[] | null = null;
          try {
            ({ words } = await recognizeWindowByHwnd(ocrTerminalHwnd, ocrTerminalWin.region, ocrLanguage));
            const ocrLangWarning = ocrLanguageWarning(ocrLanguage); // internal #357
            if (ocrLangWarning !== null) screenshotWarnings.push(ocrLangWarning);
          } catch (e) {
            if (e instanceof WindowExcludedError || e instanceof WindowFrozenError || e instanceof WindowMinimizedError) throw e;
            screenshotWarnings.push(`ocr_failed: this terminal exposes no text to UI Automation and OCR could not read it (${e instanceof Error ? e.message : String(e)}); its controls are listed instead`);
          }
          if (words !== null && words.length === 0) {
            screenshotWarnings.push("ocr_read_nothing: this terminal exposes no text to UI Automation and OCR found no text in it (minimized, or blank); its controls are listed instead");
            words = null;
          }
          ocrTerminalTried = words === null;
          if (words !== null) {
            const obs = observeTarget(byHandleKey ? handleObservationKey(ocrTerminalHwnd) : effectiveTitle!, ocrTerminalHwnd, ocrTerminalWin.title);
            const invalidation = obs.invalidatedBy
              ? { reason: obs.invalidatedBy, previousTarget: obs.previousTarget }
              : takeLastInvalidation();
            const cacheStateHints = buildCacheStateHints(ocrTerminalHwnd, invalidation);
            return {
              content: [{
                type: "text" as const,
                text: JSON.stringify({
                  window: ocrTerminalWin.title,
                  actionable: [],
                  textContent: tailLines(ocrWordsToLines(words), 80),
                  hints: {
                    terminalGuard: true,
                    textSource: "ocr",
                    ocrFallbackFired: true,
                    target: toTargetHints(obs.identity),
                    ...(Object.keys(cacheStateHints).length > 0 ? { caches: cacheStateHints } : {}),
                    ...(screenshotWarnings.length > 0 ? { warnings: screenshotWarnings } : {}),
                  },
                }, null, 2),
              }],
            };
          }
        }
        // An untitled window comes this far only by its handle, and every read below is scoped by it.
        const titleKey = effectiveTitle || resolvedTitle;

        // Identity tracking — fires invalidation if pid/startTime changed.
        let identityHints: ReturnType<typeof toTargetHints> | null = null;
        let invalidation: ReturnType<typeof takeLastInvalidation> = null;
        if (targetHwnd !== null) {
          // Keyed as on the terminal road: by handle when the caller named one, or the window is untitled.
          const obs = observeTarget(byHandleKey ? handleObservationKey(targetHwnd) : titleKey, targetHwnd, resolvedTitle);
          identityHints = toTargetHints(obs.identity);
          if (obs.invalidatedBy) {
            invalidation = { reason: obs.invalidatedBy, previousTarget: obs.previousTarget };
          } else {
            invalidation = takeLastInvalidation();
          }
        }

        let result: ReturnType<typeof extractActionableElements>;
        let raw: UiElementsResult | null;
        let cacheHit = false;

        if (isChromium) {
          // Skip UIA entirely for Chromium — it's slow and returns almost nothing useful.
          // Go directly to OCR fallback below.
          result = { window: titleKey, actionable: [], texts: [] };
          raw = null;
        } else {
          // Try cache first — large UI trees benefit from skipping PowerShell startup
          // Scoped to the window resolved above on either road, so the tree is that window's and the cache is
          // keyed by the window actually read — a title read filed under a twin's handle answered a later pinned
          // read with the twin's tree (gate 2 on #963).
          ({ result, raw, cacheHit } = await buildUiaData(titleKey, targetHwnd ?? undefined, true, targetHwnd !== null));
        }

        // Compute hints from raw UIA output
        const winui3 = WINUI3_CLASS_RE.test(raw?.windowClassName ?? "");
        // A read of nothing but the system title bar is sparse too: a window whose content UIA cannot see still has
        // its caption (Ruffle, #1086); so is the title bar and one blank surface (a drawn canvas, internal #449).
        const uiaSparse = raw !== null && uiaReadIsSparse(raw);
        const cacheStateHints = buildCacheStateHints(targetHwnd, invalidation);
        const hints: {
          winui3: boolean;
          uiaSparse: boolean;
          uiaError?: boolean;
          chromiumGuard?: boolean;
          ocrFallbackFired?: boolean;
          uiaCached?: boolean;
          target?: ReturnType<typeof toTargetHints>;
          caches?: ReturnType<typeof buildCacheStateHints>;
          warnings?: string[];
        } = {
          winui3,
          uiaSparse,
          ...(raw === null ? { uiaError: true } : {}),
          ...(isChromium ? { chromiumGuard: true } : {}),
          ...(cacheHit ? { uiaCached: true } : {}),
          ...(identityHints ? { target: identityHints } : {}),
          ...(Object.keys(cacheStateHints).length > 0 ? { caches: cacheStateHints } : {}),
          ...(screenshotWarnings.length > 0 ? { warnings: screenshotWarnings } : {}),
        };

        // OCR fallback — fires when:
        //   - always requested, OR
        //   - auto + UIA has no actionable elements, OR
        //   - auto + UIA is sparse (< 5 elements, typical for Chrome, or nothing but the title bar or the title bar and
        //     one blank surface: canvas apps)
        const shouldOcr =
          !ocrTerminalTried && (ocrFallback === "always" ||
          (ocrFallback === "auto" && (result.actionable.length === 0 || uiaSparse || isChromium)));

        // UIA dictionary for snap-correction (commit 2-4).
        // Built from enabled elements with screen-absolute boundingRect.
        // Used by both SoM and plain OCR paths to correct glyph-confusion errors.
        const uiaDict: OcrDictionaryEntry[] = (raw?.elements ?? [])
          .filter((e) => e.isEnabled && e.boundingRect !== null && e.name.length >= 2)
          .map((e) => ({ label: e.name, rect: e.boundingRect! }));

        // SoM mode — when UIA-Blind is detected AND OCR would fire, run the full
        // Set-of-Mark pipeline (preprocess → OCR → cluster → draw) instead of the
        // plain word-list fallback. Falls through to normal OCR on any error.
        const uiaBlind = raw !== null ? detectUiaBlind(raw) : { blind: false as const };
        let frozen = false;
        if (shouldOcr && uiaBlind.blind) {
          try {
            const somResult = await runSomPipeline(titleKey, targetHwnd, ocrLanguage, 2, preprocessPolicy, preprocessAdaptive, uiaDict);
            hints.ocrFallbackFired = true;
            const somLanguageWarning = ocrLanguageWarning(ocrLanguage); // internal #357
            if (somLanguageWarning !== null) hints.warnings = [...(hints.warnings ?? []), somLanguageWarning];
            (hints as Record<string, unknown>).somMode = true;
            (hints as Record<string, unknown>).uiaBlindReason = uiaBlind.reason;

            const textContent = {
              type: "text" as const,
              text: JSON.stringify(
                {
                  window: somResult.resolvedWindowTitle,
                  hints,
                  // Step 5: structured element list with ID-to-coordinate mapping
                  elements: somResult.elements,
                },
                null,
                2,
              ),
            };

            const contentItems: ToolResult["content"] = [textContent];

            // ADR-026 §3 (detail='text' SoM fallback): persist the annotated SoM
            // bitmap + return a by-ref link by default, inline only with
            // confirmImage. The actionable elements[] above stay cheap text.
            if (somResult.somImage) {
              const dims = pngDimensions(somResult.somImage.base64) ?? { width: 0, height: 0 };
              const { blocks, warning } = buildImageBlocks({
                base64: somResult.somImage.base64,
                mimeType: somResult.somImage.mimeType,
                width: dims.width,
                height: dims.height,
                wantInline: confirmImage,
                meta: { tag: somResult.resolvedWindowTitle },
                describe: (i) =>
                  `Set-of-Marks annotated bitmap ${i.width}×${i.height} (${i.bytes} bytes). ` +
                  `Open only if you need to see the marks — the elements[] above already carry IDs and clickAt coords.`,
              });
              contentItems.push(...blocks);
              if (warning) contentItems.push({ type: "text" as const, text: JSON.stringify({ hints: { warnings: [warning] } }) });
            }

            return { content: contentItems };
          } catch (somErr) {
            if (somErr instanceof WindowFrozenError) {
              // Internal #247: say why nothing was read, and do not try the word OCR, which would
              // be refused the same way (gate 2 on #769).
              hints.warnings = [...(hints.warnings ?? []), `target_window_frozen: ${somErr.callerDetail}`];
              frozen = true;
            } else {
              // SoM pipeline failed (win-ocr not installed, Rust unavailable, etc.)
              // Fall through to the regular OCR word-list path below.
              console.error("[SoM] pipeline failed, falling back to regular OCR:", somErr);
            }
          }
        }

        if (shouldOcr && !frozen) {
          try {
            // A named handle is OCR'd by that handle; a title finds its window as before (internal #393).
            // The window resolved above, on either road: the tree was read from it, so the OCR is too (agy on
            // #963). A named handle that cannot be placed now is not swapped for a window found by title.
            const pinnedRegion = targetHwnd !== null ? resolvedWin2?.region ?? null : null;
            if (handlePinned && pinnedRegion === null) {
              throw new Error("target_rect_unreadable: the named window could not be placed, so it was not OCR'd");
            }
            const ocrRead = pinnedRegion !== null
              ? await recognizeWindowByHwnd(targetHwnd!, pinnedRegion, ocrLanguage)
              : await recognizeWindow(titleKey, ocrLanguage);
            const { words, origin } = ocrRead;
            // Convert words to screen-absolute coords so snapToDictionary locality
            // filter aligns with UIA boundingRect (also screen-absolute).
            const screenAbsWords = words.map((w) => ({
              ...w,
              bbox: { x: origin.x + w.bbox.x, y: origin.y + w.bbox.y,
                      width: w.bbox.width, height: w.bbox.height },
            }));
            const snappedWords = uiaDict.length > 0
              ? snapToDictionary(screenAbsWords, uiaDict)
              : screenAbsWords;
            // Pass origin={x:0,y:0} because words are already screen-absolute.
            const ocrItems = ocrWordsToActionable(snappedWords, { x: 0, y: 0 });
            // Add viewportPosition to OCR items using the window region
            if (result.windowRegion) {
              for (const item of ocrItems) {
                item.viewportPosition = computeViewportPosition(item.region, result.windowRegion);
              }
            }
            result.actionable.push(...ocrItems);
            // Re-sort after merge to maintain top→bottom, left→right ordering
            result.actionable.sort((a, b) =>
              a.region.y !== b.region.y ? a.region.y - b.region.y : a.region.x - b.region.x
            );
            hints.ocrFallbackFired = true;
            if (ocrRead.frameUnmapped) hints.warnings = [...(hints.warnings ?? []), FRAME_UNMAPPED_WARNING]; // internal #457
            const ocrLangWarning = ocrLanguageWarning(ocrLanguage); // internal #357
            if (ocrLangWarning !== null) hints.warnings = [...(hints.warnings ?? []), ocrLangWarning];
          } catch (ocrErr) {
            if (ocrErr instanceof WindowFrozenError) {
              // Internal #247: the same reason on this road, which is reached without the SoM step
              // when UIA is not judged blind (gate 2 on 46f67178).
              hints.warnings = [...(hints.warnings ?? []), `target_window_frozen: ${ocrErr.callerDetail}`];
            } else if (ocrErr instanceof Error && ocrErr.message.startsWith("target_rect_unreadable:")) {
              hints.warnings = [...(hints.warnings ?? []), ocrErr.message];
            }
            // Otherwise: OCR unavailable (language pack missing, WinRT error) — silently skip
          }
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ...result, hints }, null, 2) }],
        };
      }
      // All visible windows — OCR skipped to avoid N-window explosion
      const wins = enumWindowsInZOrder();
      updateWindowCache(wins);
      const filteredWins = wins
        .filter((w) => w.region.width >= 100 && w.region.height >= 50)
        .slice(0, 10);
      const results = await Promise.all(
        filteredWins.map(async (w) => {
          try { return JSON.parse(await buildUiaText(w.title)); } catch { return { window: w.title, elements: [] }; }
        })
      );
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ detail: "text", windows: results }, null, 2) }],
      };
    }

    // ── detail=image (default): actual screenshot pixels ─────────────────────
    const captureOpts = dotByDot
      ? { format: "webp" as const, webpQuality, grayscale, dotByDotMaxDimension }
      : { maxDimension, grayscale };

    // internal #393: a window named by its handle is captured as itself, untitled included; before, an
    // untitled one fell through to a capture of the whole screen.
    if (effectiveTitle || resolvedWin?.hwnd != null) {
      // hwnd-first resolution: prefer resolvedWin.hwnd (from resolveWindowTarget,
      // case 1 hwnd / case 2 @active / case 4 dialog-via-owner), else find the
      // window by title via enumWindowsInZOrder so we get a real bigint hwnd
      // (nutjs getWindows returns an opaque `windowHandle` that we cannot
      // reliably pass to PrintWindow). Same-name windows are an inherent
      // ambiguity here — resolvedWin already disambiguates when caller passed
      // an explicit hwnd.
      let targetHwnd: bigint | null = resolvedWin?.hwnd ?? null;
      let windowRegion: { x: number; y: number; width: number; height: number } | undefined;
      // Public #1068 (/code-review): the captured window's own title, not the text searched for.
      let capturedTitle: string | null = null;
      if (targetHwnd !== null && resolvedWin) {
        // The handle's window, untitled included. One that cannot be placed is not swapped for a window
        // found by title (gate 2 on #963): the answer is that the named window was not found.
        const named = windowOfHandle(enumWindowsInZOrder(), targetHwnd);
        if (!named) {
          return failWith(`WindowNotFound: no visible window with hwnd "${String(targetHwnd)}"`, "screenshot");
        }
        windowRegion = { ...named.region };
        capturedTitle = named.title;
      }
      if (!windowRegion && effectiveTitle) {
        const wins = enumWindowsInZOrder();
        const match = pickByTitle(wins, effectiveTitle);
        if (match) {
          targetHwnd = match.hwnd;
          windowRegion = { x: match.region.x, y: match.region.y, width: match.region.width, height: match.region.height };
          capturedTitle = match.title;
        }
      }
      if (!windowRegion || targetHwnd === null) {
        return effectiveTitle
          ? failWith(`Window not found: "${effectiveTitle}"`, "screenshot", { windowTitle: effectiveTitle })
          : failWith(`WindowNotFound: no visible window with hwnd "${String(resolvedWin?.hwnd)}"`, "screenshot");
      }
      // Public #1067: PrintWindow on a minimized window answers its caption buttons as a capture (160x28 on win2).
      refuseIfMinimized(targetHwnd, "screenshot");

      // Populate caches for homing. This is the primary coordinate-copy path
      // (dotByDot=true / detail='image' single-window capture), so it must seed
      // homing just like detail='text'/'ocr' do:
      //   - updateWindowCache gives applyHoming a live HWND to resolve at click
      //     time (getCachedWindowByTitle), and
      //   - saveSnapshot preserves this screenshot-time window position so the
      //     delta survives focus_window / window_dock mutating the main cache
      //     between this capture and the follow-up mouse_click.
      const winsNow = enumWindowsInZOrder();
      updateWindowCache(winsNow);
      saveSnapshotIfTitleFindsIt(winsNow, effectiveTitle, { hwnd: targetHwnd, region: windowRegion });

      let originX = windowRegion.x;
      let originY = windowRegion.y;

      // Sub-crop: treat region as window-local screen coordinates.
      // Clamp to window bounds and compute absolute capture region.
      let captureRegion: { x: number; y: number; width: number; height: number };
      let cropForCapture: { x: number; y: number; width: number; height: number } | undefined;
      if (region) {
        const clampedX = Math.max(0, Math.min(region.x, windowRegion.width - 1));
        const clampedY = Math.max(0, Math.min(region.y, windowRegion.height - 1));
        const clampedW = Math.min(region.width, windowRegion.width - clampedX);
        const clampedH = Math.min(region.height, windowRegion.height - clampedY);
        captureRegion = {
          x: windowRegion.x + clampedX,
          y: windowRegion.y + clampedY,
          width: clampedW,
          height: clampedH,
        };
        originX = captureRegion.x;
        originY = captureRegion.y;
        // For PrintWindow we capture the full window then crop in encode; for
        // BitBlt fallback we capture the absolute screen region. The encode
        // path handles both via opts.crop in window-local coords.
        cropForCapture = { x: clampedX, y: clampedY, width: clampedW, height: clampedH };
      } else {
        captureRegion = windowRegion;
      }

      // PrintWindow primary + BitBlt fallback. Pass the FULL window rect to
      // both branches — sub-region crops are applied uniformly at encode time
      // via opts.crop (window-local coords). Passing the sub-region rect to
      // the helper would break the BitBlt branch: it would grab a sub-region
      // sized buffer and then opts.crop would either crash or pick the wrong
      // pixels. See captureWindowRawWithFallback docstring.
      const result = await captureWindowWithFallback(
        targetHwnd,
        windowRegion,
        cropForCapture ? { ...captureOpts, crop: cropForCapture } : captureOpts,
      );

      // hints: surface capture source + fallback reason for downstream
      // diagnostics. Only emit warnings[] when a fallback actually fired.
      const captureHints: {
        captureSource: CaptureSource;
        captureFallbackReason?: CaptureFallbackReason;
        captureBlocked?: boolean;
        warnings?: string[];
      } = { captureSource: result.source };
      const localWarnings: string[] = [...screenshotWarnings];
      if (result.fallbackReason !== null) {
        // Keep the reason as a diagnostic regardless of which rung served the
        // frame (for source="wgc" it records why PrintWindow was abandoned).
        captureHints.captureFallbackReason = result.fallbackReason;
      }
      // ADR-027 R9/AC8 — no capture rung produced non-black pixels, so the
      // returned image is a uniform black frame. Surface that explicitly and
      // SUPERSEDE the BitBlt "overlapping windows" hint below — a uniformly
      // black frame is not showing an occluding window. The wording describes
      // only the OUTCOME (the returned image), NOT which specific rungs ran:
      // some rungs may have failed (PrintWindow threw) or been skipped (WGC
      // ineligible/unsupported), so enumerating "PrintWindow + WGC + BitBlt all
      // returned black" would be a false diagnosis (Codex review). It is also
      // HEDGED: pixels alone cannot tell a genuinely-black window (dark terminal
      // / video / fresh GPU app) from uncapturable content (DRM / secure desktop
      // / hardware overlay), so we do NOT assert the content is protected. Fixed
      // strings only (CWE-94).
      if (result.captureBlocked) {
        captureHints.captureBlocked = true;
        localWarnings.push(
          "The captured image is a uniform all-black frame and could not be verified as real window content. The window may legitimately be black (a dark terminal, a black or letterboxed video frame, or a freshly-launched GPU app) OR its content may be uncapturable (DRM-protected video, a secure-desktop / UAC prompt, or a hardware-overlay surface) — treat the image as unverified."
        );
      } else if (result.source === "bitblt-fallback") {
        // The occlusion-risk warnings describe the BitBlt fallback ONLY. A WGC
        // rescue (source="wgc") reads the DWM composition surface and is
        // occlusion-immune, so it must not inherit the "may show overlapping
        // windows" text even though it carries a fallbackReason (ADR-027 Phase 2).
        // Fixed strings only (no variable interpolation — CWE-94 guidance).
        if (result.fallbackReason === "printwindow-failed") {
          localWarnings.push(
            "PrintWindow returned no data; capture fell back to a BitBlt of the on-screen region. The image may show overlapping windows if any sit on top of the target."
          );
        } else if (result.fallbackReason === "printwindow-all-black") {
          localWarnings.push(
            "PrintWindow returned an all-black frame; capture fell back to a BitBlt of the on-screen region. If the target window is legitimately black (terminal, dark editor, video), pass mode='background' to capture the window itself (its composition surface or PrintWindow) rather than the screen region."
          );
        }
      }
      if (localWarnings.length > 0) captureHints.warnings = localWarnings;

      let dimensionText: string;
      // Internal #246: a WGC rescue frame starts at the visible frame, not the rect's corner; its
      // origin comes from there, or it gets none when that cannot be read.
      const rescueFrame = result.source === "wgc"
        ? capturedFrameRect(targetHwnd, result.source, windowRegion, cropForCapture ? undefined : (result.sourceSize ?? result))
        : null;
      // Public #1068: the origin the text gives, as data (null where it gives none), and the scale unrounded.
      let structuredOrigin: { x: number; y: number } | null = null;
      if (dotByDot && result.source === "wgc" && !rescueFrame) {
        dimensionText =
          `Screenshot (dot-by-dot): ${result.width}x${result.height}px | no screen origin: this frame came from the ` +
          "window's composition surface and starts at its visible frame, which could not be read. For screen coordinates use desktop_discover.";
      } else if (dotByDot) {
        const ox = rescueFrame ? rescueFrame.x + (cropForCapture?.x ?? 0) : originX;
        const oy = rescueFrame ? rescueFrame.y + (cropForCapture?.y ?? 0) : originY;
        dimensionText = formatOriginText(ox, oy, result.width, result.height, result.scale);
        structuredOrigin = { x: ox, y: oy };
      } else {
        const scaleNote = (region && (region.width !== captureRegion.width || region.height !== captureRegion.height))
          ? ` [region clamped to window bounds]`
          : "";
        dimensionText = `Screenshot captured: ${result.width}x${result.height}px${scaleNote}`;
      }

      // ADR-026 §2.1/§3: persist + by-ref. Default returns a resource_link only;
      // confirmImage (explicit pixels) and dotByDot (pixel-coordinate use) also
      // embed the inline image. The dimension/coords text is always kept.
      return buildImageResponse({
        base64: result.base64,
        mimeType: result.mimeType,
        width: result.width,
        height: result.height,
        wantInline: confirmImage || dotByDot,
        textBlocks: [dimensionText, JSON.stringify({ hints: captureHints })],
        meta: { tag: effectiveTitle },
        identify: windowIdentityFor,
        ...(result.sourceSize && { cropSize: result.sourceSize }),
        ...(result.grayscale && { grayscale: true }),
        structured: {
          dotByDot,
          origin: structuredOrigin,
          scale: dotByDot ? (result.scale ?? 1) : null,
          window: { hwnd: String(targetHwnd), title: capturedTitle, rect: windowRegion },
          // The rect the image starts at: a WGC frame is the window's visible frame, not its rect (win2 on #1076:
          // origin minus window.rect was not the crop). null when that frame could not be read.
          frameRect: result.source === "wgc" ? rescueFrame : windowRegion,
          captureSource: result.source,
        },
      });
    } else if (displayId !== undefined) {
      const monitors = enumMonitors();
      const mon = monitors.find((m) => m.id === displayId);
      if (!mon) {
        return {
          content: [{
            type: "text" as const,
            text: `Display ${displayId} not found. Available: ${monitors.map((m) => m.id).join(", ")}`,
          }],
        };
      }
      const result = await captureDisplay(mon.bounds, captureOpts);
      const dimensionText = dotByDot
        ? formatOriginText(mon.bounds.x, mon.bounds.y, result.width, result.height, result.scale)
        : `Screenshot captured: ${result.width}x${result.height}px`;
      return buildImageResponse({
        base64: result.base64,
        mimeType: result.mimeType,
        width: result.width,
        height: result.height,
        wantInline: confirmImage || dotByDot,
        textBlocks: [dimensionText],
        meta: { tag: `display-${displayId}` },
        identify: windowIdentityFor,
        structured: {
          dotByDot,
          origin: dotByDot ? { x: mon.bounds.x, y: mon.bounds.y } : null,
          scale: dotByDot ? (result.scale ?? 1) : null,
          displayId,
        },
      });
    } else {
      const result = await captureScreen(region, captureOpts);
      let dimensionText: string;
      // Public #1068: as data, the origin the text gives (a region's corner), and the scale unrounded. A full-screen
      // dot-by-dot capture is the primary monitor, whose corner is (0, 0) ("no origin offset", as the text says).
      const structuredOrigin = dotByDot ? (region ? { x: region.x, y: region.y } : { x: 0, y: 0 }) : null;
      if (dotByDot && region) {
        dimensionText = formatOriginText(region.x, region.y, result.width, result.height, result.scale);
      } else if (dotByDot) {
        dimensionText = `Screenshot (dot-by-dot): ${result.width}x${result.height}px`;
        if (result.scale !== undefined) {
          dimensionText += ` | scale: ${result.scale.toFixed(4)} (full screen, no origin offset)`;
        }
      } else {
        dimensionText = `Screenshot captured: ${result.width}x${result.height}px`;
      }
      return buildImageResponse({
        base64: result.base64,
        mimeType: result.mimeType,
        width: result.width,
        height: result.height,
        wantInline: confirmImage || dotByDot,
        textBlocks: [dimensionText],
        meta: { tag: "fullscreen" },
        identify: windowIdentityFor,
        structured: {
          dotByDot,
          origin: structuredOrigin,
          scale: dotByDot ? (result.scale ?? 1) : null,
        },
      });
    }
  } catch (err) {
    return failWith(err, "screenshot");
  }
};

export const screenshotBgHandler = async ({
  windowTitle,
  hwnd: hwndParam,
  region,
  maxDimension,
  dotByDot,
  dotByDotMaxDimension,
  grayscale,
  webpQuality,
  fullContent,
}: {
  windowTitle: string;
  hwnd?: string;
  region?: { x: number; y: number; width: number; height: number };
  maxDimension: number;
  dotByDot: boolean;
  dotByDotMaxDimension?: number;
  grayscale: boolean;
  webpQuality: number;
  fullContent: boolean;
}): Promise<ToolResult> => {
  try {
    const resolvedWin = await resolveWindowTarget({ hwnd: hwndParam, windowTitle });
    const effectiveTitle = resolvedWin?.title ?? windowTitle;
    const bgWarnings: string[] = [...(resolvedWin?.warnings ?? [])];

    let hwnd: bigint | null = null;
    let foundTitle = "";
    let windowScreenRegion: { x: number; y: number; width: number; height: number } | null = null;

    // Internal #243: a window resolved above (by hwnd, @active or a dialog rescue) is the one
    // captured, without matching its title again over nut-js's list, where another window with the
    // same text could come first. A plain title that matches a top-level window resolves to null and
    // is still matched here. That loop handed nut-js's handle — a number — to natives that take a
    // BigInt, which threw with an empty message, so every background capture failed as
    // "screenshot failed: " (win2, 2026-10-04, since at least 1.16.0); it is a BigInt first now.
    if (resolvedWin) {
      hwnd = resolvedWin.hwnd;
      foundTitle = resolvedWin.title;
      windowScreenRegion = getWindowRectByHwnd(hwnd);
    } else {
      // Public #1067 (/code-review): a minimized match is kept only for when no shown one comes after it.
      let minimizedMatch: { h: bigint; title: string } | null = null;
      for (const win of await getWindows()) {
        const raw = (win as unknown as { windowHandle: unknown }).windowHandle;
        const h = typeof raw === "number" || typeof raw === "bigint" ? BigInt(raw) : null;
        const title = h ? getWindowTitleW(h) : await win.title;
        if (title.toLowerCase().includes(effectiveTitle.toLowerCase())) {
          if (h && getWindowRenderState(h)?.minimized === true) {
            minimizedMatch ??= { h, title };
            continue;
          }
          hwnd = h;
          foundTitle = title;
          // GetWindowRect, as the resolved path uses: nut-js's region is clamped to the primary
          // monitor, so a window on another monitor or past an edge got a wrong origin, and #246's
          // before/after rect comparison never matched it (gate 2 on 556d72b5). nut-js only when
          // that cannot be read.
          windowScreenRegion = h ? getWindowRectByHwnd(h) : null;
          if (!windowScreenRegion) {
            const reg = await win.region;
            windowScreenRegion = { x: reg.left, y: reg.top, width: reg.width, height: reg.height };
          }
          break;
        }
      }
      if (hwnd === null && minimizedMatch) {
        hwnd = minimizedMatch.h;
        foundTitle = minimizedMatch.title;
        windowScreenRegion = getWindowRectByHwnd(hwnd);
      }
    }

    // internal #248 (win2): a plain title that more than one window carries captured the first in
    // nut-js's list without a word. Counted with the matcher `resolveWindowTarget` used for it (plain
    // top-level windows, dialogs and owned windows left out), and said in the words other tools use.
    if (hwnd && resolvedWin === null) {
      const matches = findPlainTopLevelWindowsByTitle(effectiveTitle, { excludeMinimized: false, excludeDialogsAndOwned: true, logAs: "off" });
      // The window captured is always one of the count: this loop can take an owned window the matcher
      // leaves out (win2 on #924: "3 windows match" beside four names).
      const others = matches.filter((m) => m.hwnd !== hwnd);
      const total = others.length + 1;
      if (total > 1) {
        const named = others.slice(0, 5).map((m) => `"${m.title}" (hwnd ${String(m.hwnd)})`).join(", ");
        const more = others.length > 5 ? ` and ${others.length - 5} more` : "";
        bgWarnings.push(
          `${total} windows match "${effectiveTitle}"; captured "${foundTitle}" (hwnd ${String(hwnd)}), not ${named}${more}. Pass hwnd to capture another.`,
        );
      }
    }

    if (!hwnd) {
      // Phase 4: surfaced to LLM via screenshot(mode='background') dispatcher.
      return failWith(`Window not found: "${effectiveTitle}"`, "screenshot", { windowTitle: effectiveTitle });
    }

    // Build capture options with optional sub-crop (image-local coordinates).
    // For screenshot_background, region is in image pixel space (PrintWindow output).
    let crop: { x: number; y: number; width: number; height: number } | undefined;
    if (region) {
      crop = {
        x: Math.max(0, region.x),
        y: Math.max(0, region.y),
        width: region.width,
        height: region.height,
      };
    }

    const captureOpts = dotByDot
      ? { format: "webp" as const, webpQuality, grayscale, dotByDotMaxDimension, crop }
      : { maxDimension, grayscale, crop };

    // PW_RENDERFULLCONTENT=2 for GPU windows; legacy flag=0 when fullContent=false
    const pwFlags = fullContent ? 2 : 0;

    // Public #1067: the background roads answer a minimized window's caption buttons too (with fullContent as well).
    refuseIfMinimized(hwnd, "screenshot");
    const result = await captureWindowBackground(hwnd, captureOpts, pwFlags);

    let dimensionText: string;
    // A WGC frame starts at the window's visible (DWM) frame, not at GetWindowRect's corner, which
    // includes the invisible resize border: win2 measured the image 7 px right of that corner
    // (2026-10-04, internal #243). Its origin is the visible frame (internal #246); when that cannot
    // be read, it gets none. PrintWindow renders the whole rect, so the rect is its frame.
    const visibleFrameOnly = result.source === "wgc";
    const frame = visibleFrameOnly
      ? capturedFrameRect(
          hwnd,
          result.source,
          windowScreenRegion ?? { x: 0, y: 0, width: 0, height: 0 },
          region ? undefined : (result.sourceSize ?? result),
        )
      : windowScreenRegion;
    let originPrinted = false;
    let structuredOrigin: { x: number; y: number } | null = null;
    if (dotByDot && frame) {
      originPrinted = true;
      // Compute screen-space origin: the frame's corner + region offset (both in physical pixels).
      // The offset the crop used, clamped at 0 as it was (codex on c183454c), not the raw request.
      const regionOffsetX = crop ? crop.x : 0;
      const regionOffsetY = crop ? crop.y : 0;
      const originX = frame.x + regionOffsetX;
      const originY = frame.y + regionOffsetY;
      dimensionText = formatOriginText(originX, originY, result.width, result.height, result.scale);
      structuredOrigin = { x: originX, y: originY };
      if (region) {
        dimensionText += ` [sub-crop applied: (${region.x},${region.y}) ${region.width}x${region.height} image-local]`;
      }
    } else if (dotByDot && visibleFrameOnly) {
      dimensionText =
        `Background capture (dot-by-dot) of "${foundTitle}": ${result.width}x${result.height}px` +
        (result.scale !== undefined ? ` | scale: ${result.scale.toFixed(4)}` : "") +
        " | no screen origin: this image starts at the window's visible frame, which could not be read." +
        " For screen coordinates use desktop_discover." +
        (region
          ? ` [sub-crop applied: (${region.x},${region.y}) ${region.width}x${region.height}, relative to the visible frame]`
          : "");
    } else if (dotByDot) {
      dimensionText = `Background capture (dot-by-dot) of "${foundTitle}": ${result.width}x${result.height}px`;
      if (result.scale !== undefined) {
        dimensionText += ` | scale: ${result.scale.toFixed(4)} | screen_x = window.x + image_x / ${result.scale.toFixed(4)}`;
      }
    } else {
      dimensionText = `Background capture of "${foundTitle}": ${result.width}x${result.height}px`;
    }

    // ADR-026 §3 / §2.2(c) exception: mode='background' keeps the inline image
    // (passing mode='background' IS the pixel request → wantInline=true) AND
    // additionally persists + attaches a by-ref link so re-viewing later is cheap.
    // Public #1068: the capture's geometry, from the values the text was made from. Public #1070: saved with it too.
    const structuredBg = {
      dotByDot,
      origin: structuredOrigin,
      scale: dotByDot ? (result.scale ?? 1) : null,
      window: { hwnd: String(hwnd), title: foundTitle || effectiveTitle, rect: windowScreenRegion },
      // The rect the image starts at (a WGC frame is the visible frame); origin = frameRect + the crop.
      frameRect: frame ?? null,
      captureSource: result.source,
    };
    const geometryBg = captureGeometry(structuredBg, windowIdentityFor, result.sourceSize, result.grayscale);
    const { blocks, warning, captureId, uri } = buildImageBlocks({
      base64: result.base64,
      mimeType: result.mimeType,
      width: result.width,
      height: result.height,
      wantInline: true,
      meta: { tag: foundTitle || effectiveTitle, ...(geometryBg && { geometry: geometryBg }) },
      // The default description says the text carries click coordinates; only the branch that
      // prints an origin does (win2 on 9ca8f5a4, internal #243; gate 2 on 2bee92aa).
      ...(!originPrinted && {
        describe: (info: { width: number; height: number; mimeType: string; bytes: number }) =>
          `Screenshot ${info.width}×${info.height} (${info.mimeType}, ${info.bytes} bytes). ` +
          "Open this resource only if you need to inspect the pixels again. This capture gives no " +
          "screen origin for clicking — use desktop_discover for coordinates.",
      }),
    });
    const allBgWarnings = warning ? [...bgWarnings, warning] : [...bgWarnings];
    // ADR-027 R9/AC8 — captureBlocked means no capture rung produced non-black
    // pixels for this background capture, so the returned image is a uniform
    // black frame. Surface it explicitly instead of returning a silent black
    // image. The wording describes only the OUTCOME (the returned image), NOT
    // which rungs ran — on the documented PrintWindow-only paths (fullContent=
    // false, client-only, hidden/minimized/cloaked, WGC unsupported) WGC is
    // never attempted, so claiming "via WGC and PrintWindow" would be misleading
    // (Codex review). It is also HEDGED — pixels can't tell a genuinely-black
    // window from uncapturable content. Fixed string only (CWE-94).
    const captureBlocked = result.captureBlocked === true;
    if (captureBlocked) {
      allBgWarnings.push(
        "The background capture is a uniform all-black frame and could not be verified as real window content. The window may legitimately be black (a dark terminal, a black or letterboxed video frame, or a freshly-launched GPU app) OR its content may be uncapturable (DRM-protected video, a secure-desktop / UAC prompt, or a hardware-overlay surface) — treat the image as unverified."
      );
    }
    return {
      content: [
        ...blocks,
        { type: "text" as const, text: dimensionText },
        ...(allBgWarnings.length > 0 ? [{ type: "text" as const, text: JSON.stringify({ hints: { ...(captureBlocked ? { captureBlocked: true } : {}), warnings: allBgWarnings } }) }] : []),
        // Public #1068: the capture's geometry as one JSON block, from the values the text was made from.
        {
          type: "text" as const,
          text: captureBlockText({
            width: result.width, height: result.height, mimeType: result.mimeType, captureId, uri,
            structured: structuredBg,
          }),
        },
      ],
    };
  } catch (err) {
    // Phase 4: surfaced to LLM via screenshot(mode='background') dispatcher.
    return failWith(err, "screenshot");
  }
};

export const screenshotOcrHandler = async ({
  windowTitle,
  hwnd: hwndParam,
  language,
  region: subRegion,
}: {
  windowTitle: string;
  hwnd?: string;
  language: string;
  region?: { x: number; y: number; width: number; height: number };
}): Promise<ToolResult> => {
  try {
    const resolvedWin = await resolveWindowTarget({ hwnd: hwndParam, windowTitle });
    const effectiveTitle = resolvedWin?.title ?? windowTitle;
    const ocrWarnings: string[] = [...(resolvedWin?.warnings ?? [])];
    const wins = enumWindowsInZOrder();
    // internal #393 (gate 2 on #963): a window named by its handle is OCR'd as itself, untitled included,
    // and is not swapped for a window found by title.
    const win = resolvedWin?.hwnd != null
      ? windowOfHandle(wins, resolvedWin.hwnd)
      : pickByTitle(wins, effectiveTitle) ?? null;
    if (win) {
      updateWindowCache(wins);
      saveSnapshotIfTitleFindsIt(wins, effectiveTitle, win);
    }
    if (!win) {
      // Phase 4: surfaced to LLM via screenshot(detail='ocr') dispatcher.
      return resolvedWin?.hwnd != null
        ? failWith(`WindowNotFound: no visible window with hwnd "${String(resolvedWin.hwnd)}"`, "screenshot")
        : failWith(`Window not found: "${effectiveTitle}"`, "screenshot", { windowTitle: effectiveTitle });
    }

    const origin = { x: win.region.x, y: win.region.y };

    // Use PrintWindow (PW_RENDERFULLCONTENT) so the window is captured correctly
    // even when covered by other windows (e.g. Claude Code on top of Paint).
    // For sub-region: still use PrintWindow for the full window, then crop in
    // scale math by adjusting the origin and using only the sub-region slice.
    // Internal #247: a frozen app's capture is its last frame (gate 2 on #769: this road did not
    // go through the OCR entries that refuse it).
    refuseIfFrozen(win.hwnd, "screenshot");
    refuseIfMinimized(win.hwnd, "screenshot");
    const captured = await captureWindowBackground(win.hwnd, ocrCaptureOptions(win.hwnd));
    // Internal #246: a WGC frame covers the visible frame, not the rect; map through what it covers.
    // When the frame cannot be read or its shape is not the capture's, the rect, as before #246.
    // The frame's own size for the shape check: the OCR scale rounds each side on its own (/code-review on #1085).
    const mappedFrame = capturedFrameRect(win.hwnd, captured.source, win.region, captured.sourceSize ?? captured);
    const frame = mappedFrame ?? win.region;
    if (mappedFrame === null && captured.source === "wgc") ocrWarnings.push(FRAME_UNMAPPED_WARNING); // internal #457
    origin.x = frame.x;
    origin.y = frame.y;
    const scaleX = frame.width / captured.width;
    const scaleY = frame.height / captured.height;

    // If a sub-region was requested, restrict which words survive later. It is relative to the origin this reply reports
    // — the frame the words map through (the visible frame on WGC), not the rect ~7 px outside it (internal #443) —
    // as an image road's region is relative to the origin it reports.
    const subRegionFilter = subRegion
      ? {
          x: frame.x + subRegion.x,
          y: frame.y + subRegion.y,
          right: frame.x + subRegion.x + subRegion.width,
          bottom: frame.y + subRegion.y + subRegion.height,
        }
      : null;

    const { words: rawWords, deskew } = await runOcr(captured.base64, language);
    const languageWarning = ocrLanguageWarning(language); // internal #357
    if (languageWarning !== null) ocrWarnings.push(languageWarning);

    // Scale image-local bboxes → screen coords, then merge adjacent characters
    const scaledWords = rawWords.map((w) => ({
      ...w, // the engine's line with the text (internal #454)
      bbox: {
        x: Math.round(origin.x + w.bbox.x * scaleX),
        y: Math.round(origin.y + w.bbox.y * scaleY),
        width: Math.max(1, Math.round(w.bbox.width * scaleX)),
        height: Math.max(1, Math.round(w.bbox.height * scaleY)),
      },
    }));
    // Merged in the engine's frame, then turned back onto the ink (#1070).
    const merged = undoTextAngle(mergeNearbyWords(scaledWords), deskew, {
      scaleX, scaleY, offsetX: origin.x, offsetY: origin.y,
    });

    // Apply sub-region filter if requested
    const filtered = subRegionFilter
      ? merged.filter((w) => {
          const cx = w.bbox.x + w.bbox.width / 2;
          const cy = w.bbox.y + w.bbox.height / 2;
          return cx >= subRegionFilter.x && cx <= subRegionFilter.right
              && cy >= subRegionFilter.y && cy <= subRegionFilter.bottom;
        })
      : merged;

    const words = filtered.map((w) => ({
      text: w.text,
      clickAt: {
        x: Math.round(w.bbox.x + w.bbox.width / 2),
        y: Math.round(w.bbox.y + w.bbox.height / 2),
      },
    }));

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(
          {
            windowTitle: win.title,
            origin,
            words,
            wordCount: words.length,
            ...(ocrWarnings.length > 0 ? { hints: { warnings: ocrWarnings } } : {}),
          },
          null,
          2
        ),
      }],
    };
  } catch (err) {
    // Phase 4: surfaced to LLM via screenshot(detail='ocr') dispatcher.
    return failWith(err, "screenshot");
  }
};

export const getScreenInfoHandler = async (): Promise<ToolResult> => {
  try {
    const monitors = enumMonitors();
    const virtualScreen = getVirtualScreen();
    const info = {
      virtualScreen,
      displays: monitors.map((m) => ({
        id: m.id,
        primary: m.primary,
        bounds: m.bounds,
        workArea: m.workArea,
        dpi: m.dpi,
        scale: `${m.scale}%`,
      })),
      displayCount: monitors.length,
    };
    return ok(info, true);
  } catch (err) {
    return failWith(err, "get_screen_info");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Envelope-aware registration (walking skeleton expansion swimlane 2 / L5 query)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `screenshot` registration schema with `include?: string[]` injected
 * (PR #112 pattern). Tool source files don't declare `include` themselves
 * (ADR-010 §1.5 spirit) — the L5 wrapper helper owns both schema injection
 * and runtime peek+strip. Used by both `registerScreenshotTools` and
 * `./macro.ts` `TOOL_REGISTRY.screenshot` so `run_macro` dispatcher reuses
 * the SAME wrapped instance (Opus P1-1 同型 strip risk for macro path).
 */
export const screenshotRegistrationSchema = withEnvelopeIncludeSchema(screenshotSchema);

/**
 * Envelope-aware `screenshot` handler. Wraps `screenshotHandler` with
 * `makeQueryWrapper` (S4 query-axis wrapper). screenshot is a read-only
 * observation (screen / window / region capture, no side effects), so the
 * query axis is correct — L1 ToolCallStarted / ToolCallCompleted events
 * are commit-axis only and are NOT emitted here.
 *
 * S5 caused_by linkage is intentionally NOT wired in this expansion PR:
 *   - `causedByProjector` omitted → makeQueryWrapper takes the S4 fast path
 *     (`makeEnvelopeAware`-only branch, sub-plan §4.5 既存 caller 破壊なし)
 *   - per-call `include=["envelope"]` opt-in + env `DESKTOP_TOUCH_ENVELOPE=1`
 *     server default still take effect (G3-1 〜 G3-8 contracts)
 *   - `include=["causal"]` callers see the envelope shape WITHOUT
 *     `caused_by` / `based_on` projection — this matches the S4-default
 *     behaviour for tools that have not opted into S5 wiring yet
 *
 * Used by both `server.tool("screenshot", …)` (this file) and
 * `./macro.ts` `TOOL_REGISTRY.screenshot` (PR #112 shared registration
 * handler pattern, prevents `args.include` strip on the macro path).
 */
export const screenshotRegistrationHandler = makeQueryWrapper(
  screenshotHandler as (args: Record<string, unknown>) => Promise<ToolResult>,
  "screenshot",
  {
    causedByProjector: genericQueryCausedByProjector,
    getSessionId: defaultQuerySessionId,
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// Registration
// ─────────────────────────────────────────────────────────────────────────────

export function registerScreenshotTools(server: McpServer): void {
  server.tool(
    "screenshot",
    buildDesc({
      purpose: "Capture desktop, window, or region across detail levels (meta / text / image / som / ocr) and capture modes (normal / background).",
      details:
        "detail='meta' (default) returns window titles+positions only (~20 tok/window, no image). " +
        "detail='text' returns UIA actionable elements with clickAt coords, no image (~100-300 tok). " +
        "detail='som' returns OCR-detected elements with IDs plus a Set-of-Marks annotated image delivered by-ref by default (bypasses UIA entirely). " +
        "detail='ocr' returns Windows OCR words with screen-pixel clickAt coords (Phase 4: absorbs former screenshot_ocr — use when UIA is sparse and you want to force OCR unconditionally). " +
        "detail='image' and detail='som' both return a cheap by-ref resource_link by default (no inline base64); pass confirmImage=true to also embed the inline image (the annotated bitmap for som). " +
        "mode='background' captures the window itself, hidden or occluded too (not minimized: see below) — from its composition surface (WGC) when it can, else via PrintWindow (Phase 4: absorbs former screenshot_background) — pair with windowTitle/hwnd. " +
        "dotByDot=true returns 1:1 pixel WebP; compute screen coords: screen_x = origin_x + image_x (or screen_x = origin_x + image_x / scale when dotByDotMaxDimension is set — scale printed in response); a WGC frame's origin is the window's visible frame, and when that cannot be read it prints none. " +
        "diffMode=true returns only changed windows after the first call (~160 tok). " +
        "region={x,y,width,height} captures a sub-rectangle (Phase 4: absorbs former scope_element when paired with windowTitle/hwnd — discover element bounds via desktop_discover, then pass region here). " +
        "Data reduction: grayscale=true (−50%), dotByDotMaxDimension=1280 (caps longest edge), windowTitle+region (sub-crop to exclude browser chrome — e.g. region={x:0, y:120, width:1920, height:900}).",
      prefer:
        "Use meta to orient, text before clicking, dotByDot only when precise pixel coords are needed. " +
        "Use detail='som' for native apps or games that do not expose UIA elements (UIA-Blind). " +
        "Use detail='ocr' for OCR-only (skip UIA entirely). " +
        "Use mode='background' when the target window must stay hidden or cannot be brought to foreground. " +
        "Prefer browser_* tools for Chrome. Use diffMode after actions to confirm state changed. " +
        "Only use image+confirmImage when text returned 0 actionable elements and visual inspection is genuinely required.",
      caveats:
        "Default mode scales to maxDimension=768 — image pixels ≠ screen pixels; apply the scale formula before passing to mouse_click. " +
        "Foreground detail='image' returns a by-ref resource_link by default; pass confirmImage=true to also receive inline pixels. " +
        "diffMode requires a prior full-capture baseline (non-diff call or workspace_snapshot) — calling diffMode cold returns a full frame, not a diff. " +
        "mode='background' requires windowTitle or hwnd, and only composes with detail in {'image','meta'} — detail='text'/'som'/'ocr' run only against foreground capture (the dispatcher rejects the conflicting combination). Passing mode='background' is itself the acknowledgement that image pixels are wanted, so confirmImage is NOT required for it (matches the former screenshot_background contract). fullContent=false enables legacy mode (faster but GPU windows may be black). " +
        "detail='ocr' requires windowTitle or hwnd; first call may take ~1s (WinRT cold-start). Without an OCR pack for the language, another installed one reads and hints.warnings says so. " +
        "A minimized target window is refused with code 'WindowMinimized' on the image, background, text, ocr and som roads (a capture would be only its caption buttons; a terminal's text is still read): restore it first.",
      examples: [
        "screenshot() → meta orientation of all windows",
        "screenshot({detail:'text', windowTitle:'Notepad'}) → clickable elements with coords",
        "screenshot({detail:'ocr', windowTitle:'PDF', ocrLanguage:'ja'}) → OCR words with screen-pixel coords",
        "screenshot({mode:'background', windowTitle:'Chrome', dotByDot:true, dotByDotMaxDimension:1280, grayscale:true}) → background-capture pixel-accurate Chrome",
        "screenshot({windowTitle:'Notepad', region:{x:0,y:120,width:600,height:400}}) → cropped sub-region (zoom into element after desktop_discover)",
      ],
    }),
    screenshotRegistrationSchema,
    screenshotRegistrationHandler as typeof screenshotHandler
  );

  // Phase 4: screenshot_background / screenshot_ocr / scope_element privatized
  // — entry-points removed, handlers retained as internal exports (the
  // dispatcher above routes via mode='background' / detail='ocr' / region).
  // get_screen_info is privatized in batch 4d; use desktop_state({includeScreen:true}).
  // (memory: feedback_disable_via_entry_block.md)
}
