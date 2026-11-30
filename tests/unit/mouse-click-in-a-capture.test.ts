/**
 * Public #1070 / #1068 item 2 — mouse_click / mouse_drag take a screenshot's captureId and pixels of that image.
 *
 * The image is placed on screen from the origin and scale saved with the capture, in the window it was taken of. A
 * window that has moved or resized since is followed (homing) and the reply says by how much; one that is gone, or
 * whose handle now names another window, is refused before anything is clicked.
 *
 * The screenshot cache is the real one, in a temporary folder; the window and the pointer are mocked.
 */

import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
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
  resolveWindowTarget: vi.fn(async ({ windowTitle }: { windowTitle?: string }) => ({ title: windowTitle, warnings: [] })),
}));

import { mouseClickHandler, mouseDragHandler } from "../../src/tools/mouse.js";
import { buildImageResponse, captureGeometry } from "../../src/tools/screenshot-response.js";
import { windowIdentityFor } from "../../src/tools/_capture-space.js";
import {
  persistCapture, readCaptureEntry, REF_URI_PREFIX, _resetCacheRootForTest, type CaptureGeometry,
} from "../../src/engine/screenshot-cache.js";
import * as cursor from "../../src/engine/cursor.js";
import * as win32 from "../../src/engine/win32.js";
import * as nutjs from "../../src/engine/nutjs.js";
import * as cache from "../../src/engine/window-cache.js";
import * as sensors from "../../src/engine/perception/sensors-win32.js";
import * as uia from "../../src/engine/uia-bridge.js";
import * as patch from "../../src/tools/_capture-patch.js";

const mockMove = vi.mocked(cursor.moveCursorTo);
const mockClick = vi.mocked(nutjs.mouse.click);
const mockEnum = vi.mocked(win32.enumWindowsInZOrder);
const mockRestore = vi.mocked(win32.restoreAndFocusWindow);
const mockRect = vi.mocked(win32.getWindowRectByHwnd);
const mockTitle = vi.mocked(win32.getWindowTitleW);
const mockGone = vi.mocked(win32.isWindowGone);
const mockIdent = vi.mocked(sensors.buildWindowIdentity);
const mockRender = vi.mocked(win32.getWindowRenderState);
const mockFg = vi.mocked(win32.getForegroundHwnd);
const mockSnapshot = vi.mocked(cache.getSnapshot);
const mockCachedByTitle = vi.mocked(cache.getCachedWindowByTitle);

const HWND = 4242n;
const TITLE = "Ruffle - movie.swf";
const AT_CAPTURE = { x: 100, y: 200, width: 800, height: 600 };

