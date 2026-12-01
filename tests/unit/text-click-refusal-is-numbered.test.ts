/**
 * mouse_click({text}) that clicks nothing hands back a numbered read (the user's direction after the OCR-click benchmark,
 * 2026-12-01: text first, numbers second). The labels carry their number, rect and OCR confidence, the read is saved as
 * a capture, and mouse_click({captureId, element}) clicks one in the next call — no screenshot round trip.
 *
 * The screenshot cache is the real one, in a temporary folder; the window, the OCR and the pointer are mocked.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../../src/engine/cursor.js", () => ({ moveCursorTo: vi.fn(async () => undefined) }));

vi.mock(import("../../src/engine/win32.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    enumWindowsInZOrder: vi.fn(),
    restoreAndFocusWindow: vi.fn(),
    getWindowIdentity: vi.fn(() => null),
    readScrollInfo: vi.fn(() => null),
    getForegroundHwnd: vi.fn(() => null),
    getWindowRectByHwnd: vi.fn(() => null),
    getWindowTitleW: vi.fn(() => ""),
    isWindowGone: vi.fn(() => false),
    getWindowRenderState: vi.fn(() => null),
  };
});

vi.mock("../../src/engine/perception/sensors-win32.js", () => ({
  buildWindowIdentity: vi.fn(() => null),
}));

vi.mock("../../src/engine/window-cache.js", () => ({
  updateWindowCache: vi.fn(),
  findContainingWindow: vi.fn(() => null),
  getCachedWindowByTitle: vi.fn(() => null),
  computeWindowDelta: vi.fn(() => null),
  getSnapshot: vi.fn(() => null),
  WINDOW_CACHE_TTL_EXPORTED_MS: 60_000,
}));

vi.mock("../../src/tools/_action-guard.js", () => ({
  runActionGuard: vi.fn(),
  isAutoGuardEnabled: vi.fn(() => false),
}));

vi.mock("../../src/engine/perception/registry.js", () => ({
  evaluatePreToolGuards: vi.fn(),
  buildEnvelopeFor: vi.fn(() => null),
}));

vi.mock("../../src/engine/perception/tab-drag-heuristic.js", () => ({
  detectTabDragRisk: vi.fn(() => ({ shouldBlock: false, risk: false })),
}));

vi.mock("../../src/engine/uia-bridge.js", () => ({
  getElementBounds: vi.fn(() => ({ found: null, why: "element_not_found", via: "powershell" })),
  getVirtualDesktopStatus: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, true]))),
}));

vi.mock("../../src/engine/nutjs.js", () => ({
  mouse: {
    click: vi.fn(),
    doubleClick: vi.fn(),
    setPosition: vi.fn(),
    pressButton: vi.fn(),
    releaseButton: vi.fn(),
    drag: vi.fn(),
    move: vi.fn(),
    config: { mouseSpeed: 1000 },
  },
  Button: { LEFT: "left", RIGHT: "right", MIDDLE: "middle" },
  Point: class { constructor(public x: number, public y: number) {} },
  straightTo: vi.fn((p) => p),
  DEFAULT_MOUSE_SPEED: 1000,
}));

vi.mock("../../src/engine/reachable-bounds.js", () => ({ assertCoordinateReachable: vi.fn() }));

vi.mock("../../src/tools/_focus.js", () => ({
  detectFocusLoss: vi.fn(() => Promise.resolve(undefined)),
}));

vi.mock("../../src/tools/_mouse-verify.js", () => ({
  snapshotForVerify: vi.fn(() => Promise.resolve(null)),
  classifyDelivery: vi.fn(() => "unverifiable"),
}));

vi.mock("../../src/tools/_capture-patch.js", () => ({ pixelsAtPoint: vi.fn() }));

vi.mock("../../src/tools/_resolve-window.js", () => ({
  // As the real one: a plain title answers null; a handle answers its window.
  resolveWindowTarget: vi.fn(async ({ hwnd }: { hwnd?: string }) => (hwnd !== undefined ? { title: TITLE, hwnd: BigInt(hwnd), warnings: [] } : null)),
}));

const { mockSom } = vi.hoisted(() => ({ mockSom: vi.fn() }));
// The second read needs the native preprocess (adaptive binarisation); present here as on a Windows build.
vi.mock(import("../../src/engine/native-engine.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, nativeEngine: { ...(actual.nativeEngine ?? {}), preprocessImage: vi.fn() } as never };
});
vi.mock(import("../../src/engine/ocr-bridge.js"), async (importOriginal) => {
  const actual = await importOriginal();
  // The real language rule: ocrLanguageWarning reads the real one, so the two must agree on any machine's locale.
  return { ...actual, runSomPipeline: mockSom };
});

import { mouseClickHandler } from "../../src/tools/mouse.js";
import { _resetCacheRootForTest } from "../../src/engine/screenshot-cache.js";
import * as cursor from "../../src/engine/cursor.js";
import * as win32 from "../../src/engine/win32.js";
import * as nutjs from "../../src/engine/nutjs.js";
import * as sensors from "../../src/engine/perception/sensors-win32.js";

const mockMove = vi.mocked(cursor.moveCursorTo);
const mockClick = vi.mocked(nutjs.mouse.click);

const HWND = 4242n;
const TITLE = "QVBench canvas";
const RECT = { x: 100, y: 200, width: 600, height: 400 };

/** A PNG header that says 600x400: what pngDimensions reads. */
function pngHeader(width: number, height: number): string {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b.toString("base64");
}

