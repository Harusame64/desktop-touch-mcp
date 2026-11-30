/**
 * Internal #454 (win2's real-app round): Settings › Windows Update read a two-row paragraph as "テ能", "た新", "新最"…
 * — one character from each row. The engine gave the two rows as separate lines; mergeLevelWords chained them into
 * one "line" through the navigation column's words at in-between heights, then merged by horizontal gap alone.
 * A word now joins the merged word only when their height ranges meet.
 */
import { describe, it, expect } from "vitest";
import { mergeNearbyWords, type OcrWord } from "../../src/engine/ocr-bridge.js";

const w = (text: string, x: number, y: number, width: number, height: number): OcrWord =>
  ({ text, bbox: { x, y, width, height } });

// win-ocr's words at window pixels from win2's saved frame (exe output ÷ 1.5): the fewest of the window's 400 that
// still chain the rows. 可能 and っ are the upper row's, テ and 以 the lower's; ト and ッ (navigation column) and オ (a
// third column) sit at the heights in between.
const words = [
  w("可", 415, 267, 12, 13), w("能", 429, 267, 13, 13), w("っ", 466, 272, 7, 9), w("ト", 84, 276, 7, 13),
  w("ッ", 184, 279, 9, 10), w("オ", 771, 284, 10, 13), w("以", 438, 286, 11, 11), w("テ", 421, 287, 9, 10),
];

describe("mergeNearbyWords keeps two rows apart when another column bridges them", () => {
  it("does not join a character of one row to the other's", () => {
    const texts = mergeNearbyWords(words).map((m) => m.text);
    expect(texts).toContain("可能");
    expect(texts).toContain("テ以");
    expect(texts.some((t) => /[可能っ]/.test(t) && /[テ以]/.test(t))).toBe(false);
  });

  it("still joins a row's punctuation, which sits low, and the word after it", () => {
    // 、 occupies only the bottom of the row; 一 only its middle: each meets the merged word's range, not each other's.
    const row = [w("は", 100, 50, 14, 15), w("引", 114, 50, 14, 15), w("、", 128, 60, 6, 5), w("一", 136, 56, 14, 3), w("般", 150, 50, 14, 15)];
    expect(mergeNearbyWords(row).map((m) => m.text)).toEqual(["は引、一般"]);
  });

  it("does not let a tall glyph carry its row into the next (/code-review on #1092)", () => {
    // （ reaches from the upper row down into the lower's band; D and E are the lower row's and stay there.
    const ws = [
      w("B", 96, 17, 13, 14), w("C", 109, 17, 13, 14), w("D", 123, 17, 13, 14), w("E", 137, 17, 13, 14),
      w("A", 100, 0, 13, 14), w("（", 114, 0, 6, 19),
      w("x", 10, 5, 10, 14), w("y", 30, 10, 10, 14), // another column, chaining the rows into one line
    ];
    const texts = mergeNearbyWords(ws).map((m) => m.text);
    expect(texts).toContain("A（");
    expect(texts).toContain("BCDE");
  });

  it("keeps a word that starts with a thin glyph whole (/code-review on #1092)", () => {
    const ws = [w("項", 40, 50, 14, 15), w("目", 56, 50, 14, 15), w("一", 100, 56, 14, 3), w("「", 116, 50, 6, 6), w("本", 124, 50, 14, 15), w("」", 140, 59, 6, 6)];
    expect(mergeNearbyWords(ws).map((m) => m.text)).toEqual(["項目", "一「本」"]);
  });

  it("returns the upper row's word before the lower row's when the lower one starts further left", () => {
    expect(mergeNearbyWords(words).map((m) => m.text).filter((t) => t === "可能" || t === "テ以")).toEqual(["可能", "テ以"]);
  });
});
