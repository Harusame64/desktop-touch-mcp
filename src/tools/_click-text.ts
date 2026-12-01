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
  /** The numbers of the labels only the second read has (all of them when the second read is the one used). */
  rereadOnly?: ReadonlySet<number>;
  /** The second read was tried and threw: its message. */
  rereadFailed?: string;
}

function numbered(som: SomPipelineResult): SomElement[] {
  let next = som.elements.reduce((m, el) => Math.max(m, el.id), 0);
  return labelsOf(som).map((l) => (l.id > 0 ? l : { ...l, id: ++next }));
}

function readOf(som: SomPipelineResult, text: string, nth?: number): TextRead {
  const labels = numbered(som);
  return { found: matchText(labels, text, nth), labels, som };
}

const inside = (p: { x: number; y: number }, r: SomElement["region"]) =>
  p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;

/**
 * Read `hwnd`'s window now and find `text` on it. When the first read finds no label reading it, read once more with
 * the aggressive preprocess (adaptive binarisation): small captions — a WinForms dialog's 9 px OK / Cancel — are read
 * only so (internal #451, win2: ja auto and en-US on every road missed them; ja aggressive read "OK" and "Oancel").
 * The second read is inside this call, not a round trip for the caller.
 *
 * The two reads are not matched together (/code-review on #1104, five rounds on a union: nth counted across reads,
 * one caption read twice, list slots fought over). The second read is matched on its own: found there, it is the
 * read clicked (with a warning, mouse.ts) or listed (several). Found in neither, the refusal lists the first read and
 * the second read's labels whose centre is in none of the first's, numbered after them, and keeps both reads' near
 * candidates. nth past the first read's matches is not read again.
 *
 * Skipped without the native preprocess (no binarisation: the same read twice) or a window not placed. A second read
 * that fails, or of a window that moved or changed size since the first, leaves the first (the failure is said).
 */
export async function findTextOnWindow(hwnd: bigint, windowTitle: string, text: string, nth?: number): Promise<TextRead> {
  const lang = detectOcrLanguage();
  const first = readOf(await runSomPipeline(windowTitle, hwnd, lang), text, nth);
  if (first.found.kind !== "none") return first;
  if (!nativeEngine?.preprocessImage || !first.som.origin) return first;
  let som2: SomPipelineResult;
  try {
    som2 = await runSomPipeline(windowTitle, hwnd, lang, 2, "aggressive");
  } catch (e) {
    return { ...first, rereadFailed: e instanceof Error ? e.message : String(e) };
  }
  const o1 = first.som.origin, o2 = som2.origin, r1 = first.som.windowRect, r2 = som2.windowRect;
  if (!o2 || o1.x !== o2.x || o1.y !== o2.y) return first;
  if (r1 && r2 && (r1.width !== r2.width || r1.height !== r2.height)) return first;
  const second = readOf(som2, text, nth);
  if (second.found.kind !== "none") {
    return { ...second, reread: true, rereadOnly: new Set(second.labels.map((l) => l.id)) };
  }
  let next = first.labels.reduce((m, l) => Math.max(m, l.id), 0);
  const ids = new Map<SomElement, number>();
  const added = second.labels
    .filter((l) => !first.labels.some((f) => inside(l.clickAt, f.region)))
    .map((l) => { const n = { ...l, id: ++next }; ids.set(l, n.id); return n; });
  if (added.length === 0) return first;
  const labels = inReadingOrder([...first.labels, ...added]);
  const asCandidate = (l: SomElement) => ({
    text: l.text, clickAt: { ...l.clickAt }, region: { ...l.region }, element: l.id,
    ...(Number.isFinite(l.confidence) && { confidence: l.confidence }),
  });
  const secondNear = second.found.near.flatMap((c) => {
    const l = second.labels.find((x) => x.id === c.element);
    const id = l ? ids.get(l) : undefined;
    return id !== undefined ? [{ ...c, element: id }] : [];
  });
  return {
    found: { kind: "none", read: labels.map(asCandidate), near: [...first.found.near, ...secondNear] },
    labels, som: first.som, reread: true, rereadOnly: new Set(added.map((l) => l.id)),
  };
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
