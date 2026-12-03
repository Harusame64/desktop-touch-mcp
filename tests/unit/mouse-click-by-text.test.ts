/**
 * Public #1068 / #1070 — mouse_click({windowTitle, text}): the label that reads so, read now by OCR, clicked; or
 * nothing clicked and what was read listed. Win2's Ruffle run (internal dev/w-ocr-text-click-ruffle b8c4eeb2): the
 * reads below are its labels, including the decoy "Press Start tO begin" that a substring match pressed for nothing,
 * and the pixel-font "STRRT" that is START to a person and to nobody here.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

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
  // As the real one: a plain title answers null ("the caller handles it"); a handle answers its window.
  resolveWindowTarget: vi.fn(async ({ hwnd }: { hwnd?: string }) => (hwnd !== undefined ? { title: "Ruffle", hwnd: BigInt(hwnd), warnings: [] } : null)),
}));

const { mockSom } = vi.hoisted(() => ({ mockSom: vi.fn() }));
vi.mock(import("../../src/engine/ocr-bridge.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runSomPipeline: mockSom, detectOcrLanguage: () => "ja" };
});

import { mouseClickHandler } from "../../src/tools/mouse.js";
import { matchText, foldLabel, foldConfusable, labelsOf } from "../../src/tools/_click-text.js";
import * as cursor from "../../src/engine/cursor.js";
import * as nutjs from "../../src/engine/nutjs.js";
import * as win32 from "../../src/engine/win32.js";
import * as uia from "../../src/engine/uia-bridge.js";

const mockMove = vi.mocked(cursor.moveCursorTo);
const mockClick = vi.mocked(nutjs.mouse.click);

let nextId = 1;
const label = (text: string, x: number, y: number) =>
  ({ id: nextId++, text, clickAt: { x, y }, region: { x: x - 40, y: y - 12, width: 80, height: 24 }, confidence: 0.9 });

/** The labels win2 read on its game.swf in Ruffle 0.8.0 (screen pixels). */
const RUFFLE = () => [
  label("Start", 300, 250), label("Option 1", 300, 300), label("Quit", 300, 350),
  label("Sta", 520, 250), label("①瓰2", 520, 300), label("STRRT", 520, 350),
  label("スタート", 700, 250), label("設定", 700, 300), label("1-2 項目", 700, 350),
  label("Press Start tO begin", 450, 450),
];

const CLICK = {
  button: "left" as const, doubleClick: false, tripleClick: false, homing: true,
  speed: 0, trackFocus: false, settleMs: 0, verifyDelivery: false,
};

function reply(r: { content: { type: string; text: string }[] }) {
  return JSON.parse(r.content[0]!.text);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(win32.enumWindowsInZOrder).mockReturnValue([
    { hwnd: 4242n, title: "Ruffle", isActive: true, zOrder: 0, isMinimized: false, isMaximized: false, region: { x: 0, y: 0, width: 1000, height: 700 }, processName: "ruffle.exe" },
  ] as never);
  vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 0, y: 0, width: 1000, height: 700 });
  vi.mocked(win32.getWindowRenderState).mockReturnValue(null);
  // Every window on this desktop, unless a cell says otherwise (clearAllMocks keeps a cell's implementation).
  vi.mocked(uia.getVirtualDesktopStatus).mockImplementation(async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, true])));
  mockSom.mockResolvedValue({ somImage: null, elements: RUFFLE(), preprocessScale: 2, resolvedWindowTitle: "Ruffle" });
});

