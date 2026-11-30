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
import { capturedFrameRect } from "../engine/image.js";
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
  | { unread: "annotated" | "no_ssim" | "patch_too_small" | "window_rect_unread" | "window_capture_failed" | "window_smaller" | "patch_outside_window" | "error" };

/**
 * The stored image's patch around `image` against the window's pixels at the same place now: the capture's origin
 * moved by `moved`, the offset homing applied to the click (0 when the window has not moved),
 * scaled to the image's size. `hwnd` is the capture's window; a display capture is not compared.
 */
export async function pixelsAtPoint(
  space: CaptureSpace,
  image: { x: number; y: number },
  moved: { dx: number; dy: number },
  hwnd: bigint,
): Promise<PixelsAtPoint> {
  try {
    // A Set-of-Marks image carries the drawn marks: its pixels are not the window's (public #1070, SoM element click).
    if (space.marks) return { unread: "annotated" };
    if (!nativeEngine?.computeSsimResidual) return { unread: "no_ssim" };

    // The stored patch, clamped to the image.
    const left = Math.max(0, Math.round(image.x) - HALF);
    const top = Math.max(0, Math.round(image.y) - HALF);
    const width = Math.min(space.width, Math.round(image.x) + HALF) - left;
    const height = Math.min(space.height, Math.round(image.y) + HALF) - top;
    if (width < MIN_SIDE || height < MIN_SIDE) return { unread: "patch_too_small" };
    const { data } = readCaptureBytes(space.captureId);
    // RGB, whatever was stored: a grayscale PNG decodes to one channel.
    const st = await sharp(data).extract({ left, top, width, height }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const stored = st.info.channels === 1 ? toRgb(st.data) : st.data;

    // The same patch of the window now. The capture cropped the window (all of it, or a region) and then scaled
    // the crop; the live frame is cut and scaled the same way, so both are resampled on the same grid. A WGC frame
    // starts at the visible frame, not at the window rectangle's corner (internal #243).
    const live = getWindowRectByHwnd(hwnd);
    if (!live) return { unread: "window_rect_unread" };
    const frame = await captureFrame(hwnd, live);
    if (!frame) return { unread: "window_capture_failed" };
    // A screen grab (PrintWindow and WGC both failed) holds whatever covers the window, not the window's own pixels.
    if (frame.source === "bitblt-fallback") return { unread: "window_capture_failed" };
    const corner = capturedFrameRect(hwnd, frame.source ?? "printwindow", live, frame);
    if (!corner) return { unread: "window_rect_unread" };
    const s = space.scale;
    // Where the image's (0, 0) is in the frame now, in frame pixels, and the crop's size before scaling.
    // From the saved origin, not from the click's point: that one is rounded, and taking image / s off it again
    // can land one window pixel off at a scale like 2/3 (codex on 5cdeb808).
    const cropX = Math.round(space.origin.x + moved.dx - corner.x);
    const cropY = Math.round(space.origin.y + moved.dy - corner.y);
    const cl = Math.max(0, cropX);
    const ct = Math.max(0, cropY);
    // The capture's (0, 0) left of or above the frame now (a WGC frame 7 px in from a PrintWindow capture's corner,
    // or homing:false after a move): cut short, the crop would be scaled on another grid. Not compared.
    if (s !== 1 && (cl !== cropX || ct !== cropY)) return { unread: "patch_outside_window" };
    // A window too small now for what the capture scaled cannot be scaled on its grid: not compared.
    if (space.cropSize && (space.cropSize.width > frame.width - cl || space.cropSize.height > frame.height - ct)) {
      return { unread: "window_smaller" };
    }
    const cw = space.cropSize?.width ?? cropSide(space.width, s, frame.width - cl);
    const ch = space.cropSize?.height ?? cropSide(space.height, s, frame.height - ct);
    const tw = s === 1 ? cw : Math.round(cw * s);
    const th = s === 1 ? ch : Math.round(ch * s);
    // The patch in the scaled crop: shifted by whatever of the crop fell outside the frame.
    const wl = Math.round(left - (cl - cropX) * s);
    const wt = Math.round(top - (ct - cropY) * s);
    if (cw < 1 || ch < 1 || wl < 0 || wt < 0 || wl + width > tw || wt + height > th) {
      return { unread: "patch_outside_window" };
    }
    // The fourth channel is dropped before scaling, in a pipeline of its own (sharp scales before it removes
    // alpha): a GDI frame's fourth byte can be 0, and scaling premultiplies by it.
    const crop = await sharp(frame.rawPixels, { raw: { width: frame.width, height: frame.height, channels: frame.channels } })
      .extract({ left: cl, top: ct, width: cw, height: ch }).removeAlpha().raw().toBuffer();
    let pipeline = sharp(crop, { raw: { width: cw, height: ch, channels: 3 } });
    // A grayscale capture is compared with the window in grey, made the way the capture made it.
    // Saved with the capture, not read off its pixels: WebP's decode leaves grey pixels with G one off R (/code-review).
    if (space.grayscale) pipeline = pipeline.grayscale();
    if (s !== 1) {
      // The capture's own resize call (encodeToWebP): the same kernel and fit put both on one grid.
      const scaled = await pipeline.resize({ width: tw, height: th, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
      pipeline = sharp(scaled.data, { raw: { width: tw, height: th, channels: scaled.info.channels as 1 | 2 | 3 | 4 } });
    }
    const cut = await pipeline.extract({ left: wl, top: wt, width, height }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const now = cut.info.channels === 1 ? toRgb(cut.data) : cut.data;

    const { meanSsim } = nativeEngine.computeSsimResidual(stored, now, width, height, 3, null);
    // `changed` is decided on the value the reply shows, so the two never disagree.
    const similarity = Math.round(meanSsim * 100) / 100;
    return { changed: similarity < CHANGED_BELOW, similarity };
  } catch {
    return { unread: "error" };
  }
}

/** One grey channel spread to three. */
function toRgb(grey: Buffer): Buffer {
  const out = Buffer.alloc(grey.length * 3);
  for (let i = 0; i < grey.length; i++) out[i * 3] = out[i * 3 + 1] = out[i * 3 + 2] = grey[i]!;
  return out;
}

/**
 * The crop's side before the capture scaled it, from the image's side `out` and the scale. Several sides round to
 * `out` (every one in [(out - 0.5) / s, (out + 0.5) / s)), and one window pixel too many or too few puts the whole
 * resample on another grid (0.27 against 0.96 at scale 0.666). The side that reaches the frame's edge is the one a
 * whole-window capture had; otherwise the middle one. Never more than the frame has.
 */
function cropSide(out: number, s: number, room: number): number {
  if (s === 1) return Math.min(out, room);
  const lo = Math.ceil((out - 0.5) / s);
  const hi = Math.ceil((out + 0.5) / s) - 1;
  if (room >= lo && room <= hi) return room;
  return Math.min(Math.round(out / s), room);
}
