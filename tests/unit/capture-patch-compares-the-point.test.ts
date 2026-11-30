/**
 * Public #1070 — the stored image's patch around the clicked pixel is compared with the
 * window's pixels where the click lands. Real sharp and the real SSIM kernel; the window's frame is mocked.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

vi.mock("../../src/engine/layer-buffer.js", () => ({ captureFrame: vi.fn() }));
vi.mock(import("../../src/engine/win32.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  getWindowRectByHwnd: vi.fn(),
  getVisibleFrameRectByHwnd: vi.fn(),
}));

import { pixelsAtPoint, CHANGED_BELOW } from "../../src/tools/_capture-patch.js";
import { persistCapture, _resetCacheRootForTest } from "../../src/engine/screenshot-cache.js";
import { nativeEngine } from "../../src/engine/native-engine.js";
import * as lb from "../../src/engine/layer-buffer.js";
import * as win32 from "../../src/engine/win32.js";

const W = 400, H = 300;
/** A window's pixels: a gradient with blocks, so a shifted or changed patch scores low. */
function windowPixels(w: number, h: number, variant = 0): Buffer {
  const b = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3;
    const block = ((Math.floor(x / 16) + Math.floor(y / 16) + variant) % 2) * 120;
    b[i] = (x * 255 / w + block) % 256; b[i + 1] = (y * 255 / h) | 0; b[i + 2] = block;
  }
  return b;
}

function saturated(w: number, h: number): Buffer {
  const hues = [[255, 0, 0], [0, 200, 0], [0, 0, 255], [255, 220, 0]];
  const b = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const c = hues[(Math.floor(x / 6) + Math.floor(y / 6)) % 4]!;
    b.set(c, (y * w + x) * 3);
  }
  return b;
}

let dir: string;
const saved = process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dt-patch-"));
  process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR = dir;
  _resetCacheRootForTest();
});
afterAll(() => {
  if (saved === undefined) delete process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR; else process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR = saved;
  _resetCacheRootForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A capture of the window at (100,200), its image `scale` times the window's size, stored as PNG. */
async function captured(scale: number) {
  const iw = Math.round(W * scale), ih = Math.round(H * scale);
  const img = await sharp(windowPixels(W, H), { raw: { width: W, height: H, channels: 3 } }).resize(iw, ih).png().toBuffer();
  const { captureId } = persistCapture(img, { mimeType: "image/png", width: iw, height: ih });
  return { captureId, width: iw, height: ih, origin: { x: 100, y: 200 }, scale };
}

const live = (variant = 0) => {
  vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 100, y: 200, width: W, height: H });
  vi.mocked(lb.captureFrame).mockResolvedValue({ rawPixels: windowPixels(W, H, variant), width: W, height: H, channels: 3 } as never);
};

