/**
 * Internal #452: the engine reads a menu bar as one line (WinForms ファイル(F) 編集(E) — win2's x452 reads, 3/3 on both
 * roads), and the merge joined the items by horizontal gap: the SoM element pass (35 px) made "ファイル(F)編実(印" with
 * its centre in the gap between them, and Ruffle's bar joined ファイル·表示 at the 12 px floor of the word pass.
 * At a Japanese boundary the merge now takes at most 0.7 × the engine line's height. The geometry below is win2's, in
 * screen px (internal dev/bench-ocr-click x452-menu, main 0a91c4f8, 96 dpi).
 */
import { describe, it, expect } from "vitest";
import { mergeNearbyWords, clusterOcrWords, type OcrWord } from "../../src/engine/ocr-bridge.js";

const w = (text: string, x: number, width: number, height: number, line = 0, y = 30): OcrWord =>
  ({ text, bbox: { x, y, width, height }, line });

describe("menu items on one engine line stay apart", () => {
  it("WinForms: ファイル(F) and 編集(E), 20 px apart, are two SoM elements", () => {
    const words = [w("ファイル(F)", 324, 47, 13), w("編実(印", 391, 38, 13), w("表示(Ⅵ", 448, 39, 13, 1), w("ヘルプ(H)", 507, 45, 13, 2)];
    const texts = clusterOcrWords(words).map((e) => e.text);
    expect(texts).toEqual(["ファイル(F)", "編実(印", "表示(Ⅵ", "ヘルプ(H)"]);
  });

  it("WinForms: an item whose access key is misread (表示(Ⅵ) stays apart from the next on the same line (/code-review on #1099)", () => {
    const words = [w("表示(Ⅵ", 448, 39, 13), w("ヘルプ(H)", 507, 45, 13), w("編集(E]", 572, 40, 13)];
    expect(clusterOcrWords(words).map((e) => e.text)).toEqual(["表示(Ⅵ", "ヘルプ(H)", "編集(E]"]);
  });

  it("a Han character outside the BMP is CJK too (𠮷)", () => {
    const words = [w("山𠮷", 100, 26, 13), w("設定", 146, 26, 13)];
    expect(clusterOcrWords(words).map((e) => e.text)).toEqual(["山𠮷", "設定"]);
  });

  it("Ruffle: ファイル 表示 操作 ブックマーク, 12–13 px apart, are four words and four elements", () => {
    const words = [w("ファイル", 100, 44, 11), w("表示", 156, 26, 13), w("操作", 195, 26, 12), w("ブックマーク", 233, 70, 13)];
    expect(mergeNearbyWords(words).map((m) => m.text)).toEqual(["ファイル", "表示", "操作", "ブックマーク"]);
    expect(clusterOcrWords(words).map((e) => e.text)).toEqual(["ファイル", "表示", "操作", "ブックマーク"]);
  });

  it("control — the same 20 px gap between Latin words still joins in the element pass", () => {
    const words = [w("File", 324, 30, 13), w("Edit", 374, 28, 13)];
    expect(clusterOcrWords(words).map((e) => e.text)).toEqual(["File Edit"]);
  });
});

describe("labels and sentences the merge joined before still join", () => {
  it("a CJK label's glyphs (スタート, widest inner gap 3.5 px)", () => {
    const words = [w("ス", 100, 11, 12), w("タ", 112.5, 11, 12), w("ー", 127, 11, 2, 0, 35), w("ト", 139, 9, 12)];
    expect(mergeNearbyWords(words).map((m) => m.text)).toEqual(["スタート"]);
  });

  it("a word whose glyphs have short ink (一ヶ月: 一 2 px, ヶ 6 px tall, 4 px apart) on a 13 px line (/code-review on #1099)", () => {
    const words = [w("一", 100, 12, 2, 0, 36), w("ヶ", 116, 7, 6, 0, 33), w("月", 125, 12, 13)];
    expect(mergeNearbyWords(words).map((m) => m.text)).toEqual(["一ヶ月"]);
  });

  it("a Japanese sentence across its comma (、·修, 5 px)", () => {
    const words = [w("し", 100, 12, 13.5), w("、", 113, 5, 5, 0, 38), w("修", 123, 13, 13.5), w("正", 137, 13, 13.5)];
    expect(mergeNearbyWords(words).map((m) => m.text)).toEqual(["し、修正"]);
  });

  it("Option 2 in a bitmap font (27 px, the one real join of the element pass)", () => {
    const words = [w("①Dt瓰", 100, 80, 33), w("2", 207, 15, 29)];
    expect(clusterOcrWords(words).map((e) => e.text)).toEqual(["①Dt瓰2"]);
  });

  it("a digit before CJK (1-2 項目, 12.5 px at h 25–30)", () => {
    const words = [w("1-2", 100, 30, 25), w("項目", 142.5, 50, 30)];
    expect(mergeNearbyWords(words).map((m) => m.text)).toEqual(["1-2 項目"]);
  });
});
