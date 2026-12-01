import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";

// Public #1070 spike (win2): Windows.Media.Ocr deskews before it reads and gives word rects in the deskewed image.
// win-ocr.exe now sends the angle and the image size; runOcr rotates each rect's centre back by +textAngle.

const { exeOutput } = vi.hoisted(() => ({ exeOutput: { value: "" } }));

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
            // Sent in 7-byte chunks, so multibyte characters are split across them, as on a real pipe.
            const bytes = Buffer.from(exeOutput.value, "utf8");
            for (let i = 0; i < bytes.length; i += 7) child.stdout.emit("data", bytes.subarray(i, i + 7));
            child.emit("close", 0);
          });
        },
      });
      child.kill = () => {};
      return child;
    },
  };
});

const { runOcr, undoTextAngle, mergeNearbyWords, ocrWordsToLines } = await import("../../src/engine/ocr-bridge.js");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");

const word = (x: number, y: number, width = 60, height = 20) => ({ text: "1-2 alpha", bbox: { x, y, width, height } });

const ID = { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 };
const at = (deg: number, w = 800, h = 600) => ({ textAngle: deg, imageWidth: w, imageHeight: h });
const mid = (w: { bbox: { x: number; y: number; width: number; height: number } }) =>
  ({ x: w.bbox.x + w.bbox.width / 2, y: w.bbox.y + w.bbox.height / 2 });

