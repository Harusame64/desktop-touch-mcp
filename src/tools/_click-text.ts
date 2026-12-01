/**
 * Public #1068 / #1070 — read a window now and find a label on it, for mouse_click({text}). The matching rules are in
 * `_text-match.ts`.
 */
import { runSomPipeline, detectOcrLanguage, type SomElement, type SomPipelineResult } from "../engine/ocr-bridge.js";
import { nativeEngine } from "../engine/native-engine.js";
import { persistCapture } from "../engine/screenshot-cache.js";
import { pngDimensions } from "./screenshot-response.js";
import { windowIdentityFor } from "./_capture-space.js";
import { labelsOf, matchText, inReadingOrder, type TextTarget } from "./_text-match.js";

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
  /** The window was read again with the aggressive preprocess, and that read added labels (the first found none to click). */
  reread?: true;
  /** The numbers of the labels only the second read has. */
  rereadOnly?: ReadonlySet<number>;
}

function numbered(som: SomPipelineResult): SomElement[] {
  let next = som.elements.reduce((m, el) => Math.max(m, el.id), 0);
  return labelsOf(som).map((l) => (l.id > 0 ? l : { ...l, id: ++next }));
}

function readOf(som: SomPipelineResult, text: string, nth?: number): TextRead {
  const labels = numbered(som);
  return { found: matchText(labels, text, nth), labels, som };
}

/** A label only the second read found is clicked from this OCR confidence (win2's dialog OK: 0.63). */
const REREAD_CLICK_CONFIDENCE = 0.5;

const inside = (p: { x: number; y: number }, r: SomElement["region"]) =>
  p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;

/**
 * Read `hwnd`'s window now and find `text` on it. When the first read finds no label to click (none reads it, or
 * fewer than nth), read once more with the aggressive preprocess (adaptive binarisation): small captions — a WinForms
 * dialog's 9 px OK / Cancel — are read only so (internal #451, win2: ja auto and en-US on every road missed them; ja
 * aggressive read "OK" and "Oancel"). The second read is inside this call, not a round trip for the caller.
 *
 * The first read stays the base (/code-review on #1104: adaptive binarisation also splits clean captions and turns
 * texture into labels). The second adds only the labels whose centre lies in no label of the first, numbered after
 * the first's; the text is matched again on the union, in reading order, so the
 * first read's near candidates are kept. A second-read label inside a first-read one is dropped even when it reads
 * better ("OK" under a first-read "0K"): the first's is then in near, and clickable by its number. Skipped without
 * the native preprocess (no binarisation: the same read twice), and a second read that fails leaves the first.
 */
export async function findTextOnWindow(hwnd: bigint, windowTitle: string, text: string, nth?: number): Promise<TextRead> {
  const lang = detectOcrLanguage();
  const first = readOf(await runSomPipeline(windowTitle, hwnd, lang), text, nth);
  if (first.found.kind === "one" || first.found.kind === "several") return first;
  if (!nativeEngine?.preprocessImage) return first;
  let second: SomPipelineResult;
  try {
    second = await runSomPipeline(windowTitle, hwnd, lang, 2, "aggressive");
  } catch {
    return first;
  }
  // The two reads must be of the window in one place: moved between them, the first read's labels and the saved
  // capture are not where the second read's are, and a point moved into one frame is wrong in the other (/code-review
  // on #1104). Then the second read is not used.
  const o1 = first.som.origin, o2 = second.origin;
  if (!o1 || !o2 || o1.x !== o2.x || o1.y !== o2.y) return first;
  let next = first.labels.reduce((m, l) => Math.max(m, l.id), 0);
  const added = numbered(second)
    .filter((l) => !first.labels.some((f) => inside(l.clickAt, f.region)))
    .map((l) => ({ ...l, id: ++next }));
  if (added.length === 0) return first;
  // In reading order, as matchText's nth counts and the refusal lists (/code-review on #1104).
  const labels = inReadingOrder([...first.labels, ...added]);
  const rereadOnly = new Set(added.map((l) => l.id));
  let found = matchText(labels, text, nth);
  // Adaptive binarisation can make a short label out of texture: a match only the second read has is clicked when the
  // OCR is reasonably sure of it, and otherwise listed for the caller to choose by number (nothing doubtful is clicked).
  if (found.kind === "one" && found.target.element !== undefined && rereadOnly.has(found.target.element)
      && (found.target.confidence ?? 0) < REREAD_CLICK_CONFIDENCE) {
    found = { kind: "none", read: labels.map((l) => ({ text: l.text, clickAt: { ...l.clickAt }, region: { ...l.region }, element: l.id, ...(Number.isFinite(l.confidence) && { confidence: l.confidence }) })), near: [found.target] };
  }
  return { found, labels, som: first.som, reread: true, rereadOnly };
}

/**
 * Save a read as a capture whose marks are the labels' numbers, so a refusal's next step is one call:
 * mouse_click({captureId, element}) — no screenshot round trip (the user's direction after the OCR-click benchmark,
 * 2026-12-01: text first, numbers second). The image saved is the SoM bitmap; its badges are the labels' numbers,
 * except that an element split into labels has its badge with no mark (clicking it is refused) and the labels split
 * from it, or added by a second read, have numbers with no badge. undefined when nothing was read, the read has no image or no screen origin, or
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