describe("matchText: a whole label, folded the same on both sides", () => {
  it("a label matches as a whole; a longer label containing the text does not", () => {
    const r = matchText(RUFFLE(), "Start");
    expect(r.kind).toBe("one");
    expect(r.kind === "one" && r.target.clickAt).toEqual({ x: 300, y: 250 });
  });

  it("width, case, spaces and dashes do not matter for a click", () => {
    expect(foldLabel("Ｓｔａｒｔ")).toBe(foldLabel("start"));
    expect(foldLabel("S t a r t")).toBe(foldLabel("Start"));
    expect(foldLabel("1–2 項目")).toBe(foldLabel("1-2項目"));
    expect(matchText(RUFFLE(), "1-2項目").kind).toBe("one");
  });

  it("the OCR's o/0, l/1/i and a dash read as ー/・ never make a click: those labels are listed as near (/code-review on #1087)", () => {
    expect(foldLabel("Mall")).not.toBe(foldLabel("Mail"));
    expect(foldConfusable("Mall")).toBe(foldConfusable("Mail"));
    const mall = matchText([label("Mall", 100, 100), label("Quit", 100, 200)], "Mail");
    expect(mall.kind).toBe("none");
    expect(mall.kind === "none" && mall.near.map((c) => c.text)).toEqual(["Mall"]);
    const dash = matchText([label("1ー2 項目", 100, 100)], "1-2 項目");
    expect(dash.kind === "none" && dash.near.map((c) => c.text)).toEqual(["1ー2 項目"]);
  });

  it("nothing near is guessed: START is not STRRT, and the reply carries every label read", () => {
    const r = matchText(RUFFLE(), "START");
    // "Start" (the TextField) folds to the same as "START": that one is a whole match.
    expect(r.kind).toBe("one");
    const none = matchText(RUFFLE().filter((l) => l.text !== "Start"), "START");
    expect(none.kind).toBe("none");
    expect(none.kind === "none" && none.read.map((c) => c.text)).toContain("STRRT");
  });

  it("several whole matches are refused without nth, and nth picks in reading order", () => {
    const two = [label("Start", 300, 250), label("Start", 300, 500)];
    expect(matchText(two, "Start").kind).toBe("several");
    const second = matchText(two, "Start", 2);
    expect(second.kind === "one" && second.target.clickAt).toEqual({ x: 300, y: 500 });
    expect(matchText(two, "Start", 3).kind).toBe("nth_out_of_range");
  });

  it("an empty text matches nothing", () => {
    expect(matchText(RUFFLE(), "  ").kind).toBe("none");
  });
});

