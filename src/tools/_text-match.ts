/**
 * Public #1068 / #1070 — click by the text on a window, for windows UI Automation cannot see into (Ruffle, games,
 * canvas apps): "click Start" in one call, wherever the window opened, or a reply that says what was read instead.
 *
 * The window is read now with the same OCR pipeline discover's OCR lane uses (`runSomPipeline`). A label is matched
 * only as a whole, after folding what cannot change the word (width, case, spaces, dashes): "Start" does not match
 * "Press Start to begin", which pressed nothing on win2's Ruffle run. Nothing near is guessed: a label that reads
 * "STRRT", or one equal only through the OCR's o/0 and l/1/i, is not clicked; the reply lists what was read (and
 * what is near), and the caller can ask for that text (the user's decision on #440: a fuzzy match is never clicked).
 */
// Types only: this module is pure, so discover can match by it without loading the OCR engine.
import type { SomElement, SomPipelineResult } from "../engine/ocr-bridge.js";

/** One label read on the window: its text, where it would be clicked, and its rect (screen pixels). */
export interface TextCandidate {
  text: string;
  clickAt: { x: number; y: number };
  region: { x: number; y: number; width: number; height: number };
}

export type TextTarget =
  | { kind: "one"; target: TextCandidate; nth: number; of: number }
  | { kind: "several"; matches: TextCandidate[] }
  | { kind: "none"; read: TextCandidate[]; near: TextCandidate[] }
  | { kind: "nth_out_of_range"; matches: TextCandidate[]; nth: number };

/**
 * The text as it is compared for a click: NFKC (full/half width), lower case, no white space (the engine adds and
 * drops spaces between characters), and the dashes that mean the same ("‐", "–", "−" … as "-"). Only differences
 * that cannot make two different words equal.
 */
export function foldLabel(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, "")
    .replace(/[\u2010-\u2015\u2212-]/gu, "-");
}

/**
 * Looser still, for the reply only: the ja engine's Latin misreads on win2's frames (o/0, l/1/i) and "-" read as
 * "ー" or "・". These can make two different words equal ("Mail" and "Mall", /code-review on #1087), so a label equal
 * only this way is never clicked: it is listed as `near` for the caller to choose.
 */
export function foldConfusable(text: string): string {
  return foldLabel(text)
    .replace(/[\u30fc\uff70\u30fb\u00b7]/gu, "-")
    .replace(/0/gu, "o")
    .replace(/[1i|]/gu, "l");
}

/** Whether `text` has anything to match: a letter or a digit once folded. */
export function hasMatchableText(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(foldLabel(text));
}

function candidate(el: SomElement): TextCandidate {
  return { text: el.text, clickAt: { ...el.clickAt }, region: { ...el.region } };
}

/**
 * Which of `elements` is `text`. `nth` (1-based, in reading order: top to bottom, then left to right) picks among
 * several whole matches; without it, several matches are refused so the caller can choose.
 */
export function matchText(elements: SomElement[], text: string, nth?: number): TextTarget {
  const wanted = foldLabel(text);
  const matches = wanted === "" ? [] : elements.filter((el) => foldLabel(el.text) === wanted).map(candidate);
  if (matches.length === 0) {
    const loose = foldConfusable(text);
    const near = loose === "" ? [] : elements.filter((el) => foldConfusable(el.text) === loose).map(candidate);
    return { kind: "none", read: elements.map(candidate), near };
  }
  if (nth !== undefined) {
    if (nth < 1 || nth > matches.length) return { kind: "nth_out_of_range", matches, nth };
    return { kind: "one", target: matches[nth - 1]!, nth, of: matches.length };
  }
  if (matches.length > 1) return { kind: "several", matches };
  return { kind: "one", target: matches[0]!, nth: 1, of: 1 };
}

/**
 * Spans farther apart than this many line heights are separate controls ([OK]  [Cancel]: ~50 px apart at 12 px); words
 * of one label are a space apart (~0.3 of a line). A span closer than this to another in its element is a word of a
 * longer label and is not offered on its own, so "Start" in "Press Start to begin" stays unmatched even when the OCR
 * left wide gaps between its words (codex on #1087).
 */
const SEPARATE_CONTROL_GAP = 1.5;

type Span = NonNullable<SomPipelineResult["spans"]>[number];

/** Whether `sp` stands apart from every other span on its row inside the same element. */
function standsApart(sp: Span, all: Span[], element: SomElement): boolean {
  const inside = (r: Span["region"]) => {
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const e = element.region;
    return cx >= e.x && cx <= e.x + e.width && cy >= e.y && cy <= e.y + e.height;
  };
  for (const o of all) {
    if (o === sp || !inside(o.region)) continue;
    const h = (sp.region.height + o.region.height) / 2;
    if (Math.abs(o.clickAt.y - sp.clickAt.y) >= h * 0.6) continue; // another row
    const gap = Math.max(o.region.x - (sp.region.x + sp.region.width), sp.region.x - (o.region.x + o.region.width));
    if (gap < h * SEPARATE_CONTROL_GAP) return false;
  }
  return true;
}

/**
 * The labels to match and to list: the SoM elements, except that an element whose word spans all stand apart like
 * separate controls is replaced by those spans (the element pass joins neighbours up to 35 px apart, so [OK]
 * [Cancel] come back as one element "OK Cancel", whose centre is between the buttons). An element whose words are
 * a sentence keeps its one label. Reading order: by row (centres within 0.6 of a line), then left to right.
 */
export function labelsOf(som: Pick<SomPipelineResult, "elements" | "spans">): SomElement[] {
  const spans = som.spans ?? [];
  const inside = (sp: Span, el: SomElement) => {
    const e = el.region;
    return sp.clickAt.x >= e.x && sp.clickAt.x <= e.x + e.width && sp.clickAt.y >= e.y && sp.clickAt.y <= e.y + e.height;
  };
  const out: SomElement[] = [];
  for (const el of som.elements) {
    const own = spans.filter((sp) => inside(sp, el));
    if (own.length >= 2 && own.every((sp) => standsApart(sp, own, el))) {
      for (const sp of own) out.push({ id: 0, text: sp.text, clickAt: sp.clickAt, region: sp.region, confidence: el.confidence });
    } else {
      out.push(el);
    }
  }
  return inReadingOrder(out);
}

function inReadingOrder(labels: SomElement[]): SomElement[] {
  const byY = [...labels].sort((a, b) => a.clickAt.y - b.clickAt.y);
  const rows: SomElement[][] = [];
  for (const l of byY) {
    const row = rows[rows.length - 1];
    const ref = row?.[0];
    if (row && ref && Math.abs(l.clickAt.y - ref.clickAt.y) < ((l.region.height + ref.region.height) / 2) * 0.6) row.push(l);
    else rows.push([l]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.clickAt.x - b.clickAt.x));
}
