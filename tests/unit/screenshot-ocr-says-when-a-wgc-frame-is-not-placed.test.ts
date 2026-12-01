/**
 * Internal #457 on the screenshot(detail:'ocr') road: see ocr-says-when-a-wgc-frame-is-not-placed.test.ts.
 */
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";

const rect = { x: 0, y: 0, width: 314, height: 68 };
// 7 px in on the left and, for this test, 6 px down from the top, so both axes are checked.
const visible = { x: 7, y: 6, width: 300, height: 61 };
const frameNow = vi.hoisted(() => ({ value: null as null | { x: number; y: number; width: number; height: number } }));

vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  const data = Buffer.alloc(300 * 61 * 4);
  for (let i = 0; i < 300 * 61; i++) { data[i * 4] = (i * 7) % 256; data[i * 4 + 1] = (i * 3) % 256; data[i * 4 + 3] = 255; }
  return {
    ...actual,
    canCaptureWindowViaWgc: () => true,
    captureWindowWgc: async () => ({ data, width: 300, height: 61 }),
    getWindowRectByHwnd: () => ({ ...rect }),
    getVisibleFrameRectByHwnd: () => frameNow.value,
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
const { FRAME_UNMAPPED_WARNING: WARN } = await import("../../src/engine/ocr-bridge.js");
const replyOf = async () => {
  const r = await screenshotOcrHandler({ windowTitle: "Toolbar", hwnd: "1", language: "ja" });
  const text = r.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
  return JSON.parse(text) as { hints?: { warnings?: string[] } };
};

describe("screenshot(detail:'ocr') says when a WGC frame was not placed (internal #457)", () => {
  it("frame placed: no warning", async () => {
    frameNow.value = { ...visible };
    expect((await replyOf()).hints?.warnings ?? []).not.toContain(WARN);
  });

  it("frame unreadable: the warning", async () => {
    frameNow.value = null;
    expect((await replyOf()).hints?.warnings ?? []).toContain(WARN);
  });
});