describe("labelsOf: the element pass joins neighbours, so the spans are matched too (/code-review on #1087)", () => {
  it("[OK] [Cancel] joined as one element are listed as OK and Cancel instead (its centre is between them)", () => {
    const som = {
      elements: [label("OK Cancel", 335, 400), label("Quit", 300, 500)],
      spans: [
        { text: "OK", clickAt: { x: 300, y: 400 }, region: { x: 285, y: 390, width: 30, height: 20 } },
        { text: "Cancel", clickAt: { x: 370, y: 400 }, region: { x: 345, y: 390, width: 50, height: 20 } },
        { text: "Quit", clickAt: { x: 300, y: 500 }, region: { x: 280, y: 490, width: 40, height: 20 } },
      ],
    };
    const labels = labelsOf(som);
    expect(labels.map((l) => l.text)).toEqual(["OK", "Cancel", "Quit"]);
    const ok = matchText(labels, "OK");
    expect(ok.kind === "one" && ok.target.clickAt).toEqual({ x: 300, y: 400 });
  });

  it("words of one label stay together even with wide gaps: \"Start\" in \"Press Start to begin\" is not offered (codex on #1087)", () => {
    // 20 px high words, 20 px apart: one stage-1 span each, one element.
    const word = (text: string, x: number, width: number) => ({ text, clickAt: { x: x + width / 2, y: 410 }, region: { x, y: 400, width, height: 20 } });
    const som = {
      elements: [{ id: 1, text: "Press Start to begin", clickAt: { x: 240, y: 410 }, region: { x: 100, y: 400, width: 280, height: 20 }, confidence: 0.9 }],
      spans: [word("Press", 100, 60), word("Start", 180, 50), word("to", 250, 20), word("begin", 290, 90)],
    };
    expect(labelsOf(som).map((l) => l.text)).toEqual(["Press Start to begin"]);
    expect(matchText(labelsOf(som), "Start").kind).toBe("none");
  });

  it("spans on different rows of one element are separate labels", () => {
    const som = {
      elements: [{ id: 1, text: "Save Load", clickAt: { x: 130, y: 430 }, region: { x: 100, y: 400, width: 60, height: 60 }, confidence: 0.9 }],
      spans: [
        { text: "Save", clickAt: { x: 130, y: 410 }, region: { x: 100, y: 400, width: 60, height: 20 } },
        { text: "Load", clickAt: { x: 130, y: 450 }, region: { x: 100, y: 440, width: 60, height: 20 } },
      ],
    };
    const load = matchText(labelsOf(som), "Load");
    expect(load.kind === "one" && load.target.clickAt).toEqual({ x: 130, y: 450 });
  });

  it("an element with a label of two words beside a separate control becomes those two labels (codex on #1088)", () => {
    const w = (text: string, x: number, width: number) => ({ text, clickAt: { x: x + width / 2, y: 410 }, region: { x, y: 400, width, height: 20 } });
    const som = {
      elements: [{ id: 1, text: "New Game Quit", clickAt: { x: 200, y: 410 }, region: { x: 100, y: 400, width: 200, height: 20 }, confidence: 0.9 }],
      spans: [w("New", 100, 40), w("Game", 160, 50), w("Quit", 242, 40)], // gaps 20 and 32 px at 20 px high
    };
    expect(labelsOf(som).map((l) => l.text)).toEqual(["New Game", "Quit"]);
    const quit = matchText(labelsOf(som), "Quit");
    expect(quit.kind === "one" && quit.target.clickAt).toEqual({ x: 262, y: 410 });
    expect(matchText(labelsOf(som), "New Game").kind).toBe("one");
  });

  it("tilted text: the words of one label are grouped along the OCR's row, not by screen y (codex on #1088)", () => {
    // 15°: "Save" and "As" 20 px apart in the OCR's frame, centres ~13 px apart on screen.
    const t = (15 * Math.PI) / 180;
    const at = (text: string, u: number, width: number) => {
      const cx = 100 + u * Math.cos(t), cy = 300 + u * Math.sin(t);
      return { text, clickAt: { x: Math.round(cx), y: Math.round(cy) }, region: { x: Math.round(cx - width / 2), y: Math.round(cy - 10), width, height: 20 }, rowAngle: 15 };
    };
    const spans = [at("Save", 0, 40), at("As", 50, 20)];
    const som = { elements: [{ id: 1, text: "Save As", clickAt: { x: 125, y: 307 }, region: { x: 70, y: 280, width: 100, height: 50 }, confidence: 0.9 }], spans };
    expect(labelsOf(som).map((l) => l.text)).toEqual(["Save As"]);
  });

  it("tilted text: an element holds its outer words though its screen rect does not (codex on #1088)", () => {
    // Four 20×20 controls 32 px apart along a 15° row: one element 176 px wide (in the OCR's frame) at their middle.
    const t = (15 * Math.PI) / 180;
    const along = (u: number) => ({ x: 100 + u * Math.cos(t), y: 300 + u * Math.sin(t) });
    const span = (text: string, u: number) => {
      const c = along(u);
      return { text, clickAt: { x: Math.round(c.x), y: Math.round(c.y) }, region: { x: Math.round(c.x - 10), y: Math.round(c.y - 10), width: 20, height: 20 }, rowAngle: 15 };
    };
    const mid = along(98);
    const som = {
      elements: [{ id: 1, text: "A B C D", clickAt: { x: Math.round(mid.x), y: Math.round(mid.y) }, region: { x: Math.round(mid.x - 88), y: Math.round(mid.y - 10), width: 176, height: 20 }, confidence: 0.9 }],
      spans: [span("A", 20), span("B", 72), span("C", 124), span("D", 176)].map((s, i) => ({ ...s, clickAt: along([20, 72, 124, 176][i]!) })),
    };
    expect(labelsOf(som).map((l) => l.text).sort()).toEqual(["A", "B", "C", "D"]);
  });

  it("reads a row left to right though its boxes differ by a pixel or two (/code-review on #1088)", () => {
    const som = {
      elements: [label("Cancel", 400, 399), label("OK", 300, 400), label("Next", 300, 460)],
      spans: [],
    };
    expect(labelsOf(som).map((l) => l.text)).toEqual(["OK", "Cancel", "Next"]);
  });
});

