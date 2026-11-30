/**
 * Plan item 3 of public #1070 — is what is under the point now what the capture showed there?
 *
 * A click by captureId lands in the right window and at the right place in it (homing), but the window's contents
 * can have changed since the capture: scrolled, a list reordered, a menu replaced. Then the click presses something
 * the caller never saw (#1070: "2-3" instead of "1-2"). Just before the click, the patch of the stored image around
 * the point is compared with the same patch of the window now, and the reply carries the score
 * (`capture.pixelsAtPoint`). Nothing is refused on it: a hover highlight or an animation also moves pixels, and the
 * caller is the one who knows which change matters.
 *
 * SPIKE: the score's spread for an unchanged window, a hover, and changed contents is what win2 measures before any
 * wording or threshold is chosen. The stored image is lossy (WebP) and may have come from another capture road (WGC,
 * a screen grab) than the live PrintWindow frame.
 */

import sharp from "sharp";
import { readCaptureBytes } from "../engine/screenshot-cache.js";
import { captureFrame } from "../engine/layer-buffer.js";
import { getWindowRectByHwnd } from "../engine/win32.js";
import { nativeEngine } from "../engine/native-engine.js";
import type { CaptureSpace } from "./_capture-space.js";

/** Half the patch's side, in image pixels. */
const HALF = 24;
/** The SSIM kernel's window is 8x8: a smaller patch has nothing to score. */
const MIN_SIDE = 8;

export type PixelsAtPoint =
  | {
      meanSsim: number;
      fractionChanged: number;
      /** Mean absolute difference (0–255) of the two patches in grey, each shrunk to a quarter: blind to WebP's artefacts. */
      coarseDiff: number;
      patch: { width: number; height: number };
      ms: number;
    }
  | { unread: string; ms: number };

/**
 * The stored image's patch around `image` against the window's pixels around `screen` (where the click will land),
 * scaled to the image's size. `window` must be the capture's window; a display capture is not compared.
 */
export async function pixelsAtPoint(
  space: CaptureSpace,
  image: { x: number; y: number },
  screen: { x: number; y: number },
  hwnd: bigint,
): Promise<PixelsAtPoint> {
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  try {
    if (!nativeEngine?.computeSsimResidual) return { unread: "no_ssim", ms: ms() };

    // The stored patch, clamped to the image.
    const left = Math.max(0, Math.round(image.x) - HALF);
    const top = Math.max(0, Math.round(image.y) - HALF);
    const width = Math.min(space.width, Math.round(image.x) + HALF) - left;
    const height = Math.min(space.height, Math.round(image.y) + HALF) - top;
    if (width < MIN_SIDE || height < MIN_SIDE) return { unread: "patch_too_small", ms: ms() };
    const { data } = readCaptureBytes(space.captureId);
    const stored = await sharp(data).extract({ left, top, width, height }).removeAlpha().raw().toBuffer();

    // The same patch of the window now, in window pixels: the point's offset scaled back from image pixels.
    const live = getWindowRectByHwnd(hwnd);
    if (!live) return { unread: "window_rect_unread", ms: ms() };
    const frame = await captureFrame(hwnd, live);
    if (!frame) return { unread: "window_capture_failed", ms: ms() };
    // The window is scaled whole, as the capture was, and the patch cut from it: scaling the cut patch instead
    // resamples it differently from the stored one (0.66 against 0.997 on the same pixels at scale 0.5).
    const s = space.scale;
    const fw = Math.max(1, Math.round(frame.width * s));
    const fh = Math.max(1, Math.round(frame.height * s));
    const wl = Math.round((screen.x - live.x) * s - (image.x - left));
    const wt = Math.round((screen.y - live.y) * s - (image.y - top));
    if (wl < 0 || wt < 0 || wl + width > fw || wt + height > fh) {
      return { unread: "patch_outside_window", ms: ms() };
    }
    let pipeline = sharp(frame.rawPixels, { raw: { width: frame.width, height: frame.height, channels: frame.channels } });
    if (s !== 1) pipeline = sharp(await pipeline.resize(fw, fh, { fit: "fill" }).raw().toBuffer(), { raw: { width: fw, height: fh, channels: frame.channels } });
    const now = await pipeline.extract({ left: wl, top: wt, width, height }).removeAlpha().raw().toBuffer();

    const r = nativeEngine.computeSsimResidual(stored, now, width, height, 3, null);
    const coarseDiff = await coarseDifference(stored, now, width, height);
    return {
      meanSsim: Math.round(r.meanSsim * 1000) / 1000,
      fractionChanged: Math.round(r.fractionChanged * 1000) / 1000,
      coarseDiff: Math.round(coarseDiff * 10) / 10,
      patch: { width, height },
      ms: ms(),
    };
  } catch (e) {
    return { unread: `error: ${(e as Error).message}`.slice(0, 120), ms: ms() };
  }
}

/** Both RGB patches in grey at a quarter of their size; the mean absolute difference of the two. */
async function coarseDifference(a: Buffer, b: Buffer, width: number, height: number): Promise<number> {
  const w = Math.max(1, Math.round(width / 4));
  const h = Math.max(1, Math.round(height / 4));
  const shrink = (buf: Buffer) =>
    sharp(buf, { raw: { width, height, channels: 3 } }).greyscale().resize(w, h, { fit: "fill" }).raw().toBuffer();
  const [ga, gb] = await Promise.all([shrink(a), shrink(b)]);
  let sum = 0;
  for (let i = 0; i < ga.length; i++) sum += Math.abs(ga[i]! - gb[i]!);
  return sum / ga.length;
}
