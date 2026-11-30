/**
 * /code-review on #1085: the OCR capture is scaled by `ocrReadScale` (1.5× at 96 dpi), and each side is rounded on
 * its own. On a short window that rounding alone is past the 0.5 % shape check in `capturedFrameRect` (61 × 1.5 =
 * 91.5 → 92), so a WGC frame fell back to the window rect and every word moved by the 7 px border (internal #246).
 * The OCR road checks the frame's shape against the size it was captured at.
 */
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";

const rect = { x: 1191, y: 170, width: 314, height: 68 };
const visible = { x: 1198, y: 170, width: 300, height: 61 };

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
            const out = { language: "ja", words: [{ text: "OK", bbox: { x: 30, y: 30, width: 30, height: 30 } }] };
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

const { recognizeWindowByHwnd } = await import("../../src/engine/ocr-bridge.js");

describe("OCR on a short WGC window", () => {
  it("is placed through the visible frame, not the rect, though the scaled image's shape is rounded", async () => {
    const { words, origin } = await recognizeWindowByHwnd(1n, { ...rect }, "ja");
    expect(origin).toEqual({ x: visible.x, y: visible.y });
    // 1.5×: the image is 450×92; the word's image (30..60, 30..60) maps back to window pixels (20..40, ~19.9..39.8).
    expect(words[0]!.bbox.x).toBe(20);
  });
});
