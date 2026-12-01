/**
 * Internal #443: screenshot(detail:'ocr', region) kept or dropped words by a sub-region built from the window rect,
 * while the words map through the WGC frame (the visible frame, ~7 px inside the rect: internal #246). The image
 * roads crop a sub-region relative to the visible frame; the OCR road now filters by the same origin.
 */
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";

const rect = { x: 0, y: 0, width: 314, height: 68 };
// 7 px in on the left and, for this test, 6 px down from the top, so both axes are checked.
const visible = { x: 7, y: 6, width: 300, height: 61 };

vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  const data = Buffer.alloc(300 * 61 * 4);
  for (let i = 0; i < 300 * 61; i++) { data[i * 4] = (i * 7) % 256; data[i * 4 + 1] = (i * 3) % 256; data[i * 4 + 3] = 255; }
  return {
    ...actual,
    canCaptureWindowViaWgc: () => true,
    captureWindowWgc: async () => ({ data, width: 300, height: 61 }),
    getWindowRectByHwnd: () => ({ ...rect }),
    getVisibleFrameRectByHwnd: () => ({ ...visible }),
    getWindowRenderState: () => ({ minimized: false }),
    getWindowDpi: () => 96,
    isExcludedWindowHandle: () => false,
    isWindowProcessFrozen: () => false,
    enumWindowsInZOrder: () => [{ hwnd: 1n, title: "Toolbar", region: { ...rect }, zOrder: 0, isActive: true, isMinimized: false, isMaximized: false, isOnCurrentDesktop: true }],
  };
});
vi.mock("../../src/engine/nutjs.js", () => ({ screen: {}, Region: class {}, getWindows: async () => [] }));
vi.mock("../../src/tools/_resolve-window.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/_resolve-window.js")>();
  return { ...actual, resolveWindowTarget: async () => ({ hwnd: 1n, title: "Toolbar", warnings: [] }) };
});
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
            // At 1.5×: image x 21..30 → screen 21..27 (frame x 7 + 14..20), centre x 24; image y 30..45 → screen 26..36
            // (frame y 6 + 20..30), centre y 31.
            const out = { language: "ja", words: [{ text: "OK", bbox: { x: 21, y: 30, width: 9, height: 15 }, lineWordCount: 1, lineCharCount: 2 }] };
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

const { screenshotOcrHandler } = await import("../../src/tools/screenshot.js");
const wordsOf = async (region: { x: number; y: number; width: number; height: number }) => {
  const r = await screenshotOcrHandler({ windowTitle: "Toolbar", hwnd: "1", language: "ja", region });
  const text = r.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
  return (JSON.parse(text) as { words: Array<{ text: string; clickAt: { x: number; y: number } }> }).words;
};

describe("screenshot(detail:'ocr') sub-region on a WGC window", () => {
  it("keeps a word inside the sub-region measured from the visible frame", async () => {
    // Frame-relative 0..20 → screen 7..27: the word's centre (24) is inside. From the rect it would be 0..20: outside.
    const words = await wordsOf({ x: 0, y: 0, width: 20, height: 55 });
    expect(words.map((w) => w.text)).toEqual(["OK"]);
    expect(words[0]!.clickAt.x).toBe(24);
  });

  it("on the y axis too: kept by a band measured from the frame's top, dropped by one that only the rect's would hold", async () => {
    // Frame-relative 20..30 → screen 26..36: the centre (31) is inside. From the rect (20..30) it would be outside.
    expect((await wordsOf({ x: 0, y: 20, width: 300, height: 10 })).map((w) => w.text)).toEqual(["OK"]);
    // Frame-relative 26..40 → screen 32..46: outside. From the rect (26..40) it would be inside.
    expect(await wordsOf({ x: 0, y: 26, width: 300, height: 14 })).toEqual([]);
  });

  it("drops a word outside it", async () => {
    // Frame-relative 20..40 → screen 27..47: the centre (24) is outside. From the rect (20..40) it would be inside.
    expect(await wordsOf({ x: 20, y: 0, width: 20, height: 55 })).toEqual([]);
  });
});