let nextId = 1;
const el = (text: string, x: number, y: number, confidence: number) =>
  ({ id: nextId++, text, clickAt: { x, y }, region: { x: x - 10, y: y - 6, width: 21, height: 12 }, confidence });

/** win2's ok_printer canvas (bench full run): two "OK" labels, one under each heading. */
const PRINTERS = () => [
  el("P「inte「", 192, 300, 0.49), el("Scanner", 412, 300, 0.7), el("OK", 192, 343, 0.63), el("OK", 412, 343, 0.63),
];

let dir: string;
const savedEnv = process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dt-text-refusal-"));
  process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR = dir;
  _resetCacheRootForTest();
});
afterAll(() => {
  if (savedEnv === undefined) delete process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR;
  else process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR = savedEnv;
  _resetCacheRootForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

const CLICK = {
  button: "left" as const, doubleClick: false, tripleClick: false, homing: true,
  speed: 0, trackFocus: false, settleMs: 0, verifyDelivery: false,
};

function reply(r: { content: { type: string; text: string }[] }) {
  return JSON.parse(r.content[0]!.text);
}

beforeEach(() => {
  vi.clearAllMocks();
  nextId = 1;
  vi.mocked(win32.enumWindowsInZOrder).mockReturnValue([
    { hwnd: HWND, title: TITLE, isActive: true, zOrder: 0, isMinimized: false, isMaximized: false, region: RECT, processName: "fx.exe" },
  ] as never);
  vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ ...RECT });
  vi.mocked(win32.getWindowTitleW).mockReturnValue(TITLE);
  vi.mocked(sensors.buildWindowIdentity).mockReturnValue({ hwnd: String(HWND), pid: 77, processName: "fx.exe", processStartTimeMs: 1000, titleResolved: "" });
  mockSom.mockResolvedValue({
    somImage: { base64: pngHeader(600, 400), mimeType: "image/png" }, elements: PRINTERS(), preprocessScale: 2,
    origin: { x: RECT.x, y: RECT.y }, windowRect: { ...RECT }, resolvedWindowTitle: TITLE, resolvedHwnd: String(HWND),
  });
});

