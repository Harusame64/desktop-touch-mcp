/**
 * Public #1070 — is what is under the point now what the capture showed there?
 *
 * A click by captureId lands in the right window and at the right place in it (homing), but the window's contents
 * can have changed since the capture: scrolled, a list reordered, a label replaced. Then the click presses something
 * the caller never saw (#1070: "2-3" instead of "1-2"). Just before the click, the patch of the stored image around
 * the point is compared with the same patch of the window now, and the reply says whether it changed
 * (`capture.atPoint`). Nothing is refused on it: an animation also moves pixels, and the caller is the one who knows
 * which change matters.
 *
 * Measured on win2 (Notepad, a WinForms list, Chrome; window and background captures; scale 1 and 0.5): unchanged
 * points scored 0.947–0.996, changed contents (scrolled by one item, renamed, swapped) 0.537–0.762.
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
/** Below this mean SSIM the point reads as changed: halfway between the measured unchanged and changed reads. */
export const CHANGED_BELOW = 0.85;

export type PixelsAtPoint =
  | { changed: boolean; similarity: number }
  | { unread: "no_ssim" | "patch_too_small" | "window_rect_unread" | "window_capture_failed" | "patch_outside_window" | "error" };

/**
 * The stored image's patch around `image` against the window's pixels around `screen` (where the click will land),
 * scaled to the image's size. `hwnd` is the capture's window; a display capture is not compared.
 */
export async function pixelsAtPoint(
  space: CaptureSpace,
  image: { x: number; y: number },
  screen: { x: number; y: number },
  hwnd: bigint,
): Promise<PixelsAtPoint> {
  try {
    if (!nativeEngine?.computeSsimResidual) return { unread: "no_ssim" };

    // The stored patch, clamped to the image.
    const left = Math.max(0, Math.round(image.x) - HALF);
    const top = Math.max(0, Math.round(image.y) - HALF);
    const width = Math.min(space.width, Math.round(image.x) + HALF) - left;
    const height = Math.min(space.height, Math.round(image.y) + HALF) - top;
    if (width < MIN_SIDE || height < MIN_SIDE) return { unread: "patch_too_small" };
    const { data } = readCaptureBytes(space.captureId);
    const stored = await sharp(data).extract({ left, top, width, height }).removeAlpha().raw().toBuffer();

    // The same patch of the window now, in window pixels: the point's offset scaled back from image pixels.
    const live = getWindowRectByHwnd(hwnd);
    if (!live) return { unread: "window_rect_unread" };
    const frame = await captureFrame(hwnd, live);
    if (!frame) return { unread: "window_capture_failed" };
    // The window is scaled whole, as the capture was, and the patch cut from it: scaling the cut patch instead
    // resamples it differently from the stored one (0.66 against 0.997 on the same pixels at scale 0.5).
    const s = space.scale;
    const fw = Math.max(1, Math.round(frame.width * s));
    const fh = Math.max(1, Math.round(frame.height * s));
    const wl = Math.round((screen.x - live.x) * s - (image.x - left));
    const wt = Math.round((screen.y - live.y) * s - (image.y - top));
    if (wl < 0 || wt < 0 || wl + width > fw || wt + height > fh) {
      return { unread: "patch_outside_window" };
    }
    let pipeline = sharp(frame.rawPixels, { raw: { width: frame.width, height: frame.height, channels: frame.channels } });
    if (s !== 1) pipeline = sharp(await pipeline.resize(fw, fh, { fit: "fill" }).raw().toBuffer(), { raw: { width: fw, height: fh, channels: frame.channels } });
    const now = await pipeline.extract({ left: wl, top: wt, width, height }).removeAlpha().raw().toBuffer();

    const { meanSsim } = nativeEngine.computeSsimResidual(stored, now, width, height, 3, null);
    return { changed: meanSsim < CHANGED_BELOW, similarity: Math.round(meanSsim * 100) / 100 };
  } catch {
    return { unread: "error" };
  }
}