let dir: string;
const savedEnv = process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dt-capture-space-"));
  process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR = dir;
  _resetCacheRootForTest();
});
afterAll(() => {
  if (savedEnv === undefined) delete process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR;
  else process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR = savedEnv;
  _resetCacheRootForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

function windowRow(hwnd: bigint, title: string, isActive: boolean) {
  return { hwnd, title, isActive, zOrder: 0, isMinimized: false, isMaximized: false, region: AT_CAPTURE, processName: "ruffle.exe" };
}

/** A 400x300 image of the window at AT_CAPTURE, half scale, its corner at (110, 230) on screen. */
function capture(geometry?: Partial<CaptureGeometry>): string {
  return persistCapture(Buffer.from("png"), {
    mimeType: "image/png", width: 400, height: 300,
    geometry: {
      origin: { x: 110, y: 230 },
      scale: 0.5,
      window: { hwnd: String(HWND), title: TITLE, rect: AT_CAPTURE, pid: 77, processStartTimeMs: 1000 },
      ...geometry,
    },
  }).captureId;
}

function reply(r: { content: { type: string; text: string }[] }) {
  return JSON.parse(r.content[0]!.text);
}

const CLICK = {
  button: "left" as const, doubleClick: false, tripleClick: false, homing: true,
  speed: 0, trackFocus: false, settleMs: 0, verifyDelivery: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockEnum.mockReturnValue([windowRow(HWND, TITLE, true)]);
  mockRect.mockReturnValue({ ...AT_CAPTURE });
  mockTitle.mockReturnValue(TITLE);
  mockGone.mockReturnValue(false);
  mockIdent.mockReturnValue({ hwnd: String(HWND), pid: 77, processName: "ruffle.exe", processStartTimeMs: 1000, titleResolved: "" });
  mockSnapshot.mockReturnValue(null);
  mockCachedByTitle.mockReturnValue(null);
  mockRender.mockReturnValue(null);
  mockFg.mockReturnValue(null);
});

describe("mouse_click with a SoM capture's element (public #1070)", () => {
  const som = () => capture({ origin: { x: 100, y: 200 }, scale: 1, marks: [{ id: 1, x: 35, y: 20 }, { id: 2, x: 35, y: 60 }] });

  it("clicks the element's centre by its number", async () => {
    const id = som();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, element: 2 } as never));
    expect(mockMove).toHaveBeenCalledWith(135, 260, 0);
    expect(r.capture.element).toBe(2);
    expect(r.capture.image).toEqual({ x: 35, y: 60 });
  });

  it("says the point was not compared with the window (the image carries the marks)", async () => {
    vi.mocked(patch.pixelsAtPoint).mockResolvedValue({ unread: "annotated" });
    const r = reply(await mouseClickHandler({ ...CLICK, verifyDelivery: true, captureId: som(), element: 1 } as never));
    expect(r.capture.atPoint).toEqual({ unread: "annotated" });
    expect(r.hints.warnings.some((w: string) => w.startsWith("The point was not compared with the window now"))).toBe(true);
  });

  it("refuses an element the capture does not have, a capture without elements, and element without captureId or with x/y", async () => {
    const id = som();
    expect(reply(await mouseClickHandler({ ...CLICK, captureId: id, element: 9 } as never)).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, captureId: capture(), element: 1 } as never)).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, element: 1 } as never)).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, captureId: id, element: 1, x: 1, y: 2 } as never)).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Start", element: 1 } as never)).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, captureId: id, element: 1, fixId: "fix-x" } as never)).code).toBe("InvalidArgs");
    expect(mockClick).not.toHaveBeenCalled();
  });
});

