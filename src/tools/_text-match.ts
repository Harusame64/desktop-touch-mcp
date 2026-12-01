/**
 * Public #1068 / #1070 — click by the text on a window, for windows UI Automation cannot see into (Ruffle, games,
 * canvas apps): "click Start" in one call, wherever the window opened, or a reply that says what was read instead.
 *
 * The window is read now with the same OCR pipeline discover's OCR lane uses (`runSomPipeline`). A label is matched
 * only as a whole, after folding what cannot change the word (width, case, spaces, dashes): "Start" does not match
 * "Press Start to begin", which pressed nothing on win2's Ruffle run. Nothing near is guessed: a label that reads
 * "STRRT", or one equal only through the OCR's o/0 and l/1/i, is not clicked; the reply lists what was read (and
 * what is near), and the caller can ask for that text (the user's decision on #440: a fuzzy match is never clicked).
 * A Japanese label with its access key, "ヘルプ(H)" for "ヘルプ", is listed as near too (#1095).
 */
// Types only: this module is pure, so discover can match by it without loading the OCR engine.
import type { SomElement, SomPipelineResult } from "../engine/ocr-bridge.js";

/** One label read on the window: its text, where it would be clicked, and its rect (screen pixels). */
export interface TextCandidate {
  text: string;
  clickAt: { x: number; y: number };
  region: { x: number; y: number; width: number; height: number };
  /**
   * Its number for mouse_click({captureId, element}) after a refusal: the badge the SoM image draws for its element;
   * a label split from an element is numbered after the last badge. Not an index into the list.
   */
  element?: number;
  /** How sure the OCR is of the text (0–1): a low one is a label whose place is known but whose text may be garbled. */
  confidence?: number;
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
  return oneEllipsis(foldLabel(text))
    .replace(/[\u30fc\uff70\u30fb\u00b7]/gu, "-")
    .replace(/0/gu, "o")
    .replace(/[1i|]/gu, "l");
}

/**
 * A Japanese UI label's access key, as Windows writes it after the label: "ヘルプ(H)", "表示（V）", and before a dialog
 * item's ellipsis or a field caption's colon, "開く(O)...", "印刷(P)…", "ファイル名(N):". Matched on the folded text,
 * so a full-width key, half-width kana and the spaces OCR leaves inside ("ヘルプ ( H )") are covered. Only after kana or
 * kanji and only one Latin letter, so an English label's own parenthesis ("Save (A)") is kept: English UI underlines
 * the access key instead (internal #452). Two consequences, accepted: a Latin label in a Japanese UI ("Bluetooth(B)")
 * keeps its key, and a one-letter parenthesis that is content after kana or kanji ("サイズ(L)") is set aside too.
 */
const ELLIPSIS_SRC = String.raw`(?:\.{2,}|・{2,}|。{2,}|:)`;
const ACCESS_KEY = new RegExp(String.raw`(?<=[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\u30fc])\([a-z]\)(?=${ELLIPSIS_SRC}?$)`, "u");
/**
 * For near only: the key letter read as one of foldConfusable's look-alikes (開く(0)..., ツール(1)), and the ー before
 * it read as "-", "・" or "·" (カラ-(C), カラ・(C)), after kana or kanji only (/code-review on #1095 and #1108).
 */
const KANA_KANJI = String.raw`\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}`;
const ACCESS_KEY_LOOSE = new RegExp(
  String.raw`(?<=[${KANA_KANJI}\u30fc]|[${KANA_KANJI}][-\u30fb\u00b7])\([a-z01|]\)(?=${ELLIPSIS_SRC}?$)`, "u");
/** An ellipsis as OCR reads it ("...", "・・・", "。。。", "..") or a caption's colon, at the end. */
const ELLIPSIS = new RegExp(`${ELLIPSIS_SRC}$`, "u");
/** The ellipsis written one way, for near only ("印刷..." finds "印刷(P)・・・"); a colon is left as it is. */
function oneEllipsis(t: string): string {
  return t.replace(/(?:\.{2,}|・{2,}|。{2,})$/u, "...");
}

/**
 * The forms a label also answers to without its access key: with and without the ellipsis or colon after it
 * ("開く(O)..." is "開く..." and "開く"), and with the key but no ellipsis ("開く(O)"). Empty when it has no key.
 * `loose` (near only) folds by foldConfusable, so a look-alike key letter counts as a key and any ellipsis is "...".
 */
