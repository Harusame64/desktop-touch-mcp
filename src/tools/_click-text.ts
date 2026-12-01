/**
 * Public #1068 / #1070 — read a window now and find a label on it, for mouse_click({text}). The matching rules are in
 * `_text-match.ts`.
 */
import { runSomPipeline, detectOcrLanguage, type SomElement, type SomPipelineResult } from "../engine/ocr-bridge.js";
import { nativeEngine } from "../engine/native-engine.js";
import { persistCapture } from "../engine/screenshot-cache.js";
import { pngDimensions } from "./screenshot-response.js";
import { windowIdentityFor } from "./_capture-space.js";
import { labelsOf, matchText, inReadingOrder, SEPARATE_CONTROL_GAP, type TextTarget } from "./_text-match.js";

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
  /** Labels the second read added that are not listed (past REREAD_LIST_CAP). */
  rereadUnlisted?: number;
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

/**
 * The first read saw something here: the label's centre is in one of the first read's labels, or it sits on the row
 * of one closer than SEPARATE_CONTROL_GAP line heights, where labelsOf would have joined it to that label — a word
 * the first read missed out of "Press … to begin" (/code-review on #1104).
 */
const firstSawIt = (l: SomElement, firsts: SomElement[]) => firsts.some((f) => {
  if (inside(l.clickAt, f.region)) return true;
  const h = (l.region.height + f.region.height) / 2;
  if (Math.abs(l.clickAt.y - f.clickAt.y) >= h * 0.6) return false;
  const gap = Math.max(f.region.x - (l.region.x + l.region.width), l.region.x - (f.region.x + f.region.width));
  return gap < h * SEPARATE_CONTROL_GAP;
});

const inside = (p: { x: number; y: number }, r: SomElement["region"]) =>
  p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;

/** Labels a second read may add, at most, to a refusal's list (the first read keeps the rest of the 50). */
export const REREAD_LIST_CAP = 10;

/**
 * Read `hwnd`'s window now and find `text` on it. When the first read finds no label reading it, read once more with
 * the aggressive preprocess (adaptive binarisation): small captions — a WinForms dialog's 9 px OK / Cancel — are read
 * only so (internal #451, win2: ja auto and en-US on every road missed them; ja aggressive read "OK" and "Oancel").
 * The second read is inside this call, not a round trip for the caller.
 *
 * The second read may only ADD: a label where the first read saw nothing (`firstSawIt`: not in a first-read label, and
 * not on its row close enough to have been joined to it). It never reinterprets what the first read saw — "Start" read out of a first-read "Press Start to begin"
 * is not added, so the whole-label rule holds (/code-review on #1104, six rounds; the user's choice, 2026-12-01). The
 * text is matched on the added labels only: one match is clicked (with a warning, mouse.ts), several are refused.
 * Every refusal lists the first read and up to REREAD_LIST_CAP added labels, those nearest the text first.
 *
 * Skipped without the native preprocess (no binarisation: the same read twice) or a window not placed. A second read
 * that fails, or of a window that moved or changed size since the first, is not used, and the reply says why.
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
  if (!o2 || o1.x !== o2.x || o1.y !== o2.y || (r1 && r2 && (r1.width !== r2.width || r1.height !== r2.height))) {
    return { ...first, rereadFailed: "the window moved or changed size between the two reads" };
  }
  let next = first.labels.reduce((m, l) => Math.max(m, l.id), 0);
  const added = numbered(som2)
    .filter((l) => !firstSawIt(l, first.labels))
    .map((l) => ({ ...l, id: ++next }));
  if (added.length === 0) return first;
  const rereadOnly = new Set(added.map((l) => l.id));
  let onAdded = matchText(inReadingOrder(added), text, nth);
  const labels = inReadingOrder([...first.labels, ...added]);
  if (onAdded.kind === "one") {
    // One match among the added is clicked only when nothing else on the window may be it: a first-read near candidate
    // ("0K"), or a first-read label at which the second read reads the text too (the second read's label there was not
    // added). Otherwise they are all listed as matches for the caller to choose (/code-review on #1104: ok_printer's
    // OK under Printer read "0K", the one under Scanner missed — the second read's one "OK" would have won).
    const alsoHere = numbered(som2)
      .filter((l) => firstSawIt(l, first.labels) && matchText([l], text).kind === "one")
      .flatMap((l) => first.labels.filter((f) => inside(l.clickAt, f.region)));
    const others = [
      ...first.found.near,
      ...alsoHere.map((f) => ({ text: f.text, clickAt: { ...f.clickAt }, region: { ...f.region }, element: f.id, ...(Number.isFinite(f.confidence) && { confidence: f.confidence }) })),
    ].filter((c, i, all) => all.findIndex((d) => d.element === c.element) === i);
    if (others.length === 0) return { found: onAdded, labels, som: first.som, reread: true, rereadOnly };
    onAdded = { kind: "several", matches: [onAdded.target, ...others] };
  }
  // Several matches among the added, or none: refused, listing the first read and up to REREAD_LIST_CAP added labels —
  // the matches first, then the near candidates, then by OCR confidence.
  const near = [...first.found.near, ...(onAdded.kind === "none" ? onAdded.near : [])];
  const matchIds = new Set(onAdded.kind === "none" ? [] : onAdded.matches.map((m) => m.element));
  const nearIds = new Set(near.map((n) => n.element));
  const rank = (l: SomElement) => (matchIds.has(l.id) ? 0 : nearIds.has(l.id) ? 1 : 2);
  // Every match and near candidate the reply names is listed and marked, so its number can be clicked; the cap is
  // for the rest (/code-review on #1104).
  const listedAdded = new Set([
    ...added.filter((l) => rank(l) < 2).map((l) => l.id),
    ...added.filter((l) => rank(l) === 2)
      .sort((x, y) => (y.confidence ?? 0) - (x.confidence ?? 0))
      .slice(0, Math.max(0, REREAD_LIST_CAP - added.filter((l) => rank(l) < 2).length))
      .map((l) => l.id),
  ]);
  const shown = labels.filter((l) => !rereadOnly.has(l.id) || listedAdded.has(l.id));
  const candidate = (l: SomElement) => ({
    text: l.text, clickAt: { ...l.clickAt }, region: { ...l.region }, element: l.id,
    ...(Number.isFinite(l.confidence) && { confidence: l.confidence }),
  });
  const found: TextTarget = onAdded.kind === "none" ? { kind: "none", read: shown.map(candidate), near } : onAdded;
  return {
    found, labels: shown, som: first.som, reread: true,
    rereadOnly: new Set([...rereadOnly].filter((id) => listedAdded.has(id))),
    ...(added.length > listedAdded.size && { rereadUnlisted: added.length - listedAdded.size }),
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