describe("mouse_click with a captureId", () => {
  it("places the image pixel from the capture's origin and scale", async () => {
    const id = capture();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    // (110 + 40 / 0.5, 230 + 60 / 0.5)
    expect(mockMove).toHaveBeenCalledWith(190, 350, 0);
    expect(mockClick).toHaveBeenCalledTimes(1);
    expect(r.at).toEqual({ x: 190, y: 350 });
    expect(r.capture).toEqual({ captureId: id, image: { x: 40, y: 60 } });
  });

  it("takes the screenshot://by-ref/ uri as well as the bare id", async () => {
    const id = capture();
    await mouseClickHandler({ ...CLICK, captureId: REF_URI_PREFIX + id, x: 40, y: 60 });
    expect(mockMove).toHaveBeenCalledWith(190, 350, 0);
  });

  it("follows a window that moved, and says by how much", async () => {
    const id = capture();
    mockRect.mockReturnValue({ ...AT_CAPTURE, x: 130, y: 190 });
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(mockMove).toHaveBeenCalledWith(220, 340, 0);
    expect(r.capture).toEqual({ captureId: id, image: { x: 40, y: 60 }, windowMoved: { dx: 30, dy: -10 }, corrected: true });
  });

  it("with homing off, reports the move and does not apply it", async () => {
    const id = capture();
    mockRect.mockReturnValue({ ...AT_CAPTURE, x: 130, y: 190 });
    const r = reply(await mouseClickHandler({ ...CLICK, homing: false, captureId: id, x: 40, y: 60 }));
    expect(mockMove).toHaveBeenCalledWith(190, 350, 0);
    expect(r.capture).toMatchObject({ windowMoved: { dx: 30, dy: -10 }, corrected: false });
  });

  it("carries the point with the corner of a resized window, and says it resized", async () => {
    const id = capture();
    mockRect.mockReturnValue({ x: 90, y: 200, width: 1000, height: 700 });
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(mockMove).toHaveBeenCalledWith(180, 350, 0);
    expect(r.capture).toEqual({
      captureId: id, image: { x: 40, y: 60 },
      windowMoved: { dx: -10, dy: 0 },
      windowResized: { from: { width: 800, height: 600 }, to: { width: 1000, height: 700 } },
      corrected: true,
    });
    // win2 on #1089: Ruffle's stage scaled with the window and the click pressed nothing; ok:true alone read as a hit.
    expect(r.hints.warnings.some((w: string) => w.startsWith("The window was resized since the capture"))).toBe(true);
  });

  it("does not add the title snapshot's offset on top of the capture's own", async () => {
    // A title snapshot from an older screenshot says the window was at (0, 0): the title-based homing would add
    // (+100, +200). The capture's rectangle is the one that matches its pixels.
    const id = capture();
    mockSnapshot.mockReturnValue({ x: 0, y: 0, width: 800, height: 600 });
    mockCachedByTitle.mockReturnValue({ hwnd: HWND, title: TITLE, region: AT_CAPTURE, zOrder: 0, timestamp: Date.now() } as never);
    await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 });
    expect(mockMove).toHaveBeenCalledWith(190, 350, 0);
  });

  it("brings the capture's own window forward by handle, not a same-titled one", async () => {
    const id = capture();
    const twin = windowRow(9n, TITLE, false);
    const target = windowRow(HWND, TITLE, false);
    mockEnum
      .mockReturnValueOnce([twin, target])
      .mockReturnValue([twin, { ...target, isActive: true }]);
    await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 });
    expect(mockRestore).toHaveBeenCalledWith(HWND, expect.anything());
    expect(mockRestore).not.toHaveBeenCalledWith(9n, expect.anything());
    expect(mockClick).toHaveBeenCalledTimes(1);
  });

  it("reads the window's place after bringing it forward (a minimized one is restored first)", async () => {
    const id = capture();
    let restored = false;
    mockEnum.mockImplementation(() => [windowRow(HWND, TITLE, restored)]);
    mockRestore.mockImplementation(() => { restored = true; return null as never; });
    mockRect.mockImplementation(() => (restored ? { ...AT_CAPTURE } : { x: -32000, y: -32000, width: 160, height: 28 }));
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(mockMove).toHaveBeenCalledWith(190, 350, 0);
    expect(r.capture.windowMoved).toBeUndefined();
  });

  it("refuses when the capture's window is gone", async () => {
    const id = capture();
    mockGone.mockReturnValue(true);
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(r.ok).toBe(false);
    expect(r.code).toBe("CaptureWindowGone");
    expect(mockClick).not.toHaveBeenCalled();
    expect(mockRestore).not.toHaveBeenCalled();
  });

  it("refuses when the handle now names a window of another process", async () => {
    const id = capture();
    mockIdent.mockReturnValue({ hwnd: String(HWND), pid: 77, processName: "ruffle.exe", processStartTimeMs: 2000, titleResolved: "" });
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(r.code).toBe("CaptureWindowGone");
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("refuses an id the cache does not hold", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: "zz-0123456789abcdef", x: 1, y: 1 }));
    expect(r.code).toBe("CaptureNotFound");
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("refuses a capture that gave no screen origin", async () => {
    const id = capture({ origin: null, scale: null });
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 1, y: 1 }));
    expect(r.code).toBe("CaptureHasNoOrigin");
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("refuses a capture saved without geometry (a capture from an older build)", async () => {
    const id = persistCapture(Buffer.from("png"), { mimeType: "image/png", width: 10, height: 10 }).captureId;
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 1, y: 1 }));
    expect(r.code).toBe("CaptureHasNoOrigin");
  });

  it.each([[400, 10], [10, 300], [-1, 10]])("refuses (%i, %i), outside the 400x300 image", async (x, y) => {
    const id = capture();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x, y }));
    expect(r.code).toBe("InvalidArgs");
    expect(r.error).toContain("400x300");
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("refuses captureId with origin", async () => {
    const id = capture();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, origin: { x: 0, y: 0 }, x: 1, y: 1 }));
    expect(r.code).toBe("InvalidArgs");
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("refuses an hwnd that is not the capture's window", async () => {
    const id = capture();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, hwnd: "9", x: 1, y: 1 }));
    expect(r.code).toBe("InvalidArgs");
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("clicks in the capture's window when windowTitle names another, and says it did not use it", async () => {
    const id = capture();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, windowTitle: "Notepad", x: 40, y: 60 }));
    expect(mockMove).toHaveBeenCalledWith(190, 350, 0);
    expect(r.hints.warnings.join(" ")).toContain('windowTitle "Notepad" was not used');
  });

  it("a display capture (no window) is placed from its origin alone", async () => {
    const id = capture({ origin: { x: -1920, y: 0 }, scale: 1, window: undefined });
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 15, y: 25 }));
    expect(mockMove).toHaveBeenCalledWith(-1905, 25, 0);
    expect(r.capture).toEqual({ captureId: id, image: { x: 15, y: 25 } });
  });
});

