/**
 * Ruffle 0.8.0 (a Flash player drawing with wgpu) reads in UIA as exactly its system title bar: TitleBar, the
 * system menu, its menu item and the three caption buttons, six elements. Six is not "fewer than 5", so
 * detectUiaBlind called it not blind and discover never ran OCR on it: every query answered query_no_match while
 * OCR placed all 20 clicks on their own buttons (win2, internal dev/w-ocr-text-click-ruffle b8c4eeb2, 570927ab).
 * The shapes below are win2's dumps of the provider's own read. AutomationIds are not localised; names are.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/engine/nutjs.js", () => ({ screen: {}, Region: class {} }));

const { detectUiaBlind } = await import("../../src/engine/uia-bridge.js");
type Read = Parameters<typeof detectUiaBlind>[0];
type El = Read["elements"][number];

const el = (controlType: string, depth: number, automationId = "", name = "", rect = { x: 0, y: 0, width: 40, height: 30 }): El =>
  ({ name, controlType, automationId, isEnabled: true, boundingRect: rect, patterns: [], depth }) as El;

/** The standard caption, in walk order, as win2 read it on Ruffle and on classic Notepad. */
const caption = (): El[] => [
  el("TitleBar", 1, "TitleBar"),
  el("MenuBar", 2, "SystemMenuBar"),
  el("MenuItem", 3, "", "システム"),
  el("Button", 2, "Minimize-Restore", "最小化"),
  el("Button", 2, "Maximize-Restore", "最大化"),
  el("Button", 2, "Close", "閉じる"),
];

const read = (elements: El[], windowRect = { x: 0, y: 0, width: 800, height: 640 }): Read =>
  ({ windowTitle: "w", elementCount: elements.length, truncated: false, windowRect, elements }) as Read;

describe("the system title bar is not counted as the window's content", () => {
  it("Ruffle: the caption and nothing else is blind", () => {
    expect(detectUiaBlind(read(caption()))).toEqual({ blind: true, reason: "too-few-elements" });
  });

  it("Notepad: the caption plus its own controls stays not blind", () => {
    const own = [el("Edit", 1, "15"), el("StatusBar", 1), el("MenuBar", 1, "MenuBar"),
      el("MenuItem", 2, "", "ファイル"), el("MenuItem", 2, "", "編集"), el("ScrollBar", 2)];
    expect(detectUiaBlind(read([...caption(), ...own]))).toEqual({ blind: false });
  });

  it("an element after the caption, back at its depth, counts again", () => {
    // Caption, then five controls of the window's own at depth 1: five is enough.
    const own = [1, 2, 3, 4, 5].map((i) => el("Button", 1, `b${i}`));
    expect(detectUiaBlind(read([...caption(), ...own]))).toEqual({ blind: false });
    // Four is not.
    expect(detectUiaBlind(read([...caption(), ...own.slice(0, 4)]))).toEqual({ blind: true, reason: "too-few-elements" });
  });

  it("a self-drawn caption (Chrome, WinUI) has no TitleBar element and is counted as before", () => {
    const chrome = [el("Pane", 1, "", "", { x: 0, y: 0, width: 800, height: 40 }),
      el("Button", 5, "view_1", "最小化"), el("Button", 5, "view_2", "最大化"), el("Button", 5, "view_4", "閉じる"),
      el("Document", 2)];
    expect(detectUiaBlind(read(chrome))).toEqual({ blind: false });
  });

  it("a canvas Pane under a standard caption: the caption's buttons are not the Pane's actionable neighbours", () => {
    const canvas = el("Pane", 1, "", "", { x: 0, y: 30, width: 800, height: 610 });
    // Five of the window's own (the canvas and four buttons) pass the count; the Pane then has only four neighbours.
    const own = [el("Button", 1, "a"), el("Button", 1, "b"), el("Button", 1, "c"), el("Button", 1, "d")];
    expect(detectUiaBlind(read([...caption(), canvas, ...own]))).toEqual({ blind: true, reason: "single-giant-pane" });
  });
});