describe("mouse_click({windowTitle, text})", () => {
  it("reads the window now and clicks the label's point", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Option 1" }));
    expect(mockSom).toHaveBeenCalledWith("Ruffle", 4242n, "ja");
    expect(mockMove).toHaveBeenCalledWith(300, 300, 0);
    expect(mockClick).toHaveBeenCalledTimes(1);
    expect(r.clickedText).toEqual({ text: "Option 1", read: "Option 1", nth: 1, of: 1 });
    expect(r.at).toEqual({ x: 300, y: 300 });
  });

  it("clicks nothing when no label reads so, and lists what was read", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Begin" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
    expect(r.code).toBe("TextNotFound");
    expect(r.context.read).toContainEqual({ text: "STRRT", clickAt: { x: 520, y: 350 }, region: { x: 480, y: 338, width: 80, height: 24 }, confidence: 0.9 });
    expect(r.context.read).toHaveLength(10);
  });

  it("clicks nothing when several labels read so, until nth picks one", async () => {
    mockSom.mockResolvedValue({ somImage: null, elements: [label("Start", 300, 250), label("start", 300, 500)], preprocessScale: 2, resolvedWindowTitle: "Ruffle" });
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Start" }));
    expect(mockClick).not.toHaveBeenCalled();
    expect(r.code).toBe("TextNotUnique");
    expect(r.context.matches).toHaveLength(2);
    const picked = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Start", nth: 2 }));
    expect(mockMove).toHaveBeenCalledWith(300, 500, 0);
    expect(picked.clickedText).toEqual({ text: "Start", read: "start", nth: 2, of: 2 });
  });

  it("finds a window named by a plain title the way the OCR does (resolveWindowTarget answers null for it)", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "ruff", text: "Quit" }));
    expect(mockSom).toHaveBeenCalledWith("Ruffle", 4242n, "ja");
    expect(r.clickedText.read).toBe("Quit");
  });

  it("refuses a window that stays minimized: it reads blank", async () => {
    vi.mocked(win32.getWindowRenderState).mockReturnValue({ minimized: true } as never);
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Quit" }));
    expect(r.code).toBe("WindowMinimized");
    expect(mockSom).not.toHaveBeenCalled();
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("lists at most 50 labels, and says how many more were read", async () => {
    mockSom.mockResolvedValue({ somImage: null, elements: Array.from({ length: 60 }, (_, i) => label(`w${i}`, 10, i * 10)), preprocessScale: 2, resolvedWindowTitle: "Ruffle" });
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Begin" }));
    expect(r.context.read).toHaveLength(50);
    expect(r.context.readCut).toBe("10 more not listed");
    // The near list says so too.
    mockSom.mockResolvedValue({ somImage: null, elements: Array.from({ length: 55 }, (_, i) => label("Mall", 10, i * 10)), preprocessScale: 2, resolvedWindowTitle: "Ruffle" });
    const near = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Mail" }));
    expect(near.context.near).toHaveLength(50);
    expect(near.context.nearCut).toBe("5 more not listed");
  });

  it("says when the label read differs from the text by case or width (win2: START clicked the label read Start)", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "START" }));
    expect(r.clickedText.read).toBe("Start");
    expect(r.hints.warnings.some((w: string) => w.includes('matched the label read "Start"'))).toBe(true);
    const same = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Start" }));
    expect(same.hints?.warnings ?? []).toEqual([]);
  });

  it("says elementName was not used", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Quit", elementName: "Quit" }));
    expect(r.hints.warnings.some((w: string) => w.startsWith("elementName / elementId were not used"))).toBe(true);
  });

  it("refuses text without homing, with scale, and text with no letter or digit, before reading", async () => {
    expect(reply(await mouseClickHandler({ ...CLICK, homing: false, windowTitle: "Ruffle", text: "Start" })).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Start", scale: 0.5 })).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: " - " })).code).toBe("InvalidArgs");
    expect(mockSom).not.toHaveBeenCalled();
  });

  it("a fixId call needs no x/y (the fix supplies them)", async () => {
    const r = reply(await mouseClickHandler({ ...CLICK, fixId: "fix-none" }));
    expect(r.error).toMatch(/fixId "fix-none" not found/);
  });

  it("needs a window, and does not mix with x/y, captureId or origin; nth needs text; x/y are required otherwise", async () => {
    expect(reply(await mouseClickHandler({ ...CLICK, text: "Start" })).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Start", x: 1, y: 2 })).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Start", captureId: "abc" })).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", nth: 1, x: 1, y: 2 })).code).toBe("InvalidArgs");
    expect(reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", x: 1 })).code).toBe("InvalidArgs");
    expect(mockSom).not.toHaveBeenCalled();
    expect(mockClick).not.toHaveBeenCalled();
  });
});