describe("gate 2 on the first round", () => {
  it("brings forward a capture's window that has no title (the enumeration does not list it)", async () => {
    // The real enumWindowsInZOrder skips untitled windows (codex on #1077): only another window is listed.
    const id = capture({ window: { hwnd: String(HWND), title: "", rect: AT_CAPTURE, pid: 77, processStartTimeMs: 1000 } });
    mockTitle.mockReturnValue("");
    mockEnum.mockReturnValue([windowRow(9n, "Notepad", true)]);
    let front: bigint = 9n;
    mockFg.mockImplementation(() => front);
    mockRestore.mockImplementation((h: bigint) => { front = h; return null as never; });
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(mockRestore).toHaveBeenCalledWith(HWND, expect.anything());
    expect(mockClick).toHaveBeenCalledTimes(1);
    expect(r.homing).toContain(`brought window ${HWND} to front`);
  });

  it("an untitled capture window that will not come forward is ForegroundRestricted, and nothing is clicked", async () => {
    const id = capture({ window: { hwnd: String(HWND), title: "", rect: AT_CAPTURE, pid: 77, processStartTimeMs: 1000 } });
    mockTitle.mockReturnValue("");
    mockEnum.mockReturnValue([windowRow(9n, "Notepad", true)]);
    mockFg.mockReturnValue(9n);
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(r.code).toBe("ForegroundRestricted");
    expect(mockRestore).toHaveBeenCalledTimes(2);
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("an untitled capture window on another virtual desktop is refused, not brought forward", async () => {
    const id = capture({ window: { hwnd: String(HWND), title: "", rect: AT_CAPTURE, pid: 77, processStartTimeMs: 1000 } });
    mockTitle.mockReturnValue("");
    mockEnum.mockReturnValue([windowRow(9n, "Notepad", true)]);
    mockFg.mockReturnValue(9n);
    vi.mocked(uia.getVirtualDesktopStatus).mockResolvedValueOnce({ [String(HWND)]: false } as never);
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(r.code).toBe("WindowOnOtherDesktop");
    expect(mockRestore).not.toHaveBeenCalled();
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("an untitled capture window already in front is not refocused", async () => {
    const id = capture({ window: { hwnd: String(HWND), title: "", rect: AT_CAPTURE, pid: 77, processStartTimeMs: 1000 } });
    mockTitle.mockReturnValue("");
    mockEnum.mockReturnValue([windowRow(9n, "Notepad", false)]);
    mockFg.mockReturnValue(HWND);
    await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 });
    expect(mockRestore).not.toHaveBeenCalled();
    expect(mockClick).toHaveBeenCalledTimes(1);
  });

  it("refuses a window still minimized with homing off, instead of clicking its old place", async () => {
    const id = capture();
    mockRender.mockReturnValue({ minimized: true } as never);
    mockRect.mockReturnValue({ x: -32000, y: -32000, width: 160, height: 28 });
    const r = reply(await mouseClickHandler({ ...CLICK, homing: false, captureId: id, x: 40, y: 60 }));
    expect(r.code).toBe("CaptureWindowMinimized");
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("does not refuse a minimized window that homing restores", async () => {
    const id = capture();
    let restored = false;
    mockEnum.mockImplementation(() => [windowRow(HWND, TITLE, restored)]);
    mockRestore.mockImplementation(() => { restored = true; return null as never; });
    mockRender.mockImplementation(() => ({ minimized: !restored }) as never);
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(r.ok).toBe(true);
    expect(mockClick).toHaveBeenCalledTimes(1);
  });

  it("win2 5b: restores a minimized window that is still the foreground window", async () => {
    // Minimizing can leave the window foreground; "already active" used to skip the restore, and the click was
    // refused as CaptureWindowMinimized (1 in 6 on Windows).
    const id = capture();
    let restored = false;
    mockEnum.mockImplementation(() => [{ ...windowRow(HWND, TITLE, true), isMinimized: !restored }]);
    mockRestore.mockImplementation(() => { restored = true; return null as never; });
    mockRender.mockImplementation(() => ({ minimized: !restored }) as never);
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(mockRestore).toHaveBeenCalledWith(HWND, expect.anything());
    expect(r.ok).toBe(true);
    expect(mockMove).toHaveBeenCalledWith(190, 350, 0);
  });

  it("waits for a restore that lands a moment after it was asked for", async () => {
    const id = capture();
    let reads = 0;
    mockRender.mockImplementation(() => ({ minimized: reads++ < 3 }) as never);
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(r.ok).toBe(true);
    expect(mockClick).toHaveBeenCalledTimes(1);
  });

  it("an untitled window minimized in front is restored too", async () => {
    const id = capture({ window: { hwnd: String(HWND), title: "", rect: AT_CAPTURE, pid: 77, processStartTimeMs: 1000 } });
    mockTitle.mockReturnValue("");
    mockEnum.mockReturnValue([windowRow(9n, "Notepad", false)]);
    mockFg.mockReturnValue(HWND);
    let restored = false;
    mockRestore.mockImplementation(() => { restored = true; return null as never; });
    mockRender.mockImplementation(() => ({ minimized: !restored }) as never);
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(mockRestore).toHaveBeenCalledWith(HWND, expect.anything());
    expect(r.ok).toBe(true);
  });

  it("accepts the capture's own window in another spelling of its handle", async () => {
    const id = capture();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, hwnd: "0x" + HWND.toString(16), x: 40, y: 60 }));
    expect(r.ok).toBe(true);
    expect(mockMove).toHaveBeenCalledWith(190, 350, 0);
  });

  it("refuses scale with captureId", async () => {
    const id = capture();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, scale: 0.5, x: 1, y: 1 }));
    expect(r.code).toBe("InvalidArgs");
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("says elementName was not used", async () => {
    const id = capture();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, elementName: "OK", x: 40, y: 60 }));
    expect(r.hints.warnings.join(" ")).toContain("elementName / elementId were not used");
  });

  it("a window whose rect could not be read at capture time is still checked, focused and not corrected", async () => {
    const geometry = captureGeometry({ origin: { x: 110, y: 230 }, scale: 0.5, window: { hwnd: String(HWND), title: TITLE, rect: null } }, windowIdentityFor);
    expect(geometry?.window).toEqual({ hwnd: String(HWND), title: TITLE, rect: null, pid: 77, processStartTimeMs: 1000 });
    const id = capture(geometry);
    mockRect.mockReturnValue({ ...AT_CAPTURE, x: 500 });
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(mockMove).toHaveBeenCalledWith(190, 350, 0);
    expect(r.capture.windowRectUnread).toBe(true);
    mockGone.mockReturnValue(true);
    expect(reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 })).code).toBe("CaptureWindowGone");
  });
});

