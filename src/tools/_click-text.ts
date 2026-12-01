/**
 * Public #1068 / #1070 — read a window now and find a label on it, for mouse_click({text}). The matching rules are in
 * `_text-match.ts`.
 */
import { runSomPipeline, detectOcrLanguage, type SomElement, type SomPipelineResult } from "../engine/ocr-bridge.js";
import { persistCapture } from "../engine/screenshot-cache.js";
import { pngDimensions } from "./screenshot-response.js";
import { windowIdentityFor } from "./_capture-space.js";
import { labelsOf, matchText, type TextTarget } from "./_text-match.js";

export { foldLabel, foldConfusable, hasMatchableText, labelsOf, matchText } from "./_text-match.js";
export type { TextCandidate, TextTarget } from "./_text-match.js";

export interface TextRead {
  found: TextTarget;
  /**
   * The labels read, in reading order, numbered as the SoM image draws them: a label that is a pipeline element keeps
   * its element's id; one split from an element ([OK] [Cancel] read as one) gets a number after the last drawn one, so
   * a badge in the image names either the same label or none (/code-review on #1100).
   */
  labels: SomElement[];
  som: SomPipelineResult;
  /** The read was made again with the aggressive preprocess, because the first one found no label reading the text. */
  reread?: true;
}

function readOf(som: SomPipelineResult, text: string, nth?: number): TextRead {
  let next = som.elements.reduce((m, el) => Math.max(m, el.id), 0);
  const labels = labelsOf(som).map((l) => (l.id > 0 ? l : { ...l, id: ++next }));
  return { found: matchText(labels, text, nth), labels, som };
}

/**
 * Read `hwnd`'s window now and find `text` on it. When no label reads it, read once more with the aggressive
 * preprocess (adaptive binarisation): small captions — a WinForms dialog's 9 px OK / Cancel — are read only so
 * (internal #451, win2: ja auto and en-US on every road missed them; ja aggressive read "OK" and "Oancel"). The second
 * read is inside this call, not a round trip for the caller. Its result is used when it finds the text; otherwise the
 * read with more labels is listed, so a caption read only by the second is in the refusal's numbered list.
 */
export async function findTextOnWindow(hwnd: bigint, windowTitle: string, text: string, nth?: number): Promise<TextRead> {
  const lang = detectOcrLanguage();
  const first = readOf(await runSomPipeline(windowTitle, hwnd, lang), text, nth);
  if (first.found.kind !== "none") return first;
  const again = readOf(await runSomPipeline(windowTitle, hwnd, lang, 2, "aggressive"), text, nth);
  if (again.found.kind !== "none" || again.labels.length > first.labels.length) return { ...again, reread: true };
  return first;
}

/**
 * Save a read as a capture whose marks are the labels' numbers, so a refusal's next step is one call:
 * mouse_click({captureId, element}) — no screenshot round trip (the user's direction after the OCR-click benchmark,
 * 2026-12-01: text first, numbers second). The image saved is the SoM bitmap; its badges are the labels' numbers,
 * except that an element split into labels has its badge with no mark (clicking it is refused) and the labels split
 * from it have numbers with no badge. undefined when nothing was read, the read has no image or no screen origin, or
 * the save fails: the refusal then lists without numbers.
 */
export function saveTextRead(read: TextRead): string | undefined {
  const { som, labels } = read;
  const origin = som.origin;
  if (!som.somImage || !origin || labels.length === 0) return undefined;
  try {
    // An image whose size cannot be read would place no point inside it: list without numbers instead.
    const dims = pngDimensions(som.somImage.base64);
    if (!dims) return undefined;
    const hwnd = som.resolvedHwnd;
    const ident = hwnd !== undefined ? windowIdentityFor(hwnd) : null;
    return persistCapture(Buffer.from(som.somImage.base64, "base64"), {
      mimeType: som.somImage.mimeType,
      width: dims.width,
      height: dims.height,
      tag: som.resolvedWindowTitle,
      geometry: {
        origin,
        scale: 1,
        ...(hwnd !== undefined && {
          window: { hwnd, title: som.resolvedWindowTitle, rect: som.windowRect ?? null, ...(ident && { pid: ident.pid, processStartTimeMs: ident.processStartTimeMs }) },
        }),
        marks: labels.map((l) => ({ id: l.id, x: l.clickAt.x - origin.x, y: l.clickAt.y - origin.y })),
      },
    }).captureId;
  } catch {
    return undefined;
  }
}
