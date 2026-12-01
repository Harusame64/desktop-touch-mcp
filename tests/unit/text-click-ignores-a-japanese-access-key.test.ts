/**
 * Internal #452 (win2 on a WinForms MenuStrip): OCR reads a Japanese menu item with its access key, "ヘルプ(H)", and
 * mouse_click({text:'ヘルプ'}) answered TextNotFound because a label matches only as a whole. The access key after a
 * kana or kanji label is set aside for the match; an English label's own parenthesis is not.
 */
import { describe, it, expect } from "vitest";
import { matchText } from "../../src/tools/_text-match.js";
import type { SomElement } from "../../src/engine/ocr-bridge.js";

const el = (text: string, x: number): SomElement =>
  ({ id: 0, text, clickAt: { x, y: 10 }, region: { x: x - 20, y: 0, width: 40, height: 20 }, confidence: 0.7 });

describe("matchText and a Japanese access key", () => {
  const menu = [el("ファイル(F)", 30), el("編集(E)", 90), el("表示（V）", 150), el("ヘルプ(H)", 210)];

  it("matches the label without its key", () => {
    for (const [query, x] of [["ヘルプ", 210], ["ファイル", 30], ["表示", 150], ["編集", 90]] as const) {
      const r = matchText(menu, query);
      expect(r.kind).toBe("one");
      if (r.kind === "one") expect(r.target.clickAt.x).toBe(x);
    }
  });

  it("still matches the label as written, key included", () => {
    expect(matchText(menu, "ヘルプ(H)").kind).toBe("one");
  });

  it("does not set aside an English label's parenthesis", () => {
    expect(matchText([el("Option (1)", 30), el("Save (A)", 90)], "Option").kind).toBe("none");
    expect(matchText([el("Save (A)", 90)], "Save").kind).toBe("none");
  });

  it("does not set aside more than one letter, or a key that is not last", () => {
    expect(matchText([el("ヘルプ(HE)", 30)], "ヘルプ").kind).toBe("none");
    expect(matchText([el("ヘルプ(H)を表示", 30)], "ヘルプ").kind).toBe("none");
  });

  it("asks which when the label is on screen both with and without its key", () => {
    expect(matchText([el("ヘルプ", 30), el("ヘルプ(H)", 210)], "ヘルプ").kind).toBe("several");
  });
});