describe("codex on #1077: a display capture gets no cached offset", () => {
  it("with windowTitle, the title snapshot's offset is not added to a display capture's pixels", async () => {
    const id = capture({ origin: { x: 0, y: 0 }, scale: 1, window: undefined });
    mockSnapshot.mockReturnValue({ x: 0, y: 0, width: 800, height: 600 });
    mockCachedByTitle.mockReturnValue({ hwnd: HWND, title: TITLE, region: AT_CAPTURE, zOrder: 0, timestamp: Date.now() } as never);
    await mouseClickHandler({ ...CLICK, captureId: id, windowTitle: TITLE, x: 300, y: 200 });
    expect(mockMove).toHaveBeenCalledWith(300, 200, 0);
  });

  it("without windowTitle, the containing window's cached delta is not added either", async () => {
    const id = capture({ origin: { x: 0, y: 0 }, scale: 1, window: undefined });
    vi.mocked(cache.findContainingWindow).mockReturnValue({ hwnd: HWND, title: TITLE, region: AT_CAPTURE, zOrder: 0, timestamp: Date.now() } as never);
    vi.mocked(cache.computeWindowDelta).mockReturnValue({ dx: 40, dy: 40, sizeChanged: false });
    await mouseClickHandler({ ...CLICK, captureId: id, x: 300, y: 200 });
    expect(mockMove).toHaveBeenCalledWith(300, 200, 0);
  });

  it("a drag on a display capture is not offset", async () => {
    const id = capture({ origin: { x: 0, y: 0 }, scale: 1, window: undefined });
    vi.mocked(cache.findContainingWindow).mockReturnValue({ hwnd: HWND, title: TITLE, region: AT_CAPTURE, zOrder: 0, timestamp: Date.now() } as never);
    vi.mocked(cache.computeWindowDelta).mockReturnValue({ dx: 40, dy: 40, sizeChanged: false });
    const r = reply(await mouseDragHandler({ homing: true, speed: 0, verifyDelivery: false, captureId: id, startX: 10, startY: 20, endX: 100, endY: 50 }));
    expect(r.from).toEqual({ x: 10, y: 20 });
    expect(r.to).toEqual({ x: 100, y: 50 });
  });
});

