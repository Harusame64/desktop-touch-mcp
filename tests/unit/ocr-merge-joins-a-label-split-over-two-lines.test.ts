/**
 * Internal #456: the engine now and then splits one label over two engine lines on one row, and since #1092 the merge
 * joins only within a line, so the halves stayed two words (Wikipedia's language button 「文A 120 個の」|「言語版」).
 * Two lines on one row now join where they almost touch: a gap of at most 0.35 of the shorter height, overlapping
 * vertically by 0.7 of it. Geometry is win2's, in the ×2 frame the click path reads (internal dev/bench-ocr-click
 * c2079ade, dev/ocr-raw-1201, main 07725d46, 96 dpi): the split is 3 px apart at 26 px; every pair #1092 keeps apart
 * (an icon and its label, a word space between two lines) is 16 px or more apart at 23–29 px.
 */
import { describe, it, expect } from "vitest";
import { mergeNearbyWords, clusterOcrWords, type OcrWord } from "../../src/engine/ocr-bridge.js";

const w = (text: string, x: number, y: number, width: number, height: number, line: number): OcrWord =>
  ({ text, bbox: { x, y, width, height }, line });

// 文 Å 120 個 の (line 34) | 言 語 版 (line 35), word boxes as the engine gave them.
const languageButton = [
  w("文", 1742, 375, 25, 27, 34), w("Å", 1760, 379, 22, 33, 34), w("120", 1796, 384, 47, 22, 34),
  w("個", 1851, 382, 26, 26, 34), w("の", 1880, 384, 25, 24, 34),
  w("言", 1908, 383, 25, 25, 35), w("語", 1936, 383, 26, 25, 35), w("版", 1963, 382, 27, 26, 35),
];

describe("a label split over two engine lines on one row is one word again", () => {
  it("Wikipedia's language button reads '120 個の言語版' in the word pass and the element pass", () => {
    expect(mergeNearbyWords(languageButton).map((m) => m.text)).toContain("120 個の言語版");
    expect(clusterOcrWords(languageButton).map((e) => e.text).some((t) => t.endsWith("120 個の言語版"))).toBe(true);
  });

  it("the joined word spans both halves", () => {
    const joined = mergeNearbyWords(languageButton).find((m) => m.text.endsWith("言語版"))!;
    expect(joined.bbox.x).toBe(1796);
    expect(joined.bbox.x + joined.bbox.width).toBe(1963 + 27);
  });

  it("the same two lines half a line apart vertically (one row, overlapping by less than 0.7) stay apart", () => {
    const offset = languageButton.map((x) => (x.line === 35 ? { ...x, bbox: { ...x.bbox, y: x.bbox.y + 12 } } : x));
    expect(mergeNearbyWords(offset).some((m) => m.text.includes("の言"))).toBe(false);
  });

  it("the same two lines one row apart stay apart", () => {
    const lower = languageButton.map((x) => (x.line === 35 ? { ...x, bbox: { ...x.bbox, y: x.bbox.y + 40 } } : x));
    expect(mergeNearbyWords(lower).some((m) => m.text.includes("の言"))).toBe(false);
  });
});

describe("the join in the pipeline's order (/code-review on #1107)", () => {
  it("the element pass still joins the right line's tail to the joined word (言語版 ▼)", () => {
    const words = [...languageButton, w("▼", 2010, 384, 18, 22, 35)];
    const texts = clusterOcrWords(mergeNearbyWords(words)).map((e) => e.text);
    expect(texts.some((t) => t.endsWith("120 個の言語版▼"))).toBe(true);
    expect(texts).not.toContain("▼");
  });

  it("halves whose boxes overlap by a pixel still join", () => {
    const words = [w("個", 1851, 382, 26, 26, 34), w("の", 1880, 384, 25, 24, 34), w("言", 1904, 383, 25, 25, 35), w("語", 1932, 383, 26, 25, 35)];
    expect(mergeNearbyWords(words).map((m) => m.text)).toEqual(["個の言語"]);
  });
});

describe("lines #1092 keeps apart stay apart", () => {
  it("Latin cells on separate engine lines stay apart however close (Size | Date, 4 px at 20 px)", () => {
    const words = [w("Size", 100, 50, 40, 20, 1), w("Date", 144, 50, 40, 20, 2)];
    expect(mergeNearbyWords(words).map((m) => m.text)).toEqual(["Size", "Date"]);
    expect(clusterOcrWords(words).map((e) => e.text)).toEqual(["Size", "Date"]);
  });

  it("Task Manager: 〇 | タスクを終了する, 18 px apart at 23 px", () => {
    const words = [
      w("〇", 1312, 137, 31, 31, 13),
      w("タ", 1361, 143, 15, 23, 15), w("ス", 1379, 145, 17, 21, 15), w("ク", 1398, 144, 14, 22, 15),
      w("を", 1416, 144, 15, 22, 15), w("終", 1434, 144, 22, 22, 15), w("了", 1460, 143, 18, 23, 15),
      w("す", 1482, 144, 17, 22, 15), w("る", 1502, 145, 16, 19, 15),
    ];
    expect(mergeNearbyWords(words).map((m) => m.text)).toEqual(["〇", "タスクを終了する"]);
    expect(clusterOcrWords(words).map((e) => e.text)).toEqual(["〇", "タスクを終了する"]);
  });

  it("Settings: the search icon | 設定の検索, 29 px apart", () => {
    const words = [
      w("Q", 419, 37, 26, 25, 4),
      w("設", 474, 35, 27, 27, 6), w("定", 503, 35, 25, 27, 6), w("の", 531, 37, 21, 25, 6),
      w("検", 554, 35, 26, 27, 6), w("索", 583, 35, 25, 27, 6),
    ];
    expect(clusterOcrWords(words).map((e) => e.text)).toEqual(["Q", "設定の検索"]);
  });

  it("Settings: the update icon | Windows Update, 28 px apart", () => {
    const words = [w("0", 68, 1184, 39, 40, 3), w("Windows", 135, 1196, 115, 21, 18), w("Update", 259, 1196, 89, 27, 18)];
    expect(clusterOcrWords(words).map((e) => e.text)).toEqual(["0", "Windows Update"]);
  });

  it("Notepad: a word space between two engine lines (17 px at 29 px) is not joined in the word pass", () => {
    const words = [w("dog", 600, 200, 50, 29, 2), w("and", 660, 200, 50, 29, 2), w("keeps", 727, 200, 80, 29, 154)];
    expect(mergeNearbyWords(words).map((m) => m.text)).toEqual(["dog and", "keeps"]);
  });
});
