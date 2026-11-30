/**
 * Public #1068 / #1070 — click by the text on a window, for windows UI Automation cannot see into (Ruffle, games,
 * canvas apps): "click Start" in one call, wherever the window opened, or a reply that says what was read instead.
 *
 * The window is read now with the same OCR pipeline discover's OCR lane uses (`runSomPipeline`). A label is matched
 * only as a whole, after folding what Windows OCR varies on (width, case, spaces, dashes, the ja engine's o/0 and
 * l/1/I): "Start" does not match "Press Start to begin", which pressed nothing on win2's Ruffle run. Nothing near
 * is guessed: a label that reads "STRRT" is not "START" here; the reply lists what was read, and the caller can
 * ask for that text (the user's decision on #440: a fuzzy match is never clicked).
 */
import { runSomPipeline, detectOcrLanguage, type SomElement } from "../engine/ocr-bridge.js";

/** One label read on the window: its text, where it would be clicked, and its rect (screen pixels). */
export interface TextCandidate {
  text: string;
  clickAt: { x: number; y: number };
  region: { x: number; y: number; width: number; height: number };
}

export type TextTarget =
  | { kind: "one"; target: TextCandidate; nth: number; of: number }
  | { kind: "several"; matches: TextCandidate[] }
  | { kind: "none"; read: TextCandidate[] }
  | { kind: "nth_out_of_range"; matches: TextCandidate[]; nth: number };

/**
 * The text as it is compared. Folded the same way on both sides, so it only ever makes two readings of the same
 * label equal: NFKC (full/half width), lower case, no white space (the engine adds and drops spaces between
 * characters), every dash and long-vowel mark as "-" (it reads "-" as "ー" or "・"), and o/0, l/1/i as one
 * character each (the ja engine's Latin misreads on win2's frames).
 */
export function foldLabel(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, "")
    .replace(/[‐-―−ーｰ・·-]/gu, "-")
    .replace(/0/gu, "o")
    .replace(/[1i|]/gu, "l");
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
  if (matches.length === 0) return { kind: "none", read: elements.map(candidate) };
  if (nth !== undefined) {
    if (nth < 1 || nth > matches.length) return { kind: "nth_out_of_range", matches, nth };
    return { kind: "one", target: matches[nth - 1]!, nth, of: matches.length };
  }
  if (matches.length > 1) return { kind: "several", matches };
  return { kind: "one", target: matches[0]!, nth: 1, of: 1 };
}

/** Read `hwnd`'s window now and find `text` on it. */
export async function findTextOnWindow(hwnd: bigint, windowTitle: string, text: string, nth?: number): Promise<TextTarget> {
  const som = await runSomPipeline(windowTitle, hwnd, detectOcrLanguage());
  return matchText(som.elements, text, nth);
}