describe("mouse_drag with a captureId", () => {
  const DRAG = { homing: true, speed: 0, verifyDelivery: false };

  it("places both ends in the image and carries both with the window", async () => {
    const id = capture();
    mockRect.mockReturnValue({ ...AT_CAPTURE, x: 105, y: 200 });
    const r = reply(await mouseDragHandler({ ...DRAG, captureId: id, startX: 10, startY: 20, endX: 100, endY: 50 }));
    expect(r.ok).toBe(true);
    expect(r.from).toEqual({ x: 135, y: 270 });
    expect(r.to).toEqual({ x: 315, y: 330 });
    expect(r.capture).toEqual({ captureId: id, from: { x: 10, y: 20 }, to: { x: 100, y: 50 }, windowMoved: { dx: 5, dy: 0 }, corrected: true });
  });

  it("refuses an end outside the image", async () => {
    const id = capture();
    const r = reply(await mouseDragHandler({ ...DRAG, captureId: id, startX: 10, startY: 20, endX: 500, endY: 50 }));
    expect(r.code).toBe("InvalidArgs");
    expect(vi.mocked(nutjs.mouse.pressButton)).not.toHaveBeenCalled();
  });
});

describe("a screenshot saves its geometry with the capture", () => {
  it("buildImageResponse stores the reply's origin, scale and window, with the window's identity", () => {
    const res = buildImageResponse({
      base64: Buffer.from("png").toString("base64"), mimeType: "image/png", width: 400, height: 300,
      wantInline: false, textBlocks: ["Screenshot"], identify: windowIdentityFor,
      structured: {
        dotByDot: true, origin: { x: 110, y: 230 }, scale: 0.5,
        window: { hwnd: String(HWND), title: TITLE, rect: AT_CAPTURE }, frameRect: AT_CAPTURE, captureSource: "wgc",
      },
    });
    const block = res.content.find((b) => b.type === "text" && (b as { text: string }).text.startsWith('{"capture"')) as { text: string };
    const { captureId } = JSON.parse(block.text).capture;
    expect(readCaptureEntry(captureId).geometry).toEqual({
      origin: { x: 110, y: 230 }, scale: 0.5,
      window: { hwnd: String(HWND), title: TITLE, rect: AT_CAPTURE, pid: 77, processStartTimeMs: 1000 },
    });
  });

  it("a capture saves what it scaled and whether it was grey, not in the reply", () => {
    const res = buildImageResponse({
      base64: Buffer.from("png").toString("base64"), mimeType: "image/png", width: 150, height: 100,
      wantInline: false, textBlocks: ["Screenshot"], identify: windowIdentityFor, cropSize: { width: 300, height: 199 }, grayscale: true,
      structured: { dotByDot: true, origin: { x: 211, y: 281 }, scale: 0.5, window: { hwnd: String(HWND), title: TITLE, rect: AT_CAPTURE } },
    });
    const block = res.content.find((b) => b.type === "text" && (b as { text: string }).text.startsWith('{"capture"')) as { text: string };
    const { capture } = JSON.parse(block.text);
    expect(capture).not.toHaveProperty("cropSize");
    expect(capture).not.toHaveProperty("grayscale");
    expect(readCaptureEntry(capture.captureId).geometry).toMatchObject({ cropSize: { width: 300, height: 199 }, grayscale: true });
  });

  it("a capture whose reply gives no origin is saved with origin null", () => {
    const res = buildImageResponse({
      base64: Buffer.from("png").toString("base64"), mimeType: "image/png", width: 400, height: 300,
      wantInline: false, textBlocks: ["Screenshot"], structured: { dotByDot: false, origin: null, scale: null },
    });
    const block = res.content.find((b) => b.type === "text" && (b as { text: string }).text.startsWith('{"capture"')) as { text: string };
    expect(readCaptureEntry(JSON.parse(block.text).capture.captureId).geometry).toEqual({ origin: null, scale: null });
  });
});