function withoutAccessKey(text: string, loose: boolean): string[] {
  const folded = foldLabel(text);
  const key = loose ? ACCESS_KEY_LOOSE : ACCESS_KEY;
  if (!key.test(folded)) return [];
  const bare = folded.replace(key, "");
  const fold = loose ? foldConfusable : foldLabel;
  return [...new Set([bare, bare.replace(ELLIPSIS, ""), folded.replace(ELLIPSIS, "")])]
    .filter((form) => form !== folded)
    .map(fold);
}

/**
 * Whether `label` is `query` as a whole: "exact" after folding, "key" only once a Japanese access key is set aside,
 * or null. Shared by mouse_click({text}) and discover's ranking of OCR labels.
 */
export function wholeLabelMatch(label: string, query: string): "exact" | "key" | null {
  const wanted = foldLabel(query);
  if (wanted === "") return null;
  if (foldLabel(label) === wanted) return "exact";
  return withoutAccessKey(label, false).includes(wanted) ? "key" : null;
}

/** Whether `label` equals `query` only through the OCR's look-alike letters (with or without its access key). */
export function nearLabelMatch(label: string, query: string): boolean {
  const loose = foldConfusable(query);
  if (loose === "") return false;
  return foldConfusable(label) === loose || withoutAccessKey(label, true).includes(loose);
}

/**
 * The engine reads an icon beside a label as a character or two: Wikipedia's 文A language button as "Å120 個の言語版"
 * (internal #456, win2's PR #1107 round), Task Manager's 〇 beside its label. A label that is the query with at most
 * STRAY_GLYPHS characters more at one end is listed as near, never clicked: "Start" and "Restart" differ the same way.
 */
const STRAY_GLYPHS = 2;
export function strayGlyphLabelMatch(label: string, query: string): boolean {
  const wanted = foldLabel(query);
  const read = foldLabel(label);
  if (Array.from(wanted).length < 2 || read === wanted) return false;
  const extra = Array.from(read).length - Array.from(wanted).length;
  return extra > 0 && extra <= STRAY_GLYPHS && (read.endsWith(wanted) || read.startsWith(wanted));
}

/** Whether `text` has anything to match: a letter or a digit once folded. */
export function hasMatchableText(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(foldLabel(text));
}

function candidate(el: SomElement): TextCandidate {
  return {
    text: el.text, clickAt: { ...el.clickAt }, region: { ...el.region },
    ...(el.id > 0 && { element: el.id }),
    ...(Number.isFinite(el.confidence) && { confidence: el.confidence }),
  };
}

/**
 * Which of `elements` is `text`. `nth` (1-based, in reading order: top to bottom, then left to right) picks among
 * several whole matches; without it, several matches are refused so the caller can choose.
 */
