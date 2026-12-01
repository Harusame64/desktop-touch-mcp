/**
 * Internal #449: a window whose client area is one surface UIA cannot read into — a WinForms PictureBox canvas, a child
 * HWND that paints its own text, a WPF window holding one Image — read "not blind": besides the title bar it has one
 * element, so the caption-only rule (#1086) did not fire, and the single-giant-pane rule counts the caption's parts as
 * actionable neighbours. desktop_discover then ran no OCR and listed only the caption (win2's benchmark pilot: every
 * canvas task lost on the discover method). One blank element (no name, no pattern) beside the caption is now blind.
 * The fixtures are win2's native reads (internal dev/bench-ocr-click aa6e5c33, x449-uia-reads/).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { detectUiaBlind, uiaReadIsSparse, type UiElementsResult } from "../../src/engine/uia-bridge.js";

const read = (name: string) =>
  JSON.parse(readFileSync(join(__dirname, "../fixtures/uia-blind-449", `${name}.json`), "utf8")) as UiElementsResult;

describe("a caption and one blank surface is UIA-blind", () => {
  for (const name of ["canvas-100", "canvas-400x300", "canvas-max", "childhwnd", "wpfimage"]) {
    it(`${name}: blind`, () => {
      expect(uiaReadIsSparse(read(name))).toBe(true);
      expect(detectUiaBlind(read(name))).toEqual({ blind: true, reason: "too-few-elements" });
    });
  }

  it("control — a Pane over the client with a button and a field under it is not blind", () => {
    expect(uiaReadIsSparse(read("panelctl"))).toBe(false);
    expect(detectUiaBlind(read("panelctl")).blind).toBe(false);
  });

  it("control — a caption alone stays blind (Ruffle, a form painted in OnPaint)", () => {
    expect(detectUiaBlind(read("ruffle-reference")).blind).toBe(true);
    expect(detectUiaBlind(read("painted")).blind).toBe(true);
  });

  it("a null name or patterns (the PowerShell road) reads as blank, without throwing (/code-review on #1096)", () => {
    const nulls = read("canvas-100");
    nulls.elements = nulls.elements.map((el) => (el.controlType === "Pane" ? { ...el, name: null, patterns: null } as unknown as typeof el : el));
    expect(uiaReadIsSparse(nulls)).toBe(true);
  });

  it("one element beside the caption that has a name or a pattern is not blind", () => {
    const named = read("canvas-100");
    named.elements = named.elements.map((el) => (el.controlType === "Pane" ? { ...el, name: "Drawing area" } : el));
    expect(uiaReadIsSparse(named)).toBe(false);
    const patterned = read("canvas-100");
    patterned.elements = patterned.elements.map((el) => (el.controlType === "Pane" ? { ...el, patterns: ["Scroll"] } : el));
    expect(uiaReadIsSparse(patterned)).toBe(false);
  });
});