describe("a text click that clicks nothing hands back a numbered read", () => {
  it("TextNotUnique: both OKs with their number, rect and confidence, and a captureId; element 1 clicks the left one", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotUnique");
    expect(r.context.captureId).toEqual(expect.any(String));
    expect(r.error).toContain(`mouse_click({captureId: "${r.context.captureId}", element: N})`);
    expect(r.context.matches).toEqual([
      { element: 3, text: "OK", clickAt: { x: 192, y: 343 }, region: { x: 182, y: 337, width: 21, height: 12 }, confidence: 0.63 },
      { element: 4, text: "OK", clickAt: { x: 412, y: 343 }, region: { x: 402, y: 337, width: 21, height: 12 }, confidence: 0.63 },
    ]);
    // Every label read too, so "under Printer" can be told without another read (win2 on #1100).
    expect(r.context.read.map((c: { element: number; text: string }) => [c.element, c.text])).toEqual([
      [1, "P「inte「"], [2, "Scanner"], [3, "OK"], [4, "OK"],
    ]);
    expect(r.context.read[0].region).toEqual({ x: 182, y: 294, width: 21, height: 12 });
    const picked = reply(await mouseClickHandler({ ...CLICK, captureId: r.context.captureId, element: 3 } as never));
    expect(picked.ok).toBe(true);
    expect(mockMove).toHaveBeenCalledWith(192, 343, 0);
  });

  it("TextNotFound: every label read is numbered, a garbled one too, and its number clicks it", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Printer" }));
    expect(r.code).toBe("TextNotFound");
    expect(r.context.read.map((c: { element: number; text: string }) => [c.element, c.text])).toEqual([
      [1, "P「inte「"], [2, "Scanner"], [3, "OK"], [4, "OK"],
    ]);
    expect(r.context.read[0].confidence).toBe(0.49);
    await mouseClickHandler({ ...CLICK, captureId: r.context.captureId, element: 1 } as never);
    expect(mockMove).toHaveBeenCalledWith(192, 300, 0);
  });

  it("numbers as the image draws them: a split element's labels get new numbers, and its drawn number clicks nothing (/code-review on #1100)", async () => {
    const span = (text: string, x: number, y: number) => ({ text, clickAt: { x, y }, region: { x: x - 15, y: y - 6, width: 30, height: 12 } });
    // The pipeline joined [OK] [Cancel] into element 2 (badge "2" between them); labelsOf splits it.
    mockSom.mockResolvedValue({
      somImage: { base64: pngHeader(600, 400), mimeType: "image/png" }, preprocessScale: 2,
      elements: [
        { id: 1, text: "Save changes?", clickAt: { x: 300, y: 250 }, region: { x: 250, y: 244, width: 100, height: 12 }, confidence: 0.8 },
        { id: 2, text: "OK Cancel", clickAt: { x: 300, y: 330 }, region: { x: 225, y: 324, width: 150, height: 12 }, confidence: 0.8 },
      ],
      spans: [span("Save changes?", 300, 250), span("OK", 240, 330), span("Cancel", 360, 330)],
      origin: { x: RECT.x, y: RECT.y }, windowRect: { ...RECT }, resolvedWindowTitle: TITLE, resolvedHwnd: String(HWND),
    });
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Close" }));
    expect(r.context.read.map((c: { element: number; text: string }) => [c.element, c.text])).toEqual([
      [1, "Save changes?"], [3, "OK"], [4, "Cancel"],
    ]);
    const drawn = reply(await mouseClickHandler({ ...CLICK, captureId: r.context.captureId, element: 2 } as never));
    expect(drawn.code).toBe("InvalidArgs");
    expect(JSON.stringify(drawn)).toContain("its elements are 1, 3, 4");
    expect(mockClick).not.toHaveBeenCalled();
    await mouseClickHandler({ ...CLICK, captureId: r.context.captureId, element: 4 } as never);
    expect(mockMove).toHaveBeenCalledWith(360, 330, 0);
  });

  it("past 50 labels, TextNotUnique's read keeps the ones nearest the matches (/code-review on #1100)", async () => {
    const filler = Array.from({ length: 60 }, (_, i) => el(`item ${i}`, 120 + (i % 6) * 80, 210 + Math.floor(i / 6) * 14, 0.8));
    const tail = [el("Printer", 192, 380, 0.7), el("Scanner", 412, 380, 0.7), el("OK", 192, 395, 0.63), el("OK", 412, 395, 0.63)];
    mockSom.mockResolvedValue({
      somImage: { base64: pngHeader(600, 400), mimeType: "image/png" }, elements: [...filler, ...tail], preprocessScale: 2,
      origin: { x: RECT.x, y: RECT.y }, windowRect: { ...RECT }, resolvedWindowTitle: TITLE, resolvedHwnd: String(HWND),
    });
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    const texts = r.context.read.map((c: { text: string }) => c.text);
    expect(texts).toHaveLength(50);
    expect(texts).toEqual(expect.arrayContaining(["Printer", "Scanner", "OK"]));
    expect(r.context.readCut).toContain("14 more not listed");
  });

  it("when nothing was read, offers no number and saves nothing", async () => {
    mockSom.mockResolvedValue({
      somImage: { base64: pngHeader(600, 400), mimeType: "image/png" }, elements: [], spans: [], preprocessScale: 2,
      origin: { x: RECT.x, y: RECT.y }, windowRect: { ...RECT }, resolvedWindowTitle: TITLE, resolvedHwnd: String(HWND),
    });
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Start" }));
    expect(r.code).toBe("TextNotFound");
    expect(r.context.captureId).toBeUndefined();
    expect(r.error).not.toContain("element: N");
  });

  it("without an image (no SoM renderer) it lists as before, with no numbers and no captureId", async () => {
    mockSom.mockResolvedValue({ somImage: null, elements: PRINTERS(), preprocessScale: 2, origin: { x: RECT.x, y: RECT.y }, resolvedWindowTitle: TITLE });
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(r.code).toBe("TextNotUnique");
    expect(r.context.captureId).toBeUndefined();
    expect(r.context.matches[0].element).toBeUndefined();
    expect(r.error).toContain("Pass nth to pick one.");
  });
});