describe.skipIf(!nativeEngine?.computeSsimResidual)("pixelsAtPoint", () => {
  it.each([1, 0.5])("an unchanged window scores near 1 (scale %s)", async (scale) => {
    const space = await captured(scale);
    live();
    const ix = 150 * scale, iy = 100 * scale;
    const r = await pixelsAtPoint(space, { x: ix, y: iy }, { dx: 0, dy: 0 }, 1n) as { changed: boolean; similarity: number };
    expect(r.changed).toBe(false);
    expect(r.similarity).toBeGreaterThan(0.99);
  });

  it.each([1, 0.5])("changed contents score low and read as changed (scale %s)", async (scale) => {
    const space = await captured(scale);
    live(1);
    const r = await pixelsAtPoint(space, { x: 150 * scale, y: 100 * scale }, { dx: 0, dy: 0 }, 1n) as { changed: boolean; similarity: number };
    expect(r.changed).toBe(true);
    expect(r.similarity).toBeLessThan(CHANGED_BELOW);
  });

  it("a point off by 8 pixels scores lower than the right one (the mapping is what is measured)", async () => {
    const space = await captured(0.5);
    live();
    const right = await pixelsAtPoint(space, { x: 75, y: 50 }, { dx: 0, dy: 0 }, 1n) as { similarity: number };
    const off = await pixelsAtPoint(space, { x: 75, y: 50 }, { dx: 8, dy: 0 }, 1n) as { similarity: number };
    expect(right.similarity).toBeGreaterThan(off.similarity + 0.1);
  });

  it("a Set-of-Marks capture is not compared: its pixels carry the drawn marks (public #1070)", async () => {
    const space = await captured(1);
    live();
    expect(await pixelsAtPoint({ ...space, marks: [{ id: 1, x: 75, y: 50 }] }, { x: 75, y: 50 }, { dx: 0, dy: 0 }, 1n)).toEqual({ unread: "annotated" });
  });

  it("a patch that would fall outside the window is not read", async () => {
    const space = await captured(1);
    live();
    const r = await pixelsAtPoint(space, { x: 150, y: 100 }, { dx: -145, dy: 0 }, 1n);
    expect(r).toMatchObject({ unread: "patch_outside_window" });
  });

  it.each(["png", "webp"] as const)("a capture saved as grayscale (%s) is compared with the window in grey", async (format) => {
    // WebP's decode leaves some grey pixels with G one off R: the flag saved with the capture decides, not the pixels.
    // Saturated blocks (red, green, blue, yellow): their grey and the kernel's luma of the colour differ most.
    const colour = saturated(W, H);
    const grey = sharp(colour, { raw: { width: W, height: H, channels: 3 } }).grayscale();
    const img = format === "png" ? await grey.png().toBuffer() : await grey.webp({ quality: 60 }).toBuffer();
    const { captureId } = persistCapture(img, { mimeType: `image/${format}`, width: W, height: H });
    vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 100, y: 200, width: W, height: H });
    vi.mocked(lb.captureFrame).mockResolvedValue({ rawPixels: colour, width: W, height: H, channels: 3 } as never);
    const r = await pixelsAtPoint({ captureId, width: W, height: H, origin: { x: 100, y: 200 }, scale: 1, grayscale: true } as never,
      { x: 150, y: 100 }, { dx: 0, dy: 0 }, 1n) as { changed: boolean; similarity: number };
    expect(r.changed).toBe(false);
    expect(r.similarity).toBeGreaterThan(0.95);
  });

  it("a scaled capture whose corner falls outside the frame now is not compared", async () => {
    const space = await captured(0.5);
    live();
    // homing:false after the window moved right by 7: the capture's (0, 0) is 7 px left of the frame.
    vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 107, y: 200, width: W, height: H });
    const r = await pixelsAtPoint(space as never, { x: 75, y: 50 }, { dx: 0, dy: 0 }, 1n);
    expect(r).toEqual({ unread: "patch_outside_window" });
  });

  it("a region capture at scale 0.5 is cut and scaled on the capture's own grid", async () => {
    // The capture: the window's (101, 51, 200, 150) cropped, then halved.
    const crop = { left: 101, top: 51, width: 200, height: 150 };
    const img = await sharp(windowPixels(W, H), { raw: { width: W, height: H, channels: 3 } })
      .extract(crop).resize(100, 75).png().toBuffer();
    const { captureId } = persistCapture(img, { mimeType: "image/png", width: 100, height: 75 });
    live();
    // Image (50, 40) is window (101 + 100, 51 + 80), screen (100 + 201, 200 + 131).
    const r = await pixelsAtPoint({ captureId, width: 100, height: 75, origin: { x: 201, y: 251 }, scale: 0.5 } as never,
      { x: 50, y: 40 }, { dx: 0, dy: 0 }, 1n) as { changed: boolean; similarity: number };
    expect(r).toEqual({ changed: false, similarity: 1 });
  });

  it("a WGC frame is placed from the visible frame's corner, not the window rectangle's", async () => {
    // The visible frame is the rectangle less a 7 px border on the left, right and bottom.
    const FW = W - 14, FH = H - 7;
    const img = await sharp(windowPixels(FW, FH), { raw: { width: FW, height: FH, channels: 3 } }).png().toBuffer();
    const { captureId } = persistCapture(img, { mimeType: "image/png", width: FW, height: FH });
    vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 100, y: 200, width: W, height: H });
    vi.mocked(win32.getVisibleFrameRectByHwnd).mockReturnValue({ x: 107, y: 200, width: FW, height: FH });
    vi.mocked(lb.captureFrame).mockResolvedValue({ rawPixels: windowPixels(FW, FH), width: FW, height: FH, channels: 3, source: "wgc" } as never);
    const r = await pixelsAtPoint({ captureId, width: FW, height: FH, origin: { x: 107, y: 200 }, scale: 1 } as never,
      { x: 150, y: 100 }, { dx: 0, dy: 0 }, 1n) as { changed: boolean; similarity: number };
    expect(r).toEqual({ changed: false, similarity: 1 });
  });

  it("changed is decided on the similarity the reply shows", async () => {
    const space = await captured(1);
    live(1);
    const r = await pixelsAtPoint(space as never, { x: 150, y: 100 }, { dx: 0, dy: 0 }, 1n);
    expect(r).toHaveProperty("changed");
    const { changed, similarity } = r as { changed: boolean; similarity: number };
    expect(changed).toBe(similarity < CHANGED_BELOW);
  });

  it("a four-channel frame whose fourth byte is 0 is compared on its colour, also when scaled", async () => {
    const space = await captured(0.5);
    const rgb = windowPixels(W, H);
    const rgba = Buffer.alloc(W * H * 4);
    for (let i = 0; i < W * H; i++) rgb.copy(rgba, i * 4, i * 3, i * 3 + 3);
    vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 100, y: 200, width: W, height: H });
    vi.mocked(lb.captureFrame).mockResolvedValue({ rawPixels: rgba, width: W, height: H, channels: 4 } as never);
    const r = await pixelsAtPoint(space as never, { x: 75, y: 50 }, { dx: 0, dy: 0 }, 1n) as { changed: boolean };
    expect(r.changed).toBe(false);
  });

  it("a screen grab (the fallback when PrintWindow and WGC fail) is not compared as the window's pixels", async () => {
    const space = await captured(1);
    vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 100, y: 200, width: W, height: H });
    vi.mocked(lb.captureFrame).mockResolvedValue({ rawPixels: windowPixels(W, H), width: W, height: H, channels: 3, source: "bitblt-fallback" } as never);
    const r = await pixelsAtPoint(space as never, { x: 150, y: 100 }, { dx: 0, dy: 0 }, 1n);
    expect(r).toEqual({ unread: "window_capture_failed" });
  });
});
