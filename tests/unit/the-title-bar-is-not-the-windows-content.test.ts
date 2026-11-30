/**
 * Ruffle 0.8.0 (a Flash player drawing with wgpu) reads in UIA as exactly its system title bar: TitleBar, the
 * system menu bar and its item, and the three caption buttons, six elements. Six is not "fewer than 5", so
 * detectUiaBlind called it not blind and discover never ran OCR on it: every query answered query_no_match while
 * OCR placed all 20 clicks on their own buttons (win2, internal dev/w-ocr-text-click-ruffle b8c4eeb2, 570927ab).
 *
 * The reads below are win2's dumps of the provider's own call, in its order: the walk is breadth-first (all of
 * depth 1, then depth 2, ...), so a TitleBar's parts do not follow it in the list (/code-review on #1086).
 * Automation ids are not localised; names are.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/engine/nutjs.js", () => ({ screen: {}, Region: class {} }));

const { detectUiaBlind, contentElementCount, titleBarChrome, uiaReadIsSparse } = await import("../../src/engine/uia-bridge.js");
type Read = Parameters<typeof detectUiaBlind>[0];
type El = Read["elements"][number];

const el = (depth: number, controlType: string, automationId: string, name: string, x: number, y: number, width: number, height: number): El =>
  ({ name, controlType, automationId, isEnabled: true, boundingRect: { x, y, width, height }, patterns: [], depth }) as El;

const read = (elements: El[], windowRect = { x: 182, y: 182, width: 816, height: 663 }): Read =>
  ({ windowTitle: "w", elementCount: elements.length, truncated: false, windowRect, elements }) as Read;

/** a-ruffle-gui.json (win2): the whole read. */
const ruffle = (): El[] => [
  el(1, "TitleBar", "TitleBar", "", 206, 185, 784, 28),
  el(2, "MenuBar", "SystemMenuBar", "システム", 190, 190, 22, 22),
  el(2, "Button", "Minimize-Restore", "最小化", 851, 183, 47, 30),
  el(2, "Button", "Maximize-Restore", "最大化", 898, 183, 46, 30),
  el(2, "Button", "Close", "閉じる", 944, 183, 47, 30),
  el(3, "MenuItem", "", "システム", 190, 190, 22, 22),
];

/** a-notepad.json (win2): TitleBar is the third of four at depth 1; its parts come among depth 2 and 3. */
const notepad = (): El[] => [
  el(1, "Edit", "15", "テキスト エディター", 208, 201, 624, 337),
  el(1, "StatusBar", "1025", "ステータス バー", 208, 538, 624, 24),
  el(1, "TitleBar", "TitleBar", "", 224, 153, 608, 28),
  el(1, "MenuBar", "MenuBar", "アプリケーション", 208, 181, 624, 19),
  el(2, "ScrollBar", "NonClientVerticalScrollBar", "垂直", 815, 201, 17, 320),
  el(2, "ScrollBar", "NonClientHorizontalScrollBar", "水平", 208, 521, 607, 17),
  el(2, "Thumb", "", "", 815, 521, 17, 17),
  el(2, "Text", "", "", 208, 540, 194, 22),
  el(2, "Text", "", "  1 行、1 列", 404, 540, 138, 22),
  el(2, "Text", "", " 100%", 544, 540, 48, 22),
  el(2, "Text", "", " Windows (CRLF)", 594, 540, 118, 22),
  el(2, "Text", "", " UTF-8", 714, 540, 102, 22),
  el(2, "MenuBar", "SystemMenuBar", "システム", 208, 158, 22, 22),
  el(2, "Button", "Minimize-Restore", "最小化", 693, 151, 47, 30),
  el(2, "Button", "Maximize-Restore", "最大化", 740, 151, 46, 30),
  el(2, "Button", "Close", "閉じる", 786, 151, 47, 30),
  el(2, "MenuItem", "", "ファイル(F)", 208, 181, 62, 19),
  el(2, "MenuItem", "", "編集(E)", 270, 181, 52, 19),
  el(2, "MenuItem", "", "書式(O)", 322, 181, 55, 19),
  el(2, "MenuItem", "", "表示(V)", 377, 181, 53, 19),
  el(2, "MenuItem", "", "ヘルプ(H)", 430, 181, 60, 19),
  el(3, "Button", "UpButton", "1 行上", 815, 201, 17, 17),
  el(3, "Button", "DownButton", "1 行下", 815, 504, 17, 17),
  el(3, "Button", "UpButton", "1 列左", 208, 521, 17, 17),
  el(3, "Button", "DownButton", "1 列右", 798, 521, 17, 17),
  el(3, "MenuItem", "", "システム", 208, 158, 22, 22),
];

