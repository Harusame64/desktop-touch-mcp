/**
 * Public #1068 / #1070 — read a window now and find a label on it, for mouse_click({text}). The matching rules are in
 * `_text-match.ts`.
 */
import { runSomPipeline, detectOcrLanguage } from "../engine/ocr-bridge.js";
import { labelsOf, matchText, type TextTarget } from "./_text-match.js";

export { foldLabel, foldConfusable, hasMatchableText, labelsOf, matchText } from "./_text-match.js";
export type { TextCandidate, TextTarget } from "./_text-match.js";

/** Read `hwnd`'s window now and find `text` on it. */
export async function findTextOnWindow(hwnd: bigint, windowTitle: string, text: string, nth?: number): Promise<TextTarget> {
  const som = await runSomPipeline(windowTitle, hwnd, detectOcrLanguage());
  return matchText(labelsOf(som), text, nth);
}