describe("a text the first read misses is read once more with the aggressive preprocess (internal #451)", () => {
  // win2's WinForms dialog: the 9 px OK / Cancel are read only with the aggressive preprocess ("OK", "Oancel").
  const som = (elements: ReturnType<typeof el>[]) => ({
    somImage: { base64: pngHeader(600, 400), mimeType: "image/png" }, elements, preprocessScale: 2,
    origin: { x: RECT.x, y: RECT.y }, windowRect: { ...RECT }, resolvedWindowTitle: TITLE, resolvedHwnd: String(HWND),
  });
  const auto = () => som([el("QVOK dialog", 160, 210, 0.7), el("Save the changes?", 250, 260, 0.8)]);
  // The aggressive read also re-reads the title differently ("QVOK", centre inside the first read's title): not added.
  const aggressive = () => som([
    el("QVOK", 155, 210, 0.6), el("Save the changes?", 250, 260, 0.8), el("OK", 330, 330, 0.6), el("Oancel", 410, 330, 0.5),
  ]);
  const policyOf = (call: unknown[]) => call[4] ?? "auto";
  const texts = (r: { context: { read: { text: string }[] } }) => r.context.read.map((c) => c.text);

  beforeEach(() => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive" ? aggressive() : auto()));
  });

  it("OK only the second read found is not clicked: refused, first in near with a number that clicks it (plan B)", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(mockSom.mock.calls.map(policyOf)).toEqual(["auto", "aggressive"]);
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotFound");
    expect(r.context.rereadMatched).toBe(true);
    expect(r.error).toContain("A second, stronger read found a label reading it");
    expect(r.context.near[0]).toMatchObject({ text: "OK", clickAt: { x: 330, y: 330 } });
    await mouseClickHandler({ ...CLICK, captureId: r.context.captureId, element: r.context.near[0].element } as never);
    expect(mockMove).toHaveBeenCalledWith(330, 330, 0);
  });

  it("still not found (Cancel read as Oancel): the first read plus what only the second found, numbered after it", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Cancel" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotFound");
    expect(r.context.reread).toBe("aggressive");
    expect(texts(r)).toEqual(["QVOK dialog", "Save the changes?", "OK", "Oancel"]);
    const [a, b, ok, oancel] = r.context.read.map((c: { element: number }) => c.element);
    expect(ok).toBe(Math.max(a, b) + 1);
    expect(oancel).toBe(ok + 1);
    await mouseClickHandler({ ...CLICK, captureId: r.context.captureId, element: oancel } as never);
    expect(mockMove).toHaveBeenCalledWith(410, 330, 0);
  });

  it("a text the first read finds is not read again", async () => {
    await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "QVOK dialog" });
    expect(mockSom.mock.calls.map(policyOf)).toEqual(["auto"]);
  });

  it("keeps the first read's near candidates (/code-review on #1104)", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som([el("Cance1", 410, 330, 0.5), el("Save", 250, 300, 0.4), el("the", 280, 300, 0.4), el("changes?", 320, 300, 0.4)])
      : som([el("Cance1", 410, 330, 0.6)])));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Cancel" }));
    expect(r.context.near.map((c: { text: string }) => c.text)).toEqual(["Cance1"]);
    expect(texts(r)).toEqual(["Save", "the", "changes?", "Cance1"]); // reading order: the row above first
  });

  it("a second read that fails leaves the first read's refusal (/code-review on #1104)", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => {
      if (policyOf(args) === "aggressive") throw new Error("window closed");
      return auto();
    });
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(r.code).toBe("TextNotFound");
    expect(r.context.reread).toBeUndefined();
    expect(r.context.rereadFailed).toBe("window closed");
    expect(texts(r)).toEqual(["QVOK dialog", "Save the changes?"]);
  });

  it("a second read that adds nothing is not reported", async () => {
    mockSom.mockImplementation(async () => auto());
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(r.context.reread).toBeUndefined();
  });

  it("nth past the first read's matches is not read again (/code-review on #1104)", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som([el("OK", 200, 330, 0.5), el("OK", 410, 330, 0.7)])
      : som([el("OK", 410, 330, 0.7)])));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK", nth: 2 }));
    expect(r.code).toBe("InvalidArgs");
    expect(mockClick).not.toHaveBeenCalled();
    expect(mockSom.mock.calls.map(policyOf)).toEqual(["auto"]);
  });

  it("never reads a word out of a first-read label: 'Start' inside 'Press Start to begin' is not clicked (/code-review on #1104)", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som([el("Start", 330, 330, 0.7)])
      : som([{ ...el("Press Start to begin", 360, 330, 0.8), region: { x: 270, y: 322, width: 180, height: 16 } }])));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Start" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotFound");
    expect(texts(r)).toEqual(["Press Start to begin"]);
  });

  it("nor a word the first read missed between two of its labels on a row ('Press' · 'to begin') (/code-review on #1104)", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som([{ ...el("Start", 335, 330, 0.7), region: { x: 318, y: 322, width: 34, height: 16 } }])
      : som([
        { ...el("Press", 290, 330, 0.8), region: { x: 270, y: 322, width: 40, height: 16 } },
        { ...el("to begin", 390, 330, 0.8), region: { x: 360, y: 322, width: 60, height: 16 } },
      ])));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Start" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotFound");
  });

  it("ok_printer: one OK read '0K', the other only by the second read — both in near, nothing clicked", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som([el("OK", 192, 343, 0.6), el("OK", 412, 343, 0.6)])
      : som([el("Printer", 192, 300, 0.7), el("Scanner", 412, 300, 0.7), el("0K", 192, 343, 0.5)])));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotFound");
    expect(r.context.near.map((c: { text: string }) => c.text)).toEqual(["OK", "0K"]);
  });

  it("every added match a refusal names has a number that clicks, past the cap of 10 (/code-review on #1104)", async () => {
    const oks = Array.from({ length: 12 }, (_, i) => el("OK", 60 + (i % 6) * 90, 320 + Math.floor(i / 6) * 40, 0.5));
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive" ? som(oks) : auto()));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(r.code).toBe("TextNotFound");
    expect(r.context.near).toHaveLength(12);
    const last = r.context.near[11];
    const picked = reply(await mouseClickHandler({ ...CLICK, captureId: r.context.captureId, element: last.element } as never));
    expect(picked.ok).toBe(true);
    expect(mockMove).toHaveBeenLastCalledWith(last.clickAt.x, last.clickAt.y, 0);
  });

  it("a second-read label inside a first-read label (a row joined into one) is not added", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som([el("OK", 330, 330, 0.6), el("Cancel", 410, 330, 0.6)])
      : som([{ ...el("0K 0ancel", 370, 330, 0.4), region: { x: 310, y: 322, width: 120, height: 16 } }])));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Cancel" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotFound");
  });

  it("several matches only the second read has are all in near, in reading order", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som([el("OK", 470, 330, 0.6), el("OK", 330, 330, 0.6)])
      : auto()));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotFound");
    expect(r.context.near.map((c: { clickAt: { x: number } }) => c.clickAt.x)).toEqual([330, 470]);
  });


  it("does not use the second read when the window moved between the reads (/code-review on #1104)", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? { ...aggressive(), origin: { x: RECT.x + 20, y: RECT.y + 20 } }
      : auto()));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotFound");
    expect(r.context.reread).toBeUndefined();
    expect(r.context.rereadFailed).toContain("moved or changed size");
    expect(texts(r)).toEqual(["QVOK dialog", "Save the changes?"]);
  });

  it("does not use the second read when the window changed size between the reads (/code-review on #1104)", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? { ...aggressive(), windowRect: { ...RECT, height: RECT.height + 40 } }
      : auto()));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.context.reread).toBeUndefined();
  });

  it("does not read again a window the first read could not place", async () => {
    mockSom.mockImplementation(async () => ({ ...auto(), origin: undefined }));
    await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" });
    expect(mockSom.mock.calls.map(policyOf)).toEqual(["auto"]);
  });

  it("a one-character caption only the second read has is listed in near, not clicked", async () => {
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som([el("X", 560, 215, 0.48)])
      : auto()));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "X" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.context.near[0].text).toBe("X");
  });

  it("caps the list at 50 when the second read adds more than 50 matches (codex on #1104)", async () => {
    const oks = Array.from({ length: 60 }, (_, i) => el("OK", 20 + (i % 10) * 55, 300 + Math.floor(i / 10) * 16, 0.5));
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som(oks)
      : som(Array.from({ length: 100 }, (_, i) => el(`item ${i}`, 20 + (i % 10) * 55, 20 + Math.floor(i / 10) * 25, 0.8)))));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "OK" }));
    expect(r.context.read.length).toBeLessThanOrEqual(50);
  });

  it("caps the list at 50 even when the second read adds more (/code-review on #1104)", async () => {
    const noise = Array.from({ length: 70 }, (_, i) => el(`x${i}`, 20 + (i % 10) * 55, 20 + Math.floor(i / 10) * 25, 0.3));
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som(noise)
      : som(Array.from({ length: 55 }, (_, i) => el(`item ${i}`, 30 + (i % 5) * 110, 230 + Math.floor(i / 5) * 14, 0.8)))));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Cancel" }));
    expect(r.context.read).toHaveLength(50);
    // At most a fifth of the list for the second read's extras: the first read's labels stay.
    expect(texts(r).filter((t: string) => t.startsWith("x")).length).toBeLessThanOrEqual(10);
  });

  it("past 50 labels, a refusal still lists the labels the second read added", async () => {
    const many = Array.from({ length: 60 }, (_, i) => el(`item ${i}`, 120 + (i % 6) * 80, 150 + Math.floor(i / 6) * 14, 0.8));
    mockSom.mockImplementation(async (...args: unknown[]) => (policyOf(args) === "aggressive"
      ? som([el("Oancel", 410, 380, 0.5)])
      : som(many)));
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Cancel" }));
    expect(r.context.read).toHaveLength(50);
    expect(texts(r)).toContain("Oancel");
    expect(r.context.readCut).toContain("11 more not listed");
  });

});

describe("the text-click reply says when DESKTOP_TOUCH_OCR_LANG is not in use (internal #460)", () => {
  const saved = process.env.DESKTOP_TOUCH_OCR_LANG;
  afterEach(() => {
    if (saved === undefined) delete process.env.DESKTOP_TOUCH_OCR_LANG;
    else process.env.DESKTOP_TOUCH_OCR_LANG = saved;
  });

  it("a refusal carries the notice in context.ocrLanguage", async () => {
    process.env.DESKTOP_TOUCH_OCR_LANG = "en_US";
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Nothing" }));
    expect(r.code).toBe("TextNotFound");
    expect(r.context.ocrLanguage).toMatch(/^ocr_language_config_ignored/);
  });

  it("a click carries it in hints.warnings", async () => {
    process.env.DESKTOP_TOUCH_OCR_LANG = "en_US";
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: TITLE, text: "Scanner" }));
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).toContain("ocr_language_config_ignored");
  });
});