describe("OCR rects are rotated back by the engine's deskew angle", () => {
  it("a list item left of the centre, read at +1.6°, comes back up onto its ink", () => {
    // win2: 14pt light ListBox, TextAngle +1.6°, clickAt 10 px below the item. In an 800×600 image an item centred
    // at (100, 300) is reported 300·sin(1.6°) ≈ 8.4 px lower; rotating by +1.6° about (400, 300) takes it back.
    const [w] = undoTextAngle([word(70, 298)], at(1.6), ID);
    expect(mid(w!).y).toBeCloseTo(300, 0);
    expect(mid(w!).x).toBeCloseTo(100, 0);
  });

  it("the other sign moves the other way (dark 9pt read at −1.6°)", () => {
    const [w] = undoTextAngle([word(70, 281.6)], at(-1.6), ID);
    expect(mid(w!).y).toBeCloseTo(300, 0);
  });

  it("keeps each rect's size and text, and leaves the centre of the image where it is", () => {
    const [w] = undoTextAngle([word(370, 290)], at(2.9), ID);
    expect(w).toEqual({ ...word(370, 290), rowAngle: expect.closeTo(2.9, 9) });
    const [far] = undoTextAngle([word(700, 500)], at(2.9), ID);
    expect(far!.bbox.width).toBe(60);
    expect(far!.bbox.height).toBe(20);
    expect(far!.text).toBe("1-2 alpha");
  });

  it("no deskew, an angle of 0 or -0 (a straight read), or one that is not a number, changes nothing", () => {
    const ws = [word(10, 10)];
    expect(undoTextAngle(ws, undefined, ID)).toBe(ws);
    expect(undoTextAngle(ws, at(0), ID)).toBe(ws);
    expect(undoTextAngle(ws, at(-0), ID)).toBe(ws);
    expect(undoTextAngle(ws, at(Number.NaN), ID)).toBe(ws);
  });

  it("works on scaled and shifted words: the turn happens in the image, the result is mapped out again", () => {
    // The same word, read in a 400×300 image and mapped ×2 and shifted by (100, 50), lands where the 800×600 read
    // lands, shifted.
    const [ref] = undoTextAngle([word(70, 298)], at(1.6), ID);
    const [w] = undoTextAngle([word(100 + 2 * 35 + 30 - 60 / 2, 50 + 2 * 149 + 10 - 20 / 2)], at(1.6, 400, 300),
      { scaleX: 2, scaleY: 2, offsetX: 100, offsetY: 50 });
    expect(mid(w!).x).toBeCloseTo(100 + mid(ref!).x, 0);
    expect(mid(w!).y).toBeCloseTo(50 + mid(ref!).y, 0);
  });

  it("a scale that differs by axis gives the row angle in the words' own coordinates (/code-review on #1079)", () => {
    const [w] = undoTextAngle([word(70, 298)], at(10), { scaleX: 2, scaleY: 1, offsetX: 0, offsetY: 0 });
    expect(Math.tan((w!.rowAngle! * Math.PI) / 180)).toBeCloseTo(Math.tan((10 * Math.PI) / 180) / 2, 9);
  });

  it("every word gets the same rigid turn, near the edge too: nothing is clamped (/code-review on #1079)", () => {
    // A clamp moved one word off its row-mates, and the later passes that turn words level split it off. Two words
    // of one engine row at the bottom-left of a 1920×1080 read at 10°: turned level again, they share a row.
    const turned = undoTextAngle([word(0, 1060), word(100, 1060)], at(10, 1920, 1080), ID);
    expect(mid(turned[0]!).x).toBeLessThan(0);
    expect(ocrWordsToLines(turned)).toBe("1-2 alpha 1-2 alpha");
  });

  it("text that really is tilted keeps its rows whole: merged in the engine's frame, then turned (/code-review, win2 on #1079)", () => {
    // A scan turned 15°: the engine reads two level rows, 30 px apart, of 40×20 words 50 px apart. Turned back onto
    // the ink, the words of one row step 13 px down per word, past the 0.6·height a row allows; merged after the
    // turn, a row becomes one 72 px tall rect that swallows the next.
    const w40 = (text: string, x: number, y: number) => ({ text, bbox: { x, y, width: 40, height: 20 } });
    const deskewed = [
      w40("one", 100, 300), w40("two", 150, 300), w40("three", 200, 300), w40("four", 250, 300), w40("five", 300, 300),
      w40("uno", 100, 330), w40("dos", 150, 330), w40("tres", 200, 330), w40("cuatro", 250, 330), w40("cinco", 300, 330),
      w40("lejos", 600, 300),
    ];
    const merged = undoTextAngle(mergeNearbyWords(deskewed, 12), at(15), ID);
    expect(merged.map((w) => w.text)).toEqual(["one two three four five", "lejos", "uno dos tres cuatro cinco"]);
    expect(merged.every((w) => w.bbox.height === 20)).toBe(true);
    // The far word of the first row sits ~80 px below its row-mates on the ink; the rows are still told apart.
    expect(mid(merged[1]!).y - mid(merged[0]!).y).toBeGreaterThan(30);
    expect(ocrWordsToLines(merged)).toBe("one two three four five lejos\nuno dos tres cuatro cinco");
    // A second merge over the turned rects (the SoM element pass) keeps the rows apart too.
    expect(mergeNearbyWords(merged, 35).every((w) => w.bbox.height === 20)).toBe(true);
    expect(mergeNearbyWords(merged, 35).map((w) => w.text)).toEqual(["one two three four five", "lejos", "uno dos tres cuatro cinco"]);
  });

  it("the SoM element pass joins turned words in the engine's frame: one row's box stays one row tall (/code-review on #1079)", () => {
    // 15°: stage-1 spans "Save" and "As" 20 px apart in the engine's frame, and a row below 30 px down. Joined as
    // they lie on the ink, "Save As" would be ~36 px tall and reach into the row below.
    const w = (text: string, x: number, y: number, width: number) => ({ text, bbox: { x, y, width, height: 20 } });
    const spans = undoTextAngle([w("Save", 100, 300, 40), w("As", 160, 300, 20), w("below", 100, 330, 80)], at(15), ID);
    const elements = mergeNearbyWords(spans, 35);
    expect(elements.map((e) => e.text)).toEqual(["Save As", "below"]);
    expect(elements[0]!.bbox.height).toBe(20);
    expect(elements[0]!.bbox.width).toBe(80);
    // Its centre is the turned centre of the joined span: the engine's (140, 310) turned about the image's centre.
    const [ref] = undoTextAngle([w("x", 100, 300, 80)], at(15), ID);
    expect(Math.abs(mid(elements[0]!).x - mid(ref!).x)).toBeLessThanOrEqual(1);
    expect(Math.abs(mid(elements[0]!).y - mid(ref!).y)).toBeLessThanOrEqual(1);
    expect(elements[0]!.rowAngle).toBeCloseTo(15, 9);
  });

  it("words that do not all share one row angle are merged as they lie", () => {
    // One turned word beside one that was never turned: there is no one frame to level, so neither is moved.
    const [turned] = undoTextAngle([word(100, 300)], at(15), ID);
    const plain = { text: "plain", bbox: { x: 400, y: 100, width: 60, height: 20 } };
    const out = mergeNearbyWords([turned!, plain], 12);
    expect(out).toContainEqual(plain);
    expect(out.find((w) => w.text === "1-2 alpha")!.bbox).toEqual(turned!.bbox);
    // Two turned words that merge in that pass keep their shared angle (/code-review on #1079).
    const pair = undoTextAngle([word(100, 300), word(165, 300)], at(3), ID);
    const joined = mergeNearbyWords([...pair, plain], 12).find((w) => w.text.startsWith("1-2 alpha"));
    expect(joined!.text.replace(/ /g, "")).toBe("1-2alpha1-2alpha");
    expect(joined!.rowAngle).toBeCloseTo(3, 9);
  });

  it("runOcr gives the engine's rects as they are, with the deskew beside them", async () => {
    exeOutput.value = JSON.stringify({ language: "ja", textAngle: 1.6, imageWidth: 800, imageHeight: 600, words: [word(70, 298)] });
    const read = await runOcr(PNG, "ja");
    expect(read.words).toEqual([word(70, 298)]);
    expect(read.deskew).toEqual(at(1.6));
  });

  it("the deskew is a field beside the words, so a copy of the words cannot drop it (internal #444)", async () => {
    exeOutput.value = JSON.stringify({ language: "ja", textAngle: 1.6, imageWidth: 800, imageHeight: 600, words: [word(70, 298)] });
    const read = await runOcr(PNG, "ja");
    expect(Array.isArray(read)).toBe(false);
    expect(Object.keys(read).sort()).toEqual(["deskew", "words"]);
  });

  it("an image size that is not a positive number gives no deskew (/code-review on #1079)", async () => {
    for (const size of [{ imageWidth: 0, imageHeight: 600 }, { imageWidth: 800, imageHeight: -1 }]) {
      exeOutput.value = JSON.stringify({ language: "ja", textAngle: 1.6, ...size, words: [word(70, 298)] });
      expect((await runOcr(PNG, "ja")).deskew).toBeUndefined();
    }
  });

  it("Japanese text split across pipe chunks comes back whole (/code-review on #1085)", async () => {
    exeOutput.value = JSON.stringify({ language: "ja", words: [{ text: "ファイル 保存", bbox: { x: 1, y: 2, width: 3, height: 4 } }] });
    expect((await runOcr(PNG, "ja")).words[0]!.text).toBe("ファイル 保存");
  });

  it("an older win-ocr.exe that sends no angle, a null one, or -0 gives no deskew", async () => {
    for (const extra of [{}, { textAngle: null, imageWidth: 800, imageHeight: 600 }, { textAngle: -0, imageWidth: 800, imageHeight: 600 }]) {
      // JSON.stringify writes -0 as 0; win-ocr.exe writes the literal -0 (win2), so it goes in as text.
      exeOutput.value = JSON.stringify({ language: "ja", ...extra, words: [word(70, 298)] }).replace('"textAngle":0', '"textAngle":-0');
      const read = await runOcr(PNG, "ja");
      expect(read.words).toEqual([word(70, 298)]);
      expect(read.deskew).toBeUndefined();
    }
  });
});
