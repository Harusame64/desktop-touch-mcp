/**
 * Internal #456, win2's PR #1107 round (internal dev/bench-ocr-click e85e001b): once the split label joined, Wikipedia's
 * language button read "Å120 個の言語版" (its 文A icon read into the label), and mouse_click({text: "120 個の言語版"})
 * answered TextNotFound with near []. A label that is the query with a character or two more at one end is now listed as
 * near, with its number, for the caller to press; it is never clicked.
 */
import { describe, it, expect } from "vitest";
import { matchText, strayGlyphLabelMatch } from "../../src/tools/_text-match.js";
import type { SomElement } from "../../src/engine/ocr-bridge.js";

const el = (id: number, text: string, x = 100): SomElement => ({
  id, text, clickAt: { x, y: 50 }, region: { x: x - 20, y: 40, width: 40, height: 20 }, confidence: 0.9,
});

describe("a label with a stray glyph at one end is near, never clicked", () => {
  it("the language button: 'Å120 個の言語版' is listed as near for '120 個の言語版'", () => {
    const found = matchText([el(13, "履歴を表示", 50), el(14, "Å120 個の言語版", 300)], "120 個の言語版");
    expect(found.kind).toBe("none");
    if (found.kind !== "none") return;
    expect(found.near.map((c) => [c.text, c.element])).toEqual([["Å120 個の言語版", 14]]);
  });

  it("a glyph after the label counts too (タスクを終了する〇)", () => {
    expect(strayGlyphLabelMatch("タスクを終了する〇", "タスクを終了する")).toBe(true);
  });

  it("an exact label is still the one clicked, the stray-glyph one beside it is not", () => {
    const found = matchText([el(1, "〇タスクを終了する", 50), el(2, "タスクを終了する", 300)], "タスクを終了する");
    expect(found.kind).toBe("one");
    if (found.kind === "one") expect(found.target.element).toBe(2);
  });

  it("three extra characters are not near", () => {
    expect(strayGlyphLabelMatch("abc設定の検索", "設定の検索")).toBe(false);
  });

  it("a one-character query is never near by this rule", () => {
    expect(strayGlyphLabelMatch("OK", "K")).toBe(false);
  });

  it("the extra characters must be at one end, not one at each end", () => {
    expect(strayGlyphLabelMatch("Q設定の検索Q", "設定の検索")).toBe(false);
  });
});
