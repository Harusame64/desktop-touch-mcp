/**
 * Internal #454 (win2's real-app round): Settings › Windows Update read a two-row paragraph as "テ能", "た新", "新最"…
 * — one character from each row. The engine gave the two rows as separate lines; mergeLevelWords re-clustered the
 * words by height, comparing each with the previous one, so another column's words at in-between heights chained
 * the rows into one line, and the merge joined them by horizontal gap alone.
 * runOcr now numbers the engine's lines (from the per-line word counts win-ocr.exe sends), and the merge groups by them.
 */
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mergeNearbyWords, ocrWordsToLines, clusterOcrWords, type OcrWord } from "../../src/engine/ocr-bridge.js";

const w = (text: string, x: number, y: number, width: number, height: number, line?: number): OcrWord =>
  ({ text, bbox: { x, y, width, height }, ...(line !== undefined ? { line } : {}) });

// win-ocr's words at window pixels from win2's saved frame (exe output ÷ 1.5): the fewest of the window's 400 that
// still chain the rows. 可能 and っ are the upper row's, テ and 以 the lower's; ト and ッ (navigation column) and オ (a
// third column) sit at the heights in between. The engine's lines as it gave them.
const chained = [
  w("可", 415, 267, 12, 13, 0), w("能", 429, 267, 13, 13, 0), w("っ", 466, 272, 7, 9, 0), w("ト", 84, 276, 7, 13, 1),
  w("ッ", 184, 279, 9, 10, 2), w("オ", 771, 284, 10, 13, 3), w("以", 438, 286, 11, 11, 4), w("テ", 421, 287, 9, 10, 4),
];

describe("mergeNearbyWords merges within the engine's lines", () => {
  it("does not join a character of one row to the other's when another column bridges them", () => {
    const texts = mergeNearbyWords(chained).map((m) => m.text);
    expect(texts).toContain("可能");
    // テ·以 (8 px apart in this cut-down fixture) is past the CJK cap of internal #452; the lower row's own control:
    const lower = mergeNearbyWords([...chained, w("下", 450, 286, 11, 11, 4)]).map((m) => m.text);
    expect(lower).toContain("以下");
    expect(texts.some((t) => /[可能っ]/.test(t) && /[テ以]/.test(t))).toBe(false);
  });

  it("control — without the engine's lines (an older win-ocr.exe) it groups by height as before", () => {
    const noLines = chained.map(({ line: _l, ...rest }) => rest);
    expect(mergeNearbyWords(noLines).map((m) => m.text)).toContain("テ能");
  });

  it("joins a line's punctuation, thin and tall glyphs as before (/code-review on #1092)", () => {
    const row = [
      w("は", 100, 50, 14, 15, 0), w("引", 114, 50, 14, 15, 0), w("、", 128, 60, 6, 5, 0), w("一", 136, 56, 14, 3, 0),
      w("（", 150, 47, 6, 21, 0), w("般", 156, 50, 14, 15, 0),
    ];
    expect(mergeNearbyWords(row).map((m) => m.text)).toEqual(["は引、一（般"]);
  });

  it("returns lines top to bottom though the engine lists one column's lines first (/code-review on #1092)", () => {
    // The engine's line 0 is the content column's lower row, line 1 its upper row, line 2 the nav column.
    const ws = [w("下", 300, 60, 14, 14, 0), w("上", 300, 20, 14, 14, 1), w("左", 20, 22, 14, 14, 2)];
    expect(mergeNearbyWords(ws).map((m) => m.text)).toEqual(["左", "上", "下"]);
    expect(clusterOcrWords(ws).map((e) => [e.id, e.text])).toEqual([[1, "左"], [2, "上"], [3, "下"]]);
  });

  it("does not chain two rows of a paragraph through an in-between column's line when ordering (/code-review on #1092)", () => {
    // Upper A (mid 100), nav X (mid 110, taller), lower B (mid 120): A and X share a row, B does not, so A is before B.
    const ws = [w("A", 421, 93, 14, 14, 0), w("X", 84, 100, 14, 20, 1), w("B", 415, 113, 14, 14, 2)];
    expect(mergeNearbyWords(ws).map((m) => m.text)).toEqual(["X", "A", "B"]);
  });

  it("does not join the SoM element pass across engine lines, even within its gap (internal #456)", () => {
    // An icon line and its label line on one row, 20 px apart: separate elements.
    const ws = [w("物", 20, 100, 14, 14, 0), w("Bluetooth", 54, 100, 80, 14, 1)];
    expect(clusterOcrWords(ws).map((e) => e.text)).toEqual(["物", "Bluetooth"]);
  });

  it("groups the words that have an engine line by it, even when another word has none", () => {
    const ws = [...chained, w("下", 450, 286, 11, 11, 4), w("孤", 600, 400, 14, 14)];
    const texts = mergeNearbyWords(ws).map((m) => m.text);
    expect(texts).toContain("可能");
    expect(texts).toContain("以下");
    expect(texts).toContain("孤");
    expect(texts.some((t) => /[可能っ]/.test(t) && /[テ以]/.test(t))).toBe(false);
  });

  it("ocrWordsToLines (terminal and scroll read) prints the engine's lines (internal #455)", () => {
    const text = ocrWordsToLines(chained);
    expect(text.split("\n")).toContain("可 能 っ");
    expect(text.split("\n")).toContain("テ 以 オ"); // オ, a third column's line, sits on the lower row
    // ト and ッ are separate engine lines at one height: one text line, not two (/code-review on #1092).
    expect(text.split("\n")).toContain("ト ッ");
    const prompt = [w("PS", 0, 0, 20, 14, 0), w("C:\\>", 24, 0, 30, 14, 0), w("12:03", 600, 0, 40, 14, 1), w("next", 0, 20, 30, 14, 2)];
    expect(ocrWordsToLines(prompt)).toBe("PS C:\\> 12:03\nnext");
    const noLines = ocrWordsToLines(chained.map(({ line: _l, ...rest }) => rest));
    expect(noLines.split("\n").some((l) => /[可能]/.test(l) && /[テ以]/.test(l))).toBe(true);
  });

  it("keeps the line on a merged word so a second pass (the SoM element pass) still groups by it", () => {
    const first = mergeNearbyWords(chained);
    expect(first.every((m) => m.line !== undefined)).toBe(true);
    const elements = mergeNearbyWords(first, 35).map((m) => m.text);
    expect(elements.some((t) => /[可能っ]/.test(t) && /[テ以]/.test(t))).toBe(false);
  });
});

