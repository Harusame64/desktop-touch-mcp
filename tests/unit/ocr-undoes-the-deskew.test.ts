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

const { runOcr, undoTextAngle } = await import("../../src/engine/ocr-bridge.js");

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
    expect(w).toEqual(word(370, 290));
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