export function matchText(elements: SomElement[], text: string, nth?: number): TextTarget {
  // Only a label that is the text as written is clicked. One that is it only once its Japanese access key is set
  // aside ("ヘルプ(H)" for "ヘルプ") is listed as near for the caller to name: on win2's window with a button "ヘルプ" and
  // a menu "ヘルプ(H)", a read that missed the button turned into a press of the menu 4 times in 5 (the user's decision
  // on #1095, as for look-alike letters on #440).
  const matches = elements.filter((el) => wholeLabelMatch(el.text, text) === "exact").map(candidate);
  if (matches.length === 0) {
    const near = elements
      .filter((el) => wholeLabelMatch(el.text, text) === "key" || nearLabelMatch(el.text, text) || strayGlyphLabelMatch(el.text, text))
      .map(candidate);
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
 * of one label are a space apart (~0.3 of a line). Spans closer than this stay one label, so "Start" in "Press Start
 * to begin" stays unmatched even when the OCR left wide gaps between its words (codex on #1087).
 */
export const SEPARATE_CONTROL_GAP = 1.5;

type Span = NonNullable<SomPipelineResult["spans"]>[number];

/**
 * The labels to match and to list: the SoM elements, except that an element whose word spans fall into more than one
 * group is replaced by those groups. Spans on one row closer than SEPARATE_CONTROL_GAP line heights form a group (the
 * words of one label); a wider gap, or another row, starts a new one. The element pass joins neighbours up to 35 px
 * apart (Japanese ones only up to 0.7 of a line height: internal #452), so
 * [OK] [Cancel] come back as one element "OK Cancel", whose centre is between the buttons, and [New Game]
 * [Quit] as "New Game Quit" (codex on #1088): they become "OK" and "Cancel", "New Game" and "Quit". An element whose
 * words are one sentence keeps its one label. Reading order: by row (centres within 0.6 of a line), then left to right.
 */
export function labelsOf(som: Pick<SomPipelineResult, "elements" | "spans">): SomElement[] {
  const spans = som.spans ?? [];
  // Which spans an element holds, in the OCR's own frame: on tilted text an element's rect is its turned centre with
  // its unturned size, so on screen it does not hold the centres of its outer words (codex on #1088).
  const angle = spans.find((sp) => sp.rowAngle !== undefined)?.rowAngle ?? 0;
  const t = (-angle * Math.PI) / 180, cos = Math.cos(t), sin = Math.sin(t);
  const level = (p: { x: number; y: number }) => ({ u: p.x * cos - p.y * sin, v: p.x * sin + p.y * cos });
  const inside = (sp: Span, el: SomElement) => {
    const c = level(el.clickAt), p = level(sp.clickAt);
    return Math.abs(p.u - c.u) <= el.region.width / 2 + 1 && Math.abs(p.v - c.v) <= el.region.height / 2 + 1;
  };
  const out: SomElement[] = [];
  for (const el of som.elements) {
    const groups = groupsOf(spans.filter((sp) => inside(sp, el)));
    if (groups.length < 2) { out.push(el); continue; }
    for (const g of groups) out.push({ id: 0, ...g, confidence: el.confidence });
  }
  return inReadingOrder(out);
}

/**
 * The spans of one element, grouped into labels: same row and closer than SEPARATE_CONTROL_GAP line heights. Rows and
 * gaps are measured along the OCR's own rows: on tilted text the spans' centres step down along a row, and grouped by
 * screen y one "Save As" became "Save" and "As" (codex on #1088; the pipeline groups the same way, #1079).
 */
function groupsOf(own: Span[]): Array<Pick<SomElement, "text" | "clickAt" | "region">> {
  const angle = own.find((sp) => sp.rowAngle !== undefined)?.rowAngle ?? 0;
  const t = (-angle * Math.PI) / 180, cos = Math.cos(t), sin = Math.sin(t);
  // u along the row, v across it (the centre turned back into the OCR's frame).
  const level = own.map((sp) => ({
    sp,
    u: sp.clickAt.x * cos - sp.clickAt.y * sin,
    v: sp.clickAt.x * sin + sp.clickAt.y * cos,
  }));
  type Level = (typeof level)[number];
  const rows: Level[][] = [];
  for (const l of [...level].sort((a, b) => a.v - b.v)) {
    const row = rows[rows.length - 1];
    const ref = row?.[0];
    if (row && ref && Math.abs(l.v - ref.v) < ((l.sp.region.height + ref.sp.region.height) / 2) * 0.6) row.push(l);
    else rows.push([l]);
  }
  const groups: Span[][] = [];
  for (const row of rows) {
    row.sort((a, b) => a.u - b.u);
    let cur: Level[] = [];
    for (const l of row) {
      const prev = cur[cur.length - 1];
      const h = prev ? (prev.sp.region.height + l.sp.region.height) / 2 : 0;
      const gap = prev ? (l.u - l.sp.region.width / 2) - (prev.u + prev.sp.region.width / 2) : 0;
      if (prev && gap < h * SEPARATE_CONTROL_GAP) cur.push(l);
      else { if (cur.length > 0) groups.push(cur.map((c) => c.sp)); cur = [l]; }
    }
    if (cur.length > 0) groups.push(cur.map((c) => c.sp));
  }
  return groups.map((g) => {
    const x = Math.min(...g.map((s) => s.region.x)), y = Math.min(...g.map((s) => s.region.y));
    const right = Math.max(...g.map((s) => s.region.x + s.region.width)), bottom = Math.max(...g.map((s) => s.region.y + s.region.height));
    return {
      text: g.map((s) => s.text).join(" "),
      clickAt: { x: Math.round((x + right) / 2), y: Math.round((y + bottom) / 2) },
      region: { x, y, width: right - x, height: bottom - y },
    };
  });
}

export function inReadingOrder(labels: SomElement[]): SomElement[] {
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