describe("internal #450: the window is refused before its labels are read", () => {
  const ruffle = (hwnd: bigint, over: Record<string, unknown> = {}) => ({
    hwnd, title: "Ruffle", isActive: false, zOrder: 0, isMinimized: false, isMaximized: false,
    region: { x: 0, y: 0, width: 1000, height: 700 }, processName: "ruffle.exe", ...over,
  });
  /** 4242 is on another virtual desktop (cloaked); 5000, with the same title, is on this one. */
  const awayAndHere = () => {
    vi.mocked(win32.enumWindowsInZOrder).mockReturnValue([ruffle(4242n, { isCloaked: true }), ruffle(5000n, { isCloaked: false })] as never);
    vi.mocked(uia.getVirtualDesktopStatus).mockImplementation(async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, k !== "4242"])));
  };

  it("a plain title found on another desktop says a window with that title is here (sameTitleOnScreen)", async () => {
    awayAndHere();
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Quit" }));
    expect(r.code).toBe("WindowOnOtherDesktop");
    expect(r.context).toMatchObject({ hwnd: "4242", sameTitleOnScreen: true });
    expect(mockSom).not.toHaveBeenCalled();
    expect(mockClick).not.toHaveBeenCalled();
  });

  it("a window named by hwnd is not compared by title, even with windowTitle (control: the caller named that one window)", async () => {
    awayAndHere();
    const r = reply(await mouseClickHandler({ ...CLICK, hwnd: "4242", windowTitle: "Ruffle", text: "Quit" } as never));
    expect(r.code).toBe("WindowOnOtherDesktop");
    expect(r.context).toMatchObject({ hwnd: "4242", sameTitleOnScreen: false });
    expect(mockSom).not.toHaveBeenCalled();
  });

  it("a window that cannot be brought forward is refused as ForegroundRestricted, and nothing is read or clicked", async () => {
    // Behind another window, and both the plain and the forced focus are refused: it never becomes active.
    vi.mocked(win32.enumWindowsInZOrder).mockReturnValue([
      { ...ruffle(9n), title: "Other", isActive: true, processName: "other.exe" },
      ruffle(4242n),
    ] as never);
    const r = reply(await mouseClickHandler({ ...CLICK, windowTitle: "Ruffle", text: "Quit" }));
    expect(vi.mocked(win32.restoreAndFocusWindow)).toHaveBeenCalledWith(4242n, { force: false });
    expect(vi.mocked(win32.restoreAndFocusWindow)).toHaveBeenCalledWith(4242n, { force: true });
    expect(r.code).toBe("ForegroundRestricted");
    expect(r.context).toMatchObject({ windowTitle: "Ruffle", attemptedForce: false, autoEscalated: true });
    expect(mockSom).not.toHaveBeenCalled();
    expect(mockClick).not.toHaveBeenCalled();
  });
});
