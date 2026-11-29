/**
 * Public #1067 — screenshot does not answer a minimized window's caption buttons as its capture, or its controls as
 * they were before it was minimized.
 *
 * MEASURED by win2 on main c41da467 (internal dev/w1067-w1071): on a minimized WinForms window and a minimized Chrome,
 * the image roads (dotByDot, background, fullContent) answered ok with a 160x28 frame of the caption buttons, OCR 0
 * words, and detail:'text' the pre-minimize controls (warm cache) or only the caption buttons near (-32000, -32000).
 * desktop_discover still read Chrome's real UIA tree, so it is not part of this.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

// ─── Hoisted mocks ────────────────────────────────────────────────────────────
const { mockGetWindowClassName, mockGetTextViaTextPattern, mockGetUiElements, mockGetWindowProcessId, mockGetProcessIdentityByPid, mockEnumWindowsInZOrder, mockGetWindowTitleW, mockGetWindowRectByHwnd, mockIsWindowProcessFrozen, mockVisibleFrame, mockHasBuffer, mockCaptureAllLayers, mockCaptureAndDiff, mockUpdateWindowCache, mockSaveSnapshot, mockGetWindows, mockResolveWindowTarget, mockCaptureWindowBackground, mockCaptureWindowWithFallback, mockRenderState } = vi.hoisted(() => ({
  mockRenderState: vi.fn(),
  mockGetWindowClassName: vi.fn(() => ""),
  mockGetTextViaTextPattern: vi.fn(),
  mockGetUiElements: vi.fn(),
  mockGetWindowProcessId: vi.fn(() => 1234),
  mockGetProcessIdentityByPid: vi.fn(() => ({ pid: 1234, processName: "pwsh", processStartTimeMs: 100 })),
  mockEnumWindowsInZOrder: vi.fn(),
  mockGetWindowTitleW: vi.fn(),
  mockGetWindowRectByHwnd: vi.fn(),
  mockIsWindowProcessFrozen: vi.fn(),
  mockVisibleFrame: vi.fn(),
  mockHasBuffer: vi.fn(),
  mockCaptureAllLayers: vi.fn(),
  mockCaptureAndDiff: vi.fn(),
  mockUpdateWindowCache: vi.fn(),
  mockSaveSnapshot: vi.fn(),
  mockGetWindows: vi.fn(),
  mockResolveWindowTarget: vi.fn(),
  mockCaptureWindowBackground: vi.fn(),
  mockCaptureWindowWithFallback: vi.fn(),
}));

vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  return {
    ...actual,
    enumWindowsInZOrder: mockEnumWindowsInZOrder,
    getWindowTitleW: mockGetWindowTitleW,
    getWindowRectByHwnd: mockGetWindowRectByHwnd,
    isWindowProcessFrozen: mockIsWindowProcessFrozen,
    getWindowClassName: mockGetWindowClassName,
    getWindowProcessId: mockGetWindowProcessId,
    getProcessIdentityByPid: mockGetProcessIdentityByPid,
    getWindowRenderState: mockRenderState,
  };
});
vi.mock("../../src/engine/uia-bridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/uia-bridge.js")>();
  return { ...actual, getTextViaTextPattern: mockGetTextViaTextPattern, getUiElements: mockGetUiElements };
});
vi.mock("../../src/engine/layer-buffer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/layer-buffer.js")>();
  return { ...actual, hasBuffer: mockHasBuffer, captureAllLayers: mockCaptureAllLayers, captureAndDiff: mockCaptureAndDiff };
});
vi.mock("../../src/engine/window-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/window-cache.js")>();
  return { ...actual, updateWindowCache: mockUpdateWindowCache, saveSnapshot: mockSaveSnapshot };
});
// Complete fake (NOT importOriginal): nut-js loads native libXtst at import and
// aborts on a Linux unit runner (Codex review). screenshot.ts only uses
// getWindows from nutjs and no other module in its eval graph imports nutjs, so a
// complete fake keeps the whole suite hermetic on the normal unit lane.
vi.mock("../../src/engine/nutjs.js", () => ({ getWindows: mockGetWindows }));
vi.mock("../../src/tools/_resolve-window.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/_resolve-window.js")>();
  return { ...actual, resolveWindowTarget: mockResolveWindowTarget };
});
// image.js imports nutjs (screen, Region) → complete fake here too so the real
// module (and its native nut-js dep) never loads. screenshot.ts imports four
// image fns; only captureWindowBackground is exercised — the rest are stubs.
vi.mock("../../src/engine/image.js", () => ({
  captureWindowBackground: mockCaptureWindowBackground,
  captureScreen: vi.fn(),
  captureDisplay: vi.fn(),
  captureWindowWithFallback: mockCaptureWindowWithFallback,
  // Internal #246: the real rule (a WGC frame covers the visible frame), with that frame mocked.
  capturedFrameRect: (_hwnd: unknown, source: string, rect: unknown) => (source === "wgc" ? mockVisibleFrame() : rect),
}));

// internal #363: OCR by handle is the seam; everything else in ocr-bridge is real.
const { mockRecognizeWindowByHwnd, mockRecognizeWindow, mockOcrLanguageWarning, mockRunSomPipeline } = vi.hoisted(() => ({ mockRunSomPipeline: vi.fn(), mockRecognizeWindowByHwnd: vi.fn(), mockRecognizeWindow: vi.fn(), mockOcrLanguageWarning: vi.fn(() => null as string | null) }));
vi.mock("../../src/engine/ocr-bridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/ocr-bridge.js")>();
  return { ...actual, recognizeWindowByHwnd: mockRecognizeWindowByHwnd, recognizeWindow: mockRecognizeWindow, ocrLanguageWarning: mockOcrLanguageWarning, runSomPipeline: mockRunSomPipeline };
});

const { screenshotHandler, screenshotBgHandler, screenshotOcrHandler } = await import("../../src/tools/screenshot.js");

let cacheDir: string;
beforeEach(() => {
  vi.clearAllMocks();
  cacheDir = path.join(os.tmpdir(), `dt-1067-${crypto.randomBytes(6).toString("hex")}`);
  process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR = cacheDir;
});
afterEach(() => {
  delete process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR;
  try { fs.rmSync(cacheDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const STOP = new Error("stop: reached the capture or the read");
const game = { hwnd: 4242n, title: "Ruffle - game.swf", region: { x: 100, y: 80, width: 862, height: 752 }, zOrder: 0, isActive: false, isMinimized: true, isMaximized: false, isCloaked: false };
const baseArgs = {
  maxDimension: 768, dotByDot: false, grayscale: false, webpQuality: 60,
  ocrFallback: "auto" as const, ocrLanguage: "ja", preprocessPolicy: "auto" as const, preprocessAdaptive: false,
};

function wire(minimized: boolean | null) {
  // Resolved by its handle, as a title that matches one window is (the background road lists nut-js otherwise).
  mockResolveWindowTarget.mockResolvedValue({ hwnd: game.hwnd, title: game.title, warnings: [] });
  mockEnumWindowsInZOrder.mockReturnValue([{ ...game, isMinimized: minimized === true }]);
  mockGetWindowRectByHwnd.mockReturnValue(game.region);
  mockIsWindowProcessFrozen.mockReturnValue(false);
  mockRenderState.mockReturnValue(minimized === null ? null : { rect: game.region, visible: true, minimized, cloaked: false });
  mockGetUiElements.mockRejectedValue(STOP);
  mockCaptureWindowBackground.mockRejectedValue(STOP);
  mockCaptureWindowWithFallback.mockRejectedValue(STOP);
  mockRecognizeWindowByHwnd.mockRejectedValue(STOP);
  mockRunSomPipeline.mockRejectedValue(STOP);
  mockGetTextViaTextPattern.mockRejectedValue(STOP);
  mockGetWindowClassName.mockReturnValue("WindowsForms10.Window.8.app.0.1");
}

const calls = () => mockGetUiElements.mock.calls.length + mockCaptureWindowBackground.mock.calls.length
  + mockCaptureWindowWithFallback.mock.calls.length + mockRecognizeWindowByHwnd.mock.calls.length
  + mockRunSomPipeline.mock.calls.length + mockGetTextViaTextPattern.mock.calls.length;

const roads: Array<[string, () => Promise<{ content: Array<{ type: string; text?: string }> }>]> = [
  ["detail:'image' dotByDot", () => screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "image", dotByDot: true } as never)],
  ["detail:'text'", () => screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "text" } as never)],
  ["detail:'som'", () => screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "som" } as never)],
  ["mode:'background'", () => screenshotBgHandler({ windowTitle: "Ruffle", maxDimension: 768, dotByDot: false, grayscale: false, webpQuality: 60, fullContent: false })],
  ["mode:'background' fullContent", () => screenshotBgHandler({ windowTitle: "Ruffle", maxDimension: 768, dotByDot: true, grayscale: false, webpQuality: 60, fullContent: true })],
  ["detail:'ocr'", () => screenshotOcrHandler({ windowTitle: "Ruffle", language: "ja" } as never)],
];

const body = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[0]!.text!) as { ok: boolean; code?: string; error?: string; suggest?: string[] };

describe("screenshot refuses a minimized window before capturing or reading it (#1067)", () => {
  for (const [name, call] of roads) {
    it(`${name}: WindowMinimized with the way back, and nothing captured or read`, async () => {
      wire(true);
      const r = body(await call());
      expect(r.ok).toBe(false);
      expect(r.code).toBe("WindowMinimized");
      expect(r.suggest?.join(" ")).toMatch(/focus_window/);
      expect(r.suggest?.join(" ")).toMatch(/desktop_discover/);
      expect(calls()).toBe(0);
    });

    it(`${name}: a window that is not minimized, or one that cannot be told about, is captured as before`, async () => {
      for (const state of [false, null]) {
        vi.clearAllMocks();
        wire(state);
        const r = body(await call());
        expect(r.code).not.toBe("WindowMinimized");
        expect(calls()).toBeGreaterThan(0);
      }
    });
  }
});

describe("what is not refused, and which refusal comes first (#1067, /code-review)", () => {
  it("a minimized terminal keeps its TextPattern road", async () => {
    wire(true);
    mockGetWindowClassName.mockReturnValue("CASCADIA_HOSTING_WINDOW_CLASS");
    const r = body(await screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "text" } as never));
    expect(r.code).not.toBe("WindowMinimized");
  });

  it("a frozen app that is also minimized is told as frozen, the more specific answer", async () => {
    wire(true);
    mockIsWindowProcessFrozen.mockReturnValue(true);
    for (const call of [
      () => screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "text" } as never),
      () => screenshotOcrHandler({ windowTitle: "Ruffle", language: "ja" } as never),
      () => screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "som" } as never),
    ]) expect(body(await call()).code).toBe("WindowFrozen");
  });

  describe("by title, a shown window is taken over a minimized twin listed before it", () => {
    const shown = { ...game, hwnd: 5151n, isMinimized: false };
    function twins(allMinimized: boolean) {
      wire(true);
      mockResolveWindowTarget.mockResolvedValue(null);
      const second = allMinimized ? { ...shown, isMinimized: true } : shown;
      // A minimized window is listed with a zeroed region, as enumWindowsInZOrder lists it.
      mockEnumWindowsInZOrder.mockReturnValue([{ ...game, isMinimized: true, region: { x: 0, y: 0, width: 0, height: 0 } }, second]);
      mockRenderState.mockImplementation((h: bigint) => ({ rect: game.region, visible: true, minimized: h === game.hwnd || allMinimized, cloaked: false }));
      mockGetWindows.mockResolvedValue([game.hwnd, shown.hwnd].map((h) => ({ windowHandle: h, title: Promise.resolve(game.title) })));
      mockGetWindowTitleW.mockReturnValue(game.title);
    }
    const byTitle: Array<[string, () => Promise<{ content: Array<{ text?: string }> }>, () => unknown[] | undefined]> = [
      ["image", () => screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "image", dotByDot: true } as never), () => mockCaptureWindowWithFallback.mock.calls[0]],
      ["background", () => screenshotBgHandler({ windowTitle: "Ruffle", maxDimension: 768, dotByDot: false, grayscale: false, webpQuality: 60, fullContent: false }), () => mockCaptureWindowBackground.mock.calls[0]],
      ["ocr", () => screenshotOcrHandler({ windowTitle: "Ruffle", language: "ja" } as never), () => mockCaptureWindowBackground.mock.calls[0]],
      ["som", () => screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "som" } as never), () => mockRunSomPipeline.mock.calls[0]?.slice(1)],
      ["text", () => screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "text" } as never), () => [mockGetUiElements.mock.calls.length > 0 ? shown.hwnd : undefined]],
    ];
    for (const [name, call, firstCall] of byTitle) {
      it(`${name}: the shown twin is captured`, async () => {
        twins(false);
        const r = body(await call());
        expect(r.code).not.toBe("WindowMinimized");
        expect(firstCall()?.[0]).toBe(shown.hwnd);
        // No homing snapshot of the minimized twin's zeroed region (codex on #1072).
        for (const [, region] of mockSaveSnapshot.mock.calls as Array<[string, { width: number }]>) expect(region.width).toBeGreaterThan(0);
      });
      it(`${name}: refused when every match is minimized`, async () => {
        twins(true);
        expect(body(await call()).code).toBe("WindowMinimized");
      });
    }
  });
});

describe("public #1068 — a window capture carries its geometry as one JSON block, the same values as its text", () => {
  it("dotByDot: origin and scale match the text, with the captured window's own title and the captureId", async () => {
    wire(false);
    // Found by the part "Ruffle" of its title, so the searched text and the window's own title differ.
    mockResolveWindowTarget.mockResolvedValue(null);
    mockCaptureWindowWithFallback.mockResolvedValue({
      base64: Buffer.from("img").toString("base64"), mimeType: "image/webp", width: 862, height: 752, source: "printwindow",
    });
    const r = await screenshotHandler({ ...baseArgs, windowTitle: "Ruffle", detail: "image", dotByDot: true } as never) as {
      content: Array<{ type: string; text?: string }>; structuredContent?: unknown;
    };
    const header = r.content.find((b) => b.type === "text" && b.text?.startsWith("Screenshot"))!.text!;
    const m = /origin: \((-?\d+), (-?\d+)\)/.exec(header)!;
    const cap = JSON.parse(r.content.find((b) => b.type === "text" && b.text?.startsWith('{"capture"'))!.text!).capture;
    expect(cap).toMatchObject({
      width: 862, height: 752, dotByDot: true,
      origin: { x: Number(m[1]), y: Number(m[2]) }, scale: 1,
      // The window's own title, not the "Ruffle" searched for (/code-review).
      window: { hwnd: String(game.hwnd), title: game.title }, captureSource: "printwindow",
    });
    expect(typeof cap.captureId).toBe("string");
    // The image and the prose reach the model: no structuredContent stands in for them.
    expect(r.structuredContent).toBeUndefined();
  });
});

describe("public #1068 — the capture block on the background and full-screen roads", () => {
  const capBlock = (r: { content: Array<{ type: string; text?: string }> }) =>
    JSON.parse(r.content.find((b) => b.type === "text" && b.text?.startsWith('{"capture"'))!.text!).capture;

  it("background, dotByDot with a sub-crop: origin is the window's corner plus the crop, as the text says", async () => {
    wire(false);
    mockCaptureWindowBackground.mockResolvedValue({
      base64: Buffer.from("img").toString("base64"), mimeType: "image/webp", width: 300, height: 200, source: "printwindow",
    });
    const r = await screenshotBgHandler({
      windowTitle: "Ruffle", maxDimension: 768, dotByDot: true, grayscale: false, webpQuality: 60, fullContent: false,
      region: { x: 40, y: 30, width: 300, height: 200 },
    }) as { content: Array<{ type: string; text?: string }> };
    const header = r.content.find((b) => b.type === "text" && b.text?.includes("origin:"))!.text!;
    const m = /origin: \((-?\d+), (-?\d+)\)/.exec(header)!;
    expect(capBlock(r)).toMatchObject({
      dotByDot: true, origin: { x: Number(m[1]), y: Number(m[2]) }, scale: 1, window: { hwnd: String(game.hwnd), rect: game.region },
    });
    expect(capBlock(r).origin).toEqual({ x: game.region.x + 40, y: game.region.y + 30 });
    expect(capBlock(r).frameRect).toEqual(game.region);
  });

  it("background through WGC: frameRect is the visible frame, so origin minus frameRect is the crop (win2 on #1076)", async () => {
    wire(false);
    const visible = { x: game.region.x + 7, y: game.region.y, width: game.region.width - 14, height: game.region.height - 7 };
    mockVisibleFrame.mockReturnValue(visible);
    mockCaptureWindowBackground.mockResolvedValue({
      base64: Buffer.from("img").toString("base64"), mimeType: "image/webp", width: 300, height: 200, source: "wgc",
    });
    const r = await screenshotBgHandler({
      windowTitle: "Ruffle", maxDimension: 768, dotByDot: true, grayscale: false, webpQuality: 60, fullContent: true,
      region: { x: 20, y: 40, width: 300, height: 200 },
    }) as { content: Array<{ type: string; text?: string }> };
    const cap = capBlock(r);
    expect(cap.frameRect).toEqual(visible);
    expect(cap.window.rect).toEqual(game.region);
    expect({ x: cap.origin.x - cap.frameRect.x, y: cap.origin.y - cap.frameRect.y }).toEqual({ x: 20, y: 40 });
  });

  it("full screen, dotByDot without a region: the primary monitor's corner (0, 0); with a region, its corner", async () => {
    // No window named: an earlier cell's resolved window must not stand in for one.
    mockResolveWindowTarget.mockResolvedValue(null);
    const { captureScreen } = await import("../../src/engine/image.js");
    vi.mocked(captureScreen).mockResolvedValue({ base64: Buffer.from("img").toString("base64"), mimeType: "image/webp", width: 1920, height: 1080 } as never);
    const full = await screenshotHandler({ ...baseArgs, detail: "image", dotByDot: true } as never) as { content: Array<{ type: string; text?: string }> };
    expect(capBlock(full)).toMatchObject({ dotByDot: true, origin: { x: 0, y: 0 }, scale: 1 });
    const part = await screenshotHandler({ ...baseArgs, detail: "image", dotByDot: true, region: { x: -1920, y: 100, width: 800, height: 600 } } as never) as { content: Array<{ type: string; text?: string }> };
    expect(capBlock(part).origin).toEqual({ x: -1920, y: 100 });
  });
});
