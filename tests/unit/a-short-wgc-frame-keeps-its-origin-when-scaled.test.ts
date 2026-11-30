/**
 * Internal #447 (/code-review on #1085): the dot-by-dot roads check a WGC frame's shape on the size before scaling.
 * Scaling rounds each side on its own, so a short wide window scaled down was past the 0.5 % shape check in
 * `capturedFrameRect` (1900×61 at 768 px → 768×25, shape ≈ 1.014) and the reply said it had no screen origin.
 */
import { describe, it, expect, vi } from "vitest";

const rect = { x: 93, y: 400, width: 1914, height: 68 };
const visible = { x: 100, y: 400, width: 1900, height: 61 };

vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  const data = Buffer.alloc(1900 * 61 * 4);
  for (let i = 0; i < 1900 * 61; i++) { data[i * 4] = (i * 7) % 256; data[i * 4 + 1] = (i * 3) % 256; data[i * 4 + 3] = 255; }
  return {
    ...actual,
    canCaptureWindowViaWgc: () => true,
    captureWindowWgc: async () => ({ data, width: 1900, height: 61 }),
    getWindowRectByHwnd: () => ({ ...rect }),
    getVisibleFrameRectByHwnd: () => ({ ...visible }),
    getWindowRenderState: () => ({ minimized: false }),
    getWindowDpi: () => 96,
    isExcludedWindowHandle: () => false,
    isWindowProcessFrozen: () => false,
    getWindowProcessId: () => 1234,
    getProcessIdentityByPid: () => ({ pid: 1234, processName: "ruffle", processStartTimeMs: 100 }),
    enumWindowsInZOrder: () => [{ hwnd: 1n, title: "Toolbar", region: { ...rect }, zOrder: 0, isActive: true, isMinimized: false, isMaximized: false, isOnCurrentDesktop: true }],
  };
});
vi.mock("../../src/engine/nutjs.js", () => ({ screen: {}, Region: class {}, getWindows: async () => [] }));
vi.mock("../../src/tools/_resolve-window.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/_resolve-window.js")>();
  return { ...actual, resolveWindowTarget: async () => ({ hwnd: 1n, title: "Toolbar", warnings: [] }) };
});

// The foreground road's WGC rescue (PrintWindow came back black): the frame as the encoder answers it, scaled.
vi.mock("../../src/engine/image.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/image.js")>();
  return {
    ...actual,
    captureWindowWithFallback: async () => ({
      base64: Buffer.from("x").toString("base64"), width: 768, height: 25, mimeType: "image/webp" as const,
      scale: 768 / 1900, sourceSize: { width: 1900, height: 61 }, source: "wgc" as const,
      fallbackReason: "printwindow-all-black" as const, captureBlocked: false,
    }),
  };
});

const { screenshotBgHandler, screenshotHandler } = await import("../../src/tools/screenshot.js");

describe("a short WGC window captured dot-by-dot and scaled down", () => {
  it("keeps the visible frame's origin on the background road", async () => {
    const r = await screenshotBgHandler({
      windowTitle: "Toolbar", hwnd: "1", maxDimension: 1280, dotByDot: true, dotByDotMaxDimension: 768,
      grayscale: false, webpQuality: 60, fullContent: true,
    });
    const text = r.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
    expect(text).toContain("768x25");
    expect(text).not.toContain("no screen origin");
    expect(text).toContain("origin: (100, 400)");
  });

  it("keeps the visible frame's origin on the foreground road's WGC rescue", async () => {
    const r = await screenshotHandler({
      windowTitle: "Toolbar", hwnd: "1", maxDimension: 1280, dotByDot: true, dotByDotMaxDimension: 768,
      grayscale: false, webpQuality: 60, diffMode: false, detail: "image", confirmImage: false,
      ocrFallback: "never", preprocessPolicy: "auto", preprocessAdaptive: false,
    });
    const text = r.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
    expect(text).not.toContain("no screen origin");
    expect(text).toContain("origin: (100, 400)");
  });
});
