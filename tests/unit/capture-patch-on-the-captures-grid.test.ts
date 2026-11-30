/**
 * Public #1070, win2 on #1078 — an unchanged window read changed:true at some scales (maximized Chrome at
 * dotByDotMaxDimension 960 → 0.83, 1000 / 1280 → 0.77). The live frame was scaled on another grid than the
 * capture's: a crop one window pixel off, and another resize fit. The capture here is made the way encodeToWebP
 * makes it; every point of an unchanged window must then score like the capture itself.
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

import { pixelsAtPoint } from "../../src/tools/_capture-patch.js";
import { persistCapture, _resetCacheRootForTest } from "../../src/engine/screenshot-cache.js";
import { nativeEngine } from "../../src/engine/native-engine.js";
import * as lb from "../../src/engine/layer-buffer.js";
import * as win32 from "../../src/engine/win32.js";

/** Fine detail, like text: one-pixel columns and four-pixel rows. */
function windowPixels(w: number, h: number): Buffer {
  const b = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3;
    const t = ((x >> 1) + (y >> 2)) % 3 === 0 ? 0 : 230;
    b[i] = t; b[i + 1] = (t + x) % 256; b[i + 2] = t;
  }
  return b;
}

let dir: string;
const saved = process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dt-grid-"));
  process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR = dir;
  _resetCacheRootForTest();
});
afterAll(() => {
  if (saved === undefined) delete process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR; else process.env.DESKTOP_TOUCH_SCREENSHOTS_DIR = saved;
  _resetCacheRootForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!nativeEngine?.computeSsimResidual)("an unchanged window scores 1 on the capture's grid", () => {
  // The sizes win2 measured: a maximized window and a normal one, at the dotByDotMaxDimension values that failed.
  it.each([[1922, 1040, 960], [1922, 1040, 1000], [1922, 1040, 1280], [1920, 1040, 1280], [1100, 800, 550], [1100, 800, 551]])(
    "window %s×%s, dotByDotMaxDimension %s",
    async (W, H, maxDim) => {
      // encodeToWebP: scale = maxDim / longEdge, resize({width, height, withoutEnlargement}).
      const s = maxDim / Math.max(W, H);
      const ow = Math.round(W * s), oh = Math.round(H * s);
      const img = await sharp(windowPixels(W, H), { raw: { width: W, height: H, channels: 3 } })
        .resize({ width: ow, height: oh, withoutEnlargement: true }).webp({ quality: 100 }).toBuffer();
      const { captureId } = persistCapture(img, { mimeType: "image/webp", width: ow, height: oh });
      vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 0, y: 0, width: W, height: H });
      vi.mocked(lb.captureFrame).mockResolvedValue({ rawPixels: windowPixels(W, H), width: W, height: H, channels: 3 } as never);
      const space = { captureId, width: ow, height: oh, origin: { x: 0, y: 0 }, scale: s };
      // 201 at scale 2/3 is 301.5 window pixels: the click's point rounds it (codex on 5cdeb808).
      for (const image of [0.1, 0.5, 0.9].map((f) => ({ x: Math.round(ow * f), y: Math.round(oh * f) })).concat({ x: 201, y: 201 })) {
        const r = await pixelsAtPoint(space as never, image, { dx: 0, dy: 0 }, 1n);
        expect(r, `at ${image.x},${image.y}`).toEqual({ changed: false, similarity: 1 });
      }
    },
  );

  it("codex on 5b2864aa: a scaled region that stops short of the window's edge is cut to its saved size", async () => {
    // A 300×199 region at (101, 51), dotByDotMaxDimension 150: a 150×100 image, from which 300×200 would be guessed.
    const W = 1100, H = 800, crop = { left: 101, top: 51, width: 300, height: 199 };
    const s = 150 / 300;
    const img = await sharp(windowPixels(W, H), { raw: { width: W, height: H, channels: 3 } })
      .extract(crop).resize({ width: 150, height: 100, withoutEnlargement: true }).webp({ quality: 100 }).toBuffer();
    const { captureId } = persistCapture(img, { mimeType: "image/webp", width: 150, height: 100 });
    vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 0, y: 0, width: W, height: H });
    vi.mocked(lb.captureFrame).mockResolvedValue({ rawPixels: windowPixels(W, H), width: W, height: H, channels: 3 } as never);
    const space = { captureId, width: 150, height: 100, origin: { x: 101, y: 51 }, scale: s, cropSize: { width: 300, height: 199 } };
    for (const image of [{ x: 30, y: 30 }, { x: 75, y: 50 }, { x: 120, y: 75 }]) {
      const r = await pixelsAtPoint(space as never, image, { dx: 0, dy: 0 }, 1n);
      expect(r, `at ${image.x},${image.y}`).toEqual({ changed: false, similarity: 1 });
    }
  });

  it("codex on 58da9958: a whole-window capture compares on its saved size after the window grew", async () => {
    // A 300×199 window at scale 0.5 is a 150×100 image; the window is 400×300 now, its top-left content the same.
    const img = await sharp(windowPixels(300, 199), { raw: { width: 300, height: 199, channels: 3 } })
      .resize({ width: 150, height: 100, withoutEnlargement: true }).webp({ quality: 100 }).toBuffer();
    const { captureId } = persistCapture(img, { mimeType: "image/webp", width: 150, height: 100 });
    // The same pattern drawn into the bigger window: windowPixels depends on x and y only.
    vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 0, y: 0, width: 400, height: 300 });
    vi.mocked(lb.captureFrame).mockResolvedValue({ rawPixels: windowPixels(400, 300), width: 400, height: 300, channels: 3 } as never);
    const space = { captureId, width: 150, height: 100, origin: { x: 0, y: 0 }, scale: 0.5, cropSize: { width: 300, height: 199 } };
    for (const image of [{ x: 30, y: 30 }, { x: 75, y: 50 }, { x: 120, y: 75 }]) {
      const r = await pixelsAtPoint(space as never, image, { dx: 0, dy: 0 }, 1n);
      expect(r, `at ${image.x},${image.y}`).toEqual({ changed: false, similarity: 1 });
    }
  });

  it("a window smaller now than what the capture scaled is not compared", async () => {
    const img = await sharp(windowPixels(300, 199), { raw: { width: 300, height: 199, channels: 3 } })
      .resize({ width: 150, height: 100, withoutEnlargement: true }).webp({ quality: 100 }).toBuffer();
    const { captureId } = persistCapture(img, { mimeType: "image/webp", width: 150, height: 100 });
    vi.mocked(win32.getWindowRectByHwnd).mockReturnValue({ x: 0, y: 0, width: 280, height: 199 });
    vi.mocked(lb.captureFrame).mockResolvedValue({ rawPixels: windowPixels(280, 199), width: 280, height: 199, channels: 3 } as never);
    const space = { captureId, width: 150, height: 100, origin: { x: 0, y: 0 }, scale: 0.5, cropSize: { width: 300, height: 199 } };
    expect(await pixelsAtPoint(space as never, { x: 30, y: 30 }, { dx: 0, dy: 0 }, 1n)).toEqual({ unread: "window_smaller" });
  });
});
