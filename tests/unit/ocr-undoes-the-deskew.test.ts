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
            child.stdout.emit("data", Buffer.from(exeOutput.value, "utf8"));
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

describe("OCR rects are rotated back by the engine's deskew angle", () => {
  it("a list item left of the centre, read at +1.6°, comes back up onto its ink", () => {
    // win2: 14pt light ListBox, TextAngle +1.6°, clickAt 10 px below the item. In an 800×600 image an item centred
    // at (100, 300) is reported 300·sin(1.6°) ≈ 8.4 px lower; rotating by +1.6° about (400, 300) takes it back.
    const [w] = undoTextAngle([word(70, 298)], 1.6, 800, 600);
    expect(w!.bbox.y + w!.bbox.height / 2).toBeCloseTo(300, 0);
    expect(w!.bbox.x + w!.bbox.width / 2).toBeCloseTo(100, 0);
  });

  it("the other sign moves the other way (dark 9pt read at −1.6°)", () => {
    const [w] = undoTextAngle([word(70, 281.6)], -1.6, 800, 600);
    expect(w!.bbox.y + w!.bbox.height / 2).toBeCloseTo(300, 0);
  });

  it("keeps each rect's size and text, and leaves the centre of the image where it is", () => {
    const [w] = undoTextAngle([word(370, 290)], 2.9, 800, 600);
    expect(w).toEqual({ ...word(370, 290), textAngle: 2.9 });
    const [far] = undoTextAngle([word(700, 500)], 2.9, 800, 600);
    expect(far!.bbox.width).toBe(60);
    expect(far!.bbox.height).toBe(20);
    expect(far!.text).toBe("1-2 alpha");
  });

  it("an angle of 0, or one that is not a number, changes nothing", () => {
    const ws = [word(10, 10)];
    expect(undoTextAngle(ws, 0, 800, 600)).toBe(ws);
    expect(undoTextAngle(ws, Number.NaN, 800, 600)).toBe(ws);
  });

  it("a word in a corner stays inside the image (/code-review on #1079)", () => {
    // 1920×1080 at +1.6°: a title-bar word at (5, 5) would turn to y ≈ −21, above the window's top edge.
    const [top] = undoTextAngle([word(5, 5)], 1.6, 1920, 1080);
    expect(top!.bbox.y).toBe(0);
    expect(top!.bbox.x).toBeGreaterThanOrEqual(0);
    const [bottom] = undoTextAngle([word(1855, 1055)], 1.6, 1920, 1080);
    expect(bottom!.bbox.y).toBe(1080 - 20);
    expect(bottom!.bbox.x).toBeLessThanOrEqual(1920 - 60);
  });

  it("the -0 win-ocr.exe writes for a straight read changes nothing", () => {
    const ws = [word(10, 10)];
    expect(undoTextAngle(ws, -0, 800, 600)).toBe(ws);
  });

  it("text that really is tilted keeps its rows whole: rows are grouped in the engine's frame (/code-review, win2 on #1079)", () => {
    // A scan turned 15°: the engine reads two level rows, 30 px apart, of 40×20 words 50 px apart. Turned back onto
    // the ink, the words of one row step 13 px down per word, past the 0.6·height a row allows.
    const at = (text: string, x: number, y: number) => ({ text, bbox: { x, y, width: 40, height: 20 } });
    const deskewed = [
      at("one", 100, 300), at("two", 150, 300), at("three", 200, 300), at("four", 250, 300), at("five", 300, 300),
      at("uno", 100, 330), at("dos", 150, 330), at("tres", 200, 330), at("cuatro", 250, 330), at("cinco", 300, 330),
    ];
    const turned = undoTextAngle(deskewed, 15, 800, 600);
    expect(turned[1]!.bbox.y - turned[0]!.bbox.y).toBeGreaterThan(12);
    expect(ocrWordsToLines(turned)).toBe("one two three four five\nuno dos tres cuatro cinco");
    const merged = mergeNearbyWords(turned, 12);
    expect(merged.map((w) => w.text.replace(/ /g, ""))).toEqual(["onetwothreefourfive", "unodostrescuatrocinco"]);
    expect(merged.every((w) => w.textAngle === 15)).toBe(true);
  });

  it("runOcr applies the angle win-ocr.exe sends", async () => {
    exeOutput.value = JSON.stringify({ language: "ja", textAngle: 1.6, imageWidth: 800, imageHeight: 600, words: [word(70, 298)] });
    const [w] = await runOcr(PNG, "ja");
    expect(w!.bbox.y + w!.bbox.height / 2).toBeCloseTo(300, 0);
  });

  it("an older win-ocr.exe that sends no angle, or a null one, has its rects passed on as they are", async () => {
    exeOutput.value = JSON.stringify({ language: "ja", words: [word(70, 298)] });
    expect(await runOcr(PNG, "ja")).toEqual([word(70, 298)]);
    exeOutput.value = JSON.stringify({ language: "ja", textAngle: null, imageWidth: 800, imageHeight: 600, words: [word(70, 298)] });
    expect(await runOcr(PNG, "ja")).toEqual([word(70, 298)]);
  });
});