// ── runOcr numbers the engine's lines ─────────────────────────────────────────

let exeWords: unknown[] = [];
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: () => true };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter; stderr: EventEmitter; stdin: EventEmitter & { write: () => boolean; end: () => void }; kill: () => void;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), {
        write: () => true,
        end: () => {
          queueMicrotask(() => {
            child.stdout.emit("data", Buffer.from(JSON.stringify({ language: "ja", words: exeWords }), "utf8"));
            child.emit("close", 0);
          });
        },
      });
      child.kill = () => {};
      return child;
    },
  };
});

const { runOcr } = await import("../../src/engine/ocr-bridge.js");
const exe = (text: string, lineWordCount?: number) =>
  ({ text, bbox: { x: 0, y: 0, width: 10, height: 10 }, ...(lineWordCount !== undefined ? { lineWordCount, lineCharCount: 9 } : {}) });

describe("runOcr numbers the engine's lines from win-ocr.exe's word counts", () => {
  it("cuts the words into lines by their counts and drops the counts", async () => {
    exeWords = [exe("可", 2), exe("能", 2), exe("ト", 1), exe("テ", 3), exe("ィ", 3), exe("以", 3)];
    const { words } = await runOcr("", "ja");
    const first = words[0]!.line!;
    expect(words.map((x) => x.line! - first)).toEqual([0, 0, 1, 2, 2, 2]);
    expect(words[0]).not.toHaveProperty("lineWordCount");
    expect(words[0]).not.toHaveProperty("lineCharCount");
  });

  it("numbers lines across reads, so two reads' words never share a line (/code-review on #1092)", async () => {
    exeWords = [exe("可", 2), exe("能", 2)];
    const a = (await runOcr("", "ja")).words;
    const b = (await runOcr("", "ja")).words;
    expect(a[0]!.line).not.toBe(b[0]!.line);
  });

  it("gives no word a line when a count is missing (an older win-ocr.exe)", async () => {
    exeWords = [exe("可"), exe("能")];
    expect((await runOcr("", "ja")).words.map((x) => x.line)).toEqual([undefined, undefined]);
  });

  it("gives no word a line when the counts do not cut the list exactly", async () => {
    exeWords = [exe("可", 2), exe("能", 3), exe("ト", 3)];
    expect((await runOcr("", "ja")).words.every((x) => x.line === undefined)).toBe(true);
    exeWords = [exe("可", 3), exe("能", 3)];
    expect((await runOcr("", "ja")).words.every((x) => x.line === undefined)).toBe(true);
  });
});
