/**
 * Internal #442 (/code-review on #1079): the OCR roads rebuilt each word from `text` and `bbox` when they scaled it,
 * so win-ocr.exe's `lineWordCount` / `lineCharCount` were lost and `calibrateOcrConfidence`'s word-density penalty
 * never fired: a garbled dense line kept the flat 0.7 and never got the "use dotByDot" suggestion.
 * Each road now carries the engine's fields through its scaling.
 */
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";

const rect = { x: 100, y: 200, width: 300, height: 80 };

vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  const data = Buffer.alloc(300 * 80 * 4);
  for (let i = 0; i < 300 * 80; i++) { data[i * 4] = (i * 7) % 256; data[i * 4 + 1] = (i * 3) % 256; data[i * 4 + 3] = 255; }
  return {
    ...actual,
    canCaptureWindowViaWgc: () => false,
    printWindowToBuffer: () => ({ data, width: 300, height: 80 }),
    getWindowRectByHwnd: () => ({ ...rect }),
    getVisibleFrameRectByHwnd: () => null,
    enumWindowsInZOrder: () => [{ hwnd: 1n, title: "Garbled", region: { ...rect }, zOrder: 0, isActive: true, isMinimized: false, isMaximized: false, isOnCurrentDesktop: true }],
    getWindowDpi: () => 96,
    isExcludedWindowHandle: () => false,
    isWindowProcessFrozen: () => false,
  };
});
vi.mock("../../src/engine/nutjs.js", () => ({ screen: {}, Region: class {} }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: () => true };
});

// One word on a line the engine reports as 12 words in 15 characters: density 0.8, so the penalty takes 0.7 to 0.5.
let lineCounts: { lineWordCount?: number; lineCharCount?: number } = { lineWordCount: 12, lineCharCount: 15 };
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
            const out = { language: "en", words: [{ text: "rnvwq", bbox: { x: 60, y: 60, width: 90, height: 30 }, ...lineCounts }] };
            child.stdout.emit("data", Buffer.from(JSON.stringify(out), "utf8"));
            child.emit("close", 0);
          });
        },
      });
      child.kill = () => {};
      return child;
    },
  };
});

const { recognizeWindowByHwnd, ocrWordsToActionable, runSomPipeline } = await import("../../src/engine/ocr-bridge.js");

describe("the OCR roads keep the engine's line counts through their scaling", () => {
  it("recognizeWindowByHwnd: the word keeps them, and the dense line gets the low confidence and the suggestion", async () => {
    lineCounts = { lineWordCount: 12, lineCharCount: 15 };
    const { words, origin } = await recognizeWindowByHwnd(1n, { ...rect }, "en");
    expect(words[0]).toMatchObject({ text: "rnvwq", lineWordCount: 12, lineCharCount: 15 });
    const [el] = ocrWordsToActionable(words, origin);
    expect(el!.confidence).toBe(0.5);
    expect(el!.suggest).toMatch(/dotByDot/);
  });

  it("recognizeWindowByHwnd: control — without the counts the same word stays at 0.7 with no suggestion", async () => {
    lineCounts = {};
    const { words, origin } = await recognizeWindowByHwnd(1n, { ...rect }, "en");
    const [el] = ocrWordsToActionable(words, origin);
    expect(el!.confidence).toBe(0.7);
    expect(el!.suggest).toBeUndefined();
  });

  it("runSomPipeline: the element's confidence takes the penalty", async () => {
    lineCounts = { lineWordCount: 12, lineCharCount: 15 };
    const dense = await runSomPipeline("Garbled", 1n, "en");
    lineCounts = {};
    const plain = await runSomPipeline("Garbled", 1n, "en");
    expect(plain.elements.map((e) => e.confidence)).toEqual([0.7]);
    expect(dense.elements.map((e) => e.confidence)).toEqual([0.5]);
  });
});