describe("#1070: the reply says whether the pixels at the point changed since the capture", () => {
  const mockPatch = vi.mocked(patch.pixelsAtPoint);
  const VERIFY = { ...CLICK, verifyDelivery: true };

  it("changed: clicks anyway, reports it, and warns", async () => {
    const id = capture();
    mockPatch.mockResolvedValueOnce({ changed: true, similarity: 0.54 });
    const r = reply(await mouseClickHandler({ ...VERIFY, captureId: id, x: 40, y: 60 }));
    expect(mockClick).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith(expect.objectContaining({ captureId: id }), { x: 40, y: 60 }, { dx: 0, dy: 0 }, HWND);
    // Read before the cursor moves onto the point.
    expect(mockPatch.mock.invocationCallOrder[0]!).toBeLessThan(mockMove.mock.invocationCallOrder[0]!);
    expect(r.capture.atPoint).toEqual({ changed: true, similarity: 0.54 });
    expect(r.hints.warnings.join(" ")).toContain("differ from the capture's (capture.atPoint)");
  });

  it("unchanged: reported, no warning", async () => {
    const id = capture();
    mockPatch.mockResolvedValueOnce({ changed: false, similarity: 0.99 });
    const r = reply(await mouseClickHandler({ ...VERIFY, captureId: id, x: 40, y: 60 }));
    expect(r.capture.atPoint).toEqual({ changed: false, similarity: 0.99 });
    expect(r.hints?.warnings ?? []).toEqual([]);
  });

  it("unread: reported as unread, no warning", async () => {
    const id = capture();
    mockPatch.mockResolvedValueOnce({ unread: "window_capture_failed" });
    const r = reply(await mouseClickHandler({ ...VERIFY, captureId: id, x: 40, y: 60 }));
    expect(r.capture.atPoint).toEqual({ unread: "window_capture_failed" });
    expect(r.hints?.warnings ?? []).toEqual([]);
  });

  it("the point follows a moved window: the live point is the corrected one", async () => {
    const id = capture();
    mockRect.mockReturnValue({ ...AT_CAPTURE, x: 130, y: 190 });
    mockPatch.mockResolvedValueOnce({ changed: false, similarity: 0.99 });
    await mouseClickHandler({ ...VERIFY, captureId: id, x: 40, y: 60 });
    expect(mockPatch).toHaveBeenCalledWith(expect.anything(), { x: 40, y: 60 }, { dx: 30, dy: -10 }, HWND);
  });

  it("the comparison gets the size and the grey flag saved with the capture", async () => {
    const id = capture({ cropSize: { width: 300, height: 199 }, grayscale: true });
    mockPatch.mockResolvedValueOnce({ changed: false, similarity: 1 });
    await mouseClickHandler({ ...VERIFY, captureId: id, x: 40, y: 60 });
    expect(mockPatch).toHaveBeenCalledWith(expect.objectContaining({ cropSize: { width: 300, height: 199 }, grayscale: true }), expect.anything(), expect.anything(), HWND);
  });

  it("not read with verifyDelivery:false", async () => {
    const id = capture();
    const r = reply(await mouseClickHandler({ ...CLICK, captureId: id, x: 40, y: 60 }));
    expect(mockPatch).not.toHaveBeenCalled();
    expect(r.capture).not.toHaveProperty("atPoint");
  });

  it("not read for a display capture", async () => {
    const id = capture({ origin: { x: 0, y: 0 }, scale: 1, window: undefined });
    const r = reply(await mouseClickHandler({ ...VERIFY, captureId: id, x: 40, y: 60 }));
    expect(mockPatch).not.toHaveBeenCalled();
    expect(r.capture).not.toHaveProperty("atPoint");
  });

  it("a plain screen click does not read it", async () => {
    await mouseClickHandler({ ...VERIFY, x: 190, y: 350 });
    expect(mockPatch).not.toHaveBeenCalled();
  });
});
