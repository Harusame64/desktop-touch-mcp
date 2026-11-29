/**
 * Public #1067 — a minimized window is not captured or read as if it showed its contents.
 *
 * MEASURED by win2 on main c41da467 (internal dev/w1067-w1071, a8ed58cf), on a WinForms window and on Chrome, both
 * minimized. The image roads (PrintWindow, background, fullContent) answered ok with a 160x28 frame of the caption
 * buttons. OCR read 0 words. detail:'text' answered the controls as they were before the window was minimized (with a
 * warm UIA cache, at points where the window no longer is) or only the caption buttons at about (-32000, -32000), and
 * on Chrome uiaError. No call restored the window. desktop_discover still read 17 real UIA entities from Chrome, so
 * it is not refused: only screenshot's roads that measured garbage are.
 */

import { getWindowRenderState } from "./win32.js";

export class WindowMinimizedError extends Error {
  /** Fit to publish (ADR-036 item 13, `CallerFacingRefusal` in `aim.ts`). */
  readonly callerDetail: string;
  /** Which entry refused (for logs; not published). */
  readonly where: string;
  constructor(where: string) {
    const detail =
      "This window is minimized: a capture of it would be only its caption buttons, and its text and controls are not " +
      "where they are reported. Nothing was captured. Restore it, then capture it again.";
    // `WindowMinimized:` declares the code to `classify` (`_errors.ts`), as `WindowFrozen:` does.
    super(`WindowMinimized: ${detail}`);
    this.name = "WindowMinimizedError";
    this.where = where;
    this.callerDetail = detail;
  }
}

/** Throws `WindowMinimizedError` when the window is minimized. Cannot tell → does not throw. */
export function refuseIfMinimized(hwnd: unknown, where: string): void {
  if (typeof hwnd !== "bigint") return;
  if (getWindowRenderState(hwnd)?.minimized === true) throw new WindowMinimizedError(where);
}
