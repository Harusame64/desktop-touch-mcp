/**
 * Internal #454: each OCR road carries the engine's line (`OcrWord.line`, numbered by runOcr) through its scaling, so
 * the merge groups by the engine's lines. The window holds two rows of a paragraph with another column's words at
 * in-between heights — the shape that read as "テ能" when the roads dropped the line.
 */
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";

const rect = { x: 0, y: 0, width: 900, height: 400 };
// Window pixels of win2's saved Settings frame, and their engine lines (see ocr-merge-keeps-rows-apart.test.ts).
const words: Array<[string, number, number, number, number, number]> = [
  ["可", 415, 267, 12, 13, 0], ["能", 429, 267, 13, 13, 0], ["っ", 466, 272, 7, 9, 0], ["ト", 84, 276, 7, 13, 1],
  ["ッ", 184, 279, 9, 10, 2], ["オ", 771, 284, 10, 13, 3], ["テ", 421, 287, 9, 10, 4], ["以", 438, 286, 11, 11, 4],
];
let imageScale = 1;

vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  const data = Buffer.alloc(900 * 400 * 4, 255);
  return {
    ...actual,
    canCaptureWindowViaWgc: () => false,
    printWindowToBuffer: () => ({ data, width: 900, height: 400 }),
    getWindowRectByHwnd: () => ({ ...rect }),
    getVisibleFrameRectByHwnd: () => null,
    enumWindowsInZOrder: () => [{ hwnd: 1n, title: "Settings", region: { ...rect }, zOrder: 0, isActive: true, isMinimized: false, isMaximized: false, isOnCurrentDesktop: true }],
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
            const count = (line: number) => words.filter((x) => x[5] === line).length;
            const out = {
              language: "ja",
              words: words.map(([text, x, y, width, height, line]) => ({
                text,
                bbox: { x: x * imageScale, y: y * imageScale, width: width * imageScale, height: height * imageScale },
                lineWordCount: count(line), lineCharCount: 2 * count(line) - 1,
              })),
            };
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

const { recognizeWindowByHwnd, runSomPipeline } = await import("../../src/engine/ocr-bridge.js");
const crossesRows = (t: string) => /[可能っ]/.test(t) && /[テ以]/.test(t);

describe("the OCR roads merge within the engine's lines", () => {
  it("recognizeWindowByHwnd (read at 1.5×)", async () => {
    imageScale = 1.5;
    const { words: read } = await recognizeWindowByHwnd(1n, { ...rect }, "ja");
    const texts = read.map((x) => x.text);
    expect(texts).toContain("可能");
    expect(texts.some(crossesRows)).toBe(false);
  });

  it("runSomPipeline (read at 2×), words and elements", async () => {
    imageScale = 2;
    const r = await runSomPipeline("Settings", 1n, "ja");
    expect(r.elements.map((e) => e.text).some(crossesRows)).toBe(false);
    expect((r.spans ?? []).map((s) => s.text).some(crossesRows)).toBe(false);
    // テ and 以 are 8 px apart in the cut-down fixture (the glyphs between them are dropped), past the CJK cap (#452).
    expect(r.elements.map((e) => e.text)).toContain("可能");
  });
});