describe("the system title bar is not counted as the window's content", () => {
  it("Ruffle: the caption and nothing else is blind", () => {
    expect(contentElementCount(read(ruffle()))).toBe(0);
    expect(detectUiaBlind(read(ruffle()))).toEqual({ blind: true, reason: "too-few-elements" });
  });

  it("Notepad: exactly the six caption parts are found, wherever they fall in the breadth-first list", () => {
    const chrome = [...titleBarChrome(notepad())].map((e) => `${e.depth}:${e.controlType}:${e.automationId}:${e.name}`);
    expect(chrome.sort()).toEqual([
      "1:TitleBar:TitleBar:", "2:Button:Close:閉じる", "2:Button:Maximize-Restore:最大化",
      "2:Button:Minimize-Restore:最小化", "2:MenuBar:SystemMenuBar:システム", "3:MenuItem::システム",
    ].sort());
    expect(contentElementCount(read(notepad()))).toBe(20);
    expect(detectUiaBlind(read(notepad()))).toEqual({ blind: false });
  });

  it("the window's own menu items and a dialog's own Close button below the caption are content", () => {
    const own = [
      ...ruffle(),
      el(1, "Pane", "", "", 190, 213, 800, 600),
      el(2, "Button", "Close", "Close", 900, 780, 80, 24), // a dialog's Close, below the caption
      el(2, "MenuItem", "", "File", 190, 213, 40, 20),
      el(3, "MenuItem", "", "Open", 190, 233, 40, 20), // two levels under, but not on the system menu's rect
      el(2, "Pane", "Help", "", 600, 186, 30, 24), // an app's own element with a caption id, level with the caption
    ];
    const chrome = titleBarChrome(own);
    expect(chrome.size).toBe(6);
    expect([...chrome].some((e) => e.name === "Close")).toBe(false);
  });

  it("a small dialog keeps its own few controls: only a read of nothing but the caption is blind (win2's round 2)", () => {
    // A message box: the caption and two controls of its own.
    const box = [...ruffle(), el(1, "Text", "65535", "Saved.", 200, 230, 200, 20), el(1, "Button", "2", "OK", 400, 280, 75, 23)];
    expect(contentElementCount(read(box))).toBe(2);
    expect(detectUiaBlind(read(box))).toEqual({ blind: false });
    // A WinForms tool window: only a 21×21 Close under its TitleBar, and four buttons of its own.
    const tool = [
      el(1, "TitleBar", "TitleBar", "", 200, 185, 300, 22), ...["a", "b", "c", "d"].map((id, i) => el(1, "Button", id, id, 210 + i * 60, 240, 50, 23)),
      el(2, "Button", "Close", "閉じる", 476, 186, 21, 21),
    ];
    expect(titleBarChrome(tool).size).toBe(2);
    expect(detectUiaBlind(read(tool))).toEqual({ blind: false });
  });

  it("a WinForms help form's \"?\" button (id Help) is a caption part", () => {
    const help = [el(1, "TitleBar", "TitleBar", "", 200, 185, 300, 28), el(1, "Edit", "e", "", 210, 230, 200, 23),
      el(2, "Button", "Help", "コンテキスト ヘルプ", 420, 183, 30, 30), el(2, "Button", "Close", "閉じる", 450, 183, 47, 30)];
    expect([...titleBarChrome(help)].map((e) => e.automationId).sort()).toEqual(["Close", "Help", "TitleBar"]);
  });

  it("screenshot's uiaSparse: Ruffle's six caption elements are sparse, Notepad is not", () => {
    expect(uiaReadIsSparse(read(ruffle()))).toBe(true);
    expect(uiaReadIsSparse(read(notepad()))).toBe(false);
  });

  it("a small dialog whose client area is one fill Pane keeps its verdict: the caption still counts as the Pane's neighbours", () => {
    const dialog = [el(1, "Pane", "", "", 186, 213, 792, 620), ...ruffle(),
      el(2, "Button", "1", "OK", 700, 790, 75, 23), el(2, "Button", "2", "Cancel", 790, 790, 75, 23), el(2, "Text", "", "Save?", 200, 230, 200, 20)];
    expect(detectUiaBlind(read(dialog))).toEqual({ blind: false });
  });

  it("a TitleBar with no rect takes none of the parts: a dialog's own Close could not be told apart", () => {
    const list = [el(1, "Pane", "", "", 0, 0, 800, 600), el(1, "TitleBar", "TitleBar", "", 0, 0, 0, 0), el(2, "Button", "Close", "Close", 700, 500, 80, 24)];
    (list[1] as { boundingRect: unknown }).boundingRect = null;
    expect([...titleBarChrome(list)].map((e) => e.controlType)).toEqual(["TitleBar"]);
  });

  it("a self-drawn caption (Chrome, WinUI) has no TitleBar element and is counted as before", () => {
    const chrome = [
      el(1, "Pane", "", "", 0, 0, 800, 40), el(1, "Pane", "", "", 0, 40, 800, 600), el(2, "Document", "", "", 0, 40, 800, 600),
      el(5, "Button", "view_1", "最小化", 650, 0, 50, 30), el(5, "Button", "view_2", "最大化", 700, 0, 50, 30),
      el(5, "Button", "view_4", "閉じる", 750, 0, 50, 30),
    ];
    expect(titleBarChrome(chrome).size).toBe(0);
    expect(detectUiaBlind(read(chrome))).toEqual({ blind: false });
  });

});
