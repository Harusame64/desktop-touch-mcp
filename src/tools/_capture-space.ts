/**
 * Public #1070 / #1068 item 2 — a click given in a capture's own pixels.
 *
 * `mouse_click({captureId, x, y})` and `mouse_drag({captureId, ...})` take image coordinates from a screenshot and
 * resolve them on the server, from the origin and scale saved with that capture (`screen = origin + image / scale`),
 * so the caller holds no copy of the origin that can go stale.
 *
 * The window the capture was of stays the target. When it has moved or changed size since, the click is carried with
 * its corner (the same correction homing makes) and the reply says so as data (`capture.windowMoved` /
 * `capture.windowResized`), rather than refusing: homing is how this server is meant to be used, and the caller can
 * see the distance and decide. A window that is gone, or whose handle now names another window, is refused: there is
 * no window left for the image's pixels to be in.
 */

import {
  readCaptureEntry, CaptureRefError, type CaptureGeometry,
} from "../engine/screenshot-cache.js";
import { getWindowRectByHwnd, getWindowRenderState, isWindowGone } from "../engine/win32.js";
import { buildWindowIdentity } from "../engine/perception/sensors-win32.js";

/** What tells a capture's window from a later one given the same handle, for `captureGeometry` (native). */
export function windowIdentityFor(hwnd: string): { pid: number; processStartTimeMs: number } | null {
  const ident = buildWindowIdentity(hwnd);
  return ident ? { pid: ident.pid, processStartTimeMs: ident.processStartTimeMs } : null;
}

export interface CaptureSpace {
  captureId: string;
  width: number;
  height: number;
  origin: { x: number; y: number };
  scale: number;
  window?: NonNullable<CaptureGeometry["window"]>;
  cropSize?: CaptureGeometry["cropSize"];
  grayscale?: true;
  marks?: CaptureGeometry["marks"];
}

/** The capture's space, or throws a code-prefixed error (`CaptureNotFound:` / `CaptureHasNoOrigin:`). */
export function loadCaptureSpace(ref: string): CaptureSpace {
  let entry;
  try {
    entry = readCaptureEntry(ref);
  } catch (e) {
    if (e instanceof CaptureRefError) {
      throw new Error(
        `CaptureNotFound: no capture ${JSON.stringify(ref)} in the screenshot cache (it may have been pruned, or the id is mistyped). Nothing was clicked.`,
        { cause: e },
      );
    }
    throw e;
  }
  const g = entry.geometry;
  if (!g || !g.origin) {
    throw new Error(
      "CaptureHasNoOrigin: this capture gives no screen origin, so its pixels cannot be placed on screen. " +
      "Only a dot-by-dot capture (screenshot dotByDot:true, or mode:'background' with dotByDot) whose reply states an origin can be clicked by captureId. Nothing was clicked.",
    );
  }
  const scale = g.scale ?? 1;
  return { captureId: entry.captureId, width: entry.width, height: entry.height, origin: g.origin, scale, ...(g.window && { window: g.window }), ...(g.cropSize && { cropSize: g.cropSize }), ...(g.grayscale && { grayscale: true as const }), ...(g.marks && { marks: g.marks }) };
}

/** Where an image pixel was on screen when the capture was taken; undefined when the pixel is outside the image. */
export function imagePointToScreen(space: CaptureSpace, x: number, y: number): { x: number; y: number } | undefined {
  if (!(x >= 0 && y >= 0 && x < space.width && y < space.height)) return undefined;
  return { x: Math.round(space.origin.x + x / space.scale), y: Math.round(space.origin.y + y / space.scale) };
}

export interface CaptureWindowNow {
  /** The offset of the window's corner since the capture (0, 0 when it has not moved, or when it could not be read). */
  dx: number;
  dy: number;
  windowMoved?: { dx: number; dy: number };
  windowResized?: { from: { width: number; height: number }; to: { width: number; height: number } };
  /** The window's rectangle could not be read (now, or when it was captured), so no correction was made. */
  unread?: true;
}

/**
 * The capture's window now, against its rectangle at capture time. Throws `CaptureWindowGone:` when the window no
 * longer exists, or when its handle now belongs to another process or a restarted one.
 */
export function captureWindowNow(
  window: NonNullable<CaptureSpace["window"]>,
  opts: { refuseMinimized?: boolean } = {},
): CaptureWindowNow {
  const hwnd = BigInt(window.hwnd);
  const gone = (why: string) => new Error(
    `CaptureWindowGone: the window this capture was of (${JSON.stringify(window.title)}) ${why}, so the capture's pixels are not on screen any more. Nothing was clicked.`,
  );
  if (isWindowGone(hwnd)) throw gone("no longer exists");
  if (window.pid !== undefined && window.processStartTimeMs !== undefined) {
    const now = buildWindowIdentity(window.hwnd);
    if (now && (now.pid !== window.pid || now.processStartTimeMs !== window.processStartTimeMs)) {
      throw gone("was closed, and its handle now names another window");
    }
  }
  // Gate 2: a minimized window holds none of the image's pixels; its old place belongs to whatever is behind it.
  if (opts.refuseMinimized && getWindowRenderState(hwnd)?.minimized === true) {
    throw new Error(
      `CaptureWindowMinimized: the window this capture was of (${JSON.stringify(window.title)}) is minimized and was not restored, so the capture's pixels are not on screen. Nothing was clicked.`,
    );
  }
  const live = getWindowRectByHwnd(hwnd);
  const was = window.rect;
  // No rectangle now, or none saved at capture time (a background capture of a window whose rect could not be read).
  if (!live || !was) return { dx: 0, dy: 0, unread: true };
  const dx = live.x - was.x;
  const dy = live.y - was.y;
  const resized = live.width !== was.width || live.height !== was.height;
  return {
    dx,
    dy,
    ...((dx !== 0 || dy !== 0) && { windowMoved: { dx, dy } }),
    ...(resized && {
      windowResized: { from: { width: was.width, height: was.height }, to: { width: live.width, height: live.height } },
    }),
  };
}
