/**
 * Plan item 3 of public #1070 (spike) — the stored image's patch around the clicked pixel is compared with the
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
}));

import { pixelsAtPoint } from "../../src/tools/_capture-patch.js";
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

/** A capture of the window at (100,200), its image `scale` times the window's size, stored as WebP. */
async function captured(scale: number, webpQuality?: number) {
  const iw = Math.round(W * scale), ih = Math.round(H * scale);
  const resized = sharp(windowPixels(W, H), { raw: { width: W, height: H, channels: 3 } }).resize(iw, ih);
  // PNG for the cells about the mapping; WebP at the server's default quality for the one about its artefacts.
  const img = webpQuality ? await resized.webp({ quality: webpQuality }).toBuffer() : await resized.png().toBuffer();
  const { captureId } = persistCapture(img, { mimeType: webpQuality ? "image/webp" : "image/png", width: iw, height: ih });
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
    const r = await pixelsAtPoint(space, { x: ix, y: iy }, { x: 100 + 150, y: 200 + 100 }, 1n);
    expect(r).toMatchObject({ patch: expect.anything() });
    expect((r as { meanSsim: number }).meanSsim).toBeGreaterThan(0.99);
  });

  it("through WebP at the server's default quality, SSIM drops on fine patterns and the coarse difference stays small", async () => {
    const space = await captured(0.5, 60);
    live();
    const same = await pixelsAtPoint(space, { x: 75, y: 50 }, { x: 250, y: 300 }, 1n) as { meanSsim: number; coarseDiff: number };
    live(1);
    const changed = await pixelsAtPoint(space, { x: 75, y: 50 }, { x: 250, y: 300 }, 1n) as { coarseDiff: number };
    expect(same.coarseDiff).toBeLessThan(10);
    expect(changed.coarseDiff).toBeGreaterThan(same.coarseDiff * 3);
  });

  it("changed contents score low", async () => {
    const space = await captured(1);
    live(1);
    const r = await pixelsAtPoint(space, { x: 150, y: 100 }, { x: 250, y: 300 }, 1n);
    expect((r as { meanSsim: number }).meanSsim).toBeLessThan(0.6);
  });

  it("a point off by 8 pixels scores lower than the right one (the mapping is what is measured)", async () => {
    const space = await captured(0.5);
    live();
    const right = await pixelsAtPoint(space, { x: 75, y: 50 }, { x: 250, y: 300 }, 1n) as { meanSsim: number };
    const off = await pixelsAtPoint(space, { x: 75, y: 50 }, { x: 258, y: 300 }, 1n) as { meanSsim: number };
    expect(right.meanSsim).toBeGreaterThan(off.meanSsim + 0.1);
  });

  it("a patch that would fall outside the window is not read", async () => {
    const space = await captured(1);
    live();
    const r = await pixelsAtPoint(space, { x: 150, y: 100 }, { x: 105, y: 300 }, 1n);
    expect(r).toMatchObject({ unread: "patch_outside_window" });
  });
});
