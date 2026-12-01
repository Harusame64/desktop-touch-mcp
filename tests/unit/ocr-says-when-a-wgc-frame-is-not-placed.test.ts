/**
 * Internal #457: when a WGC frame cannot be placed (its visible frame unreadable, the window moved, or its shape not
 * the capture's), the OCR words are mapped through the window rect and land about 7 px off. win2 measured (x457) that
 * on normal and maximised windows the frame is placed and the words are within 2 px of UIA; the fallback is rare, but
 * it was silent. It is now said: recognizeWindowByHwnd answers frameUnmapped, and screenshot warns.
 */
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";

const rect = { x: 1191, y: 170, width: 314, height: 68 };
const visible = { x: 1198, y: 170, width: 300, height: 61 };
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

const { recognizeWindowByHwnd, FRAME_UNMAPPED_WARNING } = await import("../../src/engine/ocr-bridge.js");

describe("a WGC frame that cannot be placed is said, not silent (internal #457)", () => {
  it("frame placed: no frameUnmapped", async () => {
    frameNow.value = { ...visible };
    const r = await recognizeWindowByHwnd(1n, { ...rect }, "ja");
    expect(r.origin).toEqual({ x: visible.x, y: visible.y });
    expect(r.frameUnmapped).toBeUndefined();
  });

  it("frame unreadable: mapped through the rect, and frameUnmapped says so", async () => {
    frameNow.value = null;
    const r = await recognizeWindowByHwnd(1n, { ...rect }, "ja");
    expect(r.origin).toEqual({ x: rect.x, y: rect.y });
    expect(r.frameUnmapped).toBe(true);
    expect(FRAME_UNMAPPED_WARNING).toContain("about 7 px");
  });
});
