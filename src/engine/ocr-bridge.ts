// CJK + Latin-Extended regex literals contain intentional irregular whitespace.
/* eslint-disable no-irregular-whitespace */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import sharp from "sharp";
import { captureWindowBackground, capturedFrameRect } from "./image.js";
import { enumWindowsInZOrder, getWindowDpi, printWindowToBuffer, isExcludedWindowHandle, getWindowRectByHwnd, type WindowZInfo } from "./win32.js";
import { WindowExcludedError } from "./tool-exclusion.js";
import { refuseIfFrozen } from "./window-frozen.js";
import { nativeEngine } from "./native-engine.js";
import { cropRgbaToRoi } from "./roi-crop.js";
import type { Rect } from "./vision-gpu/types.js";
import type { ActionableElement } from "./uia-bridge.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface OcrWord {
  text: string;
  /** Bounding box in window-local screen coordinates. */
  bbox: { x: number; y: number; width: number; height: number };
  /**
   * Set when `undoTextAngle` turned this rect back onto its ink: the direction (degrees, y down) of the engine's rows
   * in this word's own coordinates. It is the engine's deskew angle, carried through the image→word scale (equal to
   * it when the scale is the same on both axes). Merging and line grouping turn such words back into the engine's
   * frame, where its rows are level, so text that really is tilted keeps its rows whole.
   * Absent when the engine read the image straight, or an older win-ocr.exe did not say.
   */
  rowAngle?: number;
  /**
   * The engine's line (OcrLine) this word came from, numbered by runOcr (unique across reads). The engine puts each row of
   * text in its own line, even where another column's words sit at in-between heights; mergeNearbyWords merges
   * within it, and joins two lines on one row only where a Japanese label almost touches across them (internal #456). Absent when an older win-ocr.exe did not send its lines' word counts, or they did not add up.
   */
  line?: number;
  /**
   * Set by snapToDictionary when this word's text was corrected to a UIA dictionary label.
   * Holds the original (pre-correction) OCR text for debugging and dedupe.
   * Absent when the word was not corrected.
   */
  _correctedFrom?: string;
}

/** One entry in a UIA-derived dictionary used by snapToDictionary. */
export interface OcrDictionaryEntry {
  /** The label to snap matched OCR words toward (UIA element name). */
  label: string;
  /**
   * Optional bounding rect of the source UIA element.
   * When present, enables locality filtering (only snap if close enough).
   * Must be in the same coordinate space as OcrWord.bbox — caller's responsibility.
   */
  rect?: { x: number; y: number; width: number; height: number };
}

// ─────────────────────────────────────────────────────────────────────────────
// win-ocr.exe runner
// ─────────────────────────────────────────────────────────────────────────────

// Resolve bin/win-ocr.exe relative to this file (dist/engine/ → ../../bin/)
const EXE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "bin",
  "win-ocr.exe"
);

/**
 * Spawn win-ocr.exe with PNG bytes on stdin, receive JSON on stdout.
 * Uses a pre-built C# exe to avoid Windows Defender AMSI scanning
 * that blocks PowerShell + WinRT ContentType=WindowsRuntime patterns.
 */
async function runOcrExe(pngBytes: Buffer, language: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(EXE_PATH, [language], { windowsHide: true });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`win-ocr.exe timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    // Bytes are kept until the end and decoded once: a character split across two pipe chunks, decoded chunk by
    // chunk, comes out as two U+FFFD (/code-review on #1085: a native-size read of a Japanese window crosses more).
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => { stdoutChunks.push(d); });
    child.stderr.on("data", (d: Buffer) => { stderrChunks.push(d); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (!out && code !== 0) {
        reject(new Error(`win-ocr.exe exited ${String(code)}: ${stderr.slice(0, 400)}`));
      } else {
        resolve(out);
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    // Swallow EPIPE: if exe exits early on error, stdin write would throw
    child.stdin.on("error", () => { /* intentionally swallowed */ });

    // Write raw PNG bytes (not base64) — simpler and faster
    const canWriteNow = child.stdin.write(pngBytes);
    if (canWriteNow) {
      child.stdin.end();
    } else {
      child.stdin.once("drain", () => { child.stdin.end(); });
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Word merging
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Merge adjacent OCR words that are on the same line and close together.
 * Windows.Media.Ocr often returns individual Japanese characters as separate
 * "words". Merging them produces "ファイル" instead of "フ","ァ","イ","ル".
 *
 * gapThreshold: max pixel gap between word right-edge and next word left-edge
 * to still consider them part of the same token (default 12px).
 */
/**
 * Merge adjacent OCR words that are on the same line and close together.
 * Windows.Media.Ocr often returns individual Japanese characters as separate
 * "words". Merging produces "ファイル" instead of "フ","ァ","イ","ル".
 *
 * Algorithm:
 *  1. Group words into lines: by the engine's line (`OcrWord.line`), words without one by vertical midpoint
 *     proximity; lines top to bottom, lines on one row left to right.
 *  2. Within each line, left to right (the order of the output: lines top to bottom, words left to right).
 *  3. Merge consecutive words whose horizontal gap ≤ max(gapThreshold, avgH×0.5); when the left word ends in a CJK
 *     glyph or a Japanese access key and the right one starts with a CJK glyph, at most 0.7 × the line's height
 *     (`CJK_JOIN_GAP_RATIO`, internal #452).
 *  4. Join two lines on one row where a CJK glyph almost touches a CJK glyph across them (`joinTouchingLines`, #456).
 *
 * gapThreshold (default 12px) is a minimum baseline but the threshold scales
 * with glyph height to stay correct across DPI settings.
 */
export function mergeNearbyWords(words: OcrWord[], gapThreshold = 12): OcrWord[] {
  const angle = sharedRowAngle(words);
  if (angle === undefined) return mergeLevelWords(words, gapThreshold);
  // Merge in the engine's frame, where the rows are level, and turn the merged rects back: merged as they lie, a
  // tilted row's words would make one rect as tall as the row's slope (/code-review on #1079).
  return mergeLevelWords(words.map((w) => turnCentre(w, -angle)), gapThreshold)
    .map((w) => roundBox({ ...turnCentre(w, angle), rowAngle: angle }));
}

function mergeLevelWords(words: OcrWord[], gapThreshold: number): OcrWord[] {
  if (words.length === 0) return words;
  return rowsTopToBottom(linesOf(words)).flatMap((row) =>
    joinTouchingLines(row.map((line) => mergeLines([[...line].sort((a, b) => a.bbox.x - b.bbox.x)], gapThreshold))));
}

/**
 * Two engine lines side by side on one row join only where a CJK glyph meets a CJK glyph and they almost touch: a gap
 * of at most this share of the shorter height, and a vertical overlap of at least CROSS_LINE_MIN_OVERLAP of it
 * (internal #456). Only that shape was measured as a split; Latin cells the engine reads as separate lines (a tight
 * table header) are left apart (/code-review on #1107). The engine splits a
 * label over two lines now and then (Wikipedia's 「文A 120 個の」|「言語版」: 3 px apart at ×2, 37 / 26 px tall), while
 * the icon and label it puts on separate lines are a word space or more apart (win2's ocr-raw-1201 at ×2: 〇 |
 * タスクを終了する 18 px at 23 px, Settings icons 28–32 px, Notepad word spaces 16–17 px at 29 px).
 */
const CROSS_LINE_GAP_RATIO = 0.35;
const CROSS_LINE_MIN_OVERLAP = 0.7;

/**
 * Join the last span of each line with the first of the next line on its row where they almost touch (above). The
 * right line becomes part of the left one: every span of it takes the left line's `line`, so the element pass can
 * still join its tail (言語版 ▼) to the joined span (/code-review on #1107).
 */
function joinTouchingLines(lines: OcrWord[][]): OcrWord[] {
  const out: OcrWord[] = [];
  for (const spans of lines) {
    const prev = out.at(-1);
    const first = spans[0];
    if (prev !== undefined && first !== undefined && almostTouching(prev, first)) {
      out[out.length - 1] = joinSpans(prev, first);
      out.push(...spans.slice(1).map((span) => withLineOf(prev, span)));
    } else {
      out.push(...spans);
    }
  }
  return out;
}

function withLineOf(left: OcrWord, span: OcrWord): OcrWord {
  const { line: _line, ...rest } = span;
  return left.line === undefined ? rest : { ...rest, line: left.line };
}

function almostTouching(left: OcrWord, right: OcrWord): boolean {
  if (!cjkContinues(left.text, right.text)) return false;
  const gap = right.bbox.x - (left.bbox.x + left.bbox.width);
  const shorter = Math.min(left.bbox.height, right.bbox.height);
  const overlap = Math.min(left.bbox.y + left.bbox.height, right.bbox.y + right.bbox.height) - Math.max(left.bbox.y, right.bbox.y);
  return shorter > 0 && gap >= -2 && gap <= shorter * CROSS_LINE_GAP_RATIO && overlap >= shorter * CROSS_LINE_MIN_OVERLAP;
}

/** The left text ends in a CJK glyph and the right one starts with one (by code point). */
function cjkContinues(left: string, right: string): boolean {
  return CJK.test(Array.from(left.trimEnd()).at(-1) ?? "") && CJK.test(Array.from(right.trimStart())[0] ?? "");
}

function joinSpans(left: OcrWord, right: OcrWord): OcrWord {
  const top = Math.min(left.bbox.y, right.bbox.y);
  const bottom = Math.max(left.bbox.y + left.bbox.height, right.bbox.y + right.bbox.height);
  const rightEdge = Math.max(left.bbox.x + left.bbox.width, right.bbox.x + right.bbox.width);
  const gap = right.bbox.x - (left.bbox.x + left.bbox.width);
  const last = left.text.at(-1) ?? "";
  const separator = gap > Math.min(left.bbox.height, right.bbox.height) * 0.25 && /[a-zA-Z0-9]/.test(last) ? " " : "";
  const { rowAngle, ...rest } = left;
  return {
    ...rest,
    text: left.text + separator + right.text,
    bbox: { x: left.bbox.x, y: top, width: rightEdge - left.bbox.x, height: bottom - top },
    ...(rowAngle !== undefined && rowAngle === right.rowAngle ? { rowAngle } : {}),
  };
}

/**
 * The words by engine line, and those without one clustered by height; in no particular order.
 *
 * Words with the engine's line (`OcrWord.line`) are grouped by it. Re-clustering them by height compares each word
 * with the previous one in mid-y order, so another column's words (or a small kana) at in-between heights chain two
 * rows into one line, and merging that line joined a character of each row (internal #454: Settings' two-row
 * paragraph read as "テ能", "た新"). Words without one (an older win-ocr.exe) are clustered by height as before.
 */
function linesOf(words: OcrWord[]): OcrWord[][] {
  const byEngineLine = new Map<number, OcrWord[]>();
  const loose: OcrWord[] = [];
  for (const w of words) {
    if (w.line === undefined) { loose.push(w); continue; }
    const line = byEngineLine.get(w.line);
    if (line) line.push(w);
    else byEngineLine.set(w.line, [w]);
  }
  return [...byEngineLine.values(), ...clusterByHeight(loose)];
}

const midY = (w: OcrWord): number => w.bbox.y + w.bbox.height / 2;

/** Lines by height, each word compared with the previous one in mid-y order (the grouping before the engine's lines). */
function clusterByHeight(words: OcrWord[]): OcrWord[][] {
  if (words.length === 0) return [];
  // Sort by vertical midpoint (not raw y) to handle subpixel y-jitter
  const sorted = [...words].sort((a, b) => midY(a) - midY(b));
  const lines: OcrWord[][] = [];
  let currentLine: OcrWord[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = currentLine[currentLine.length - 1];
    const cur  = sorted[i];
    const avgH = (prev.bbox.height + cur.bbox.height) / 2;
    if (Math.abs(midY(prev) - midY(cur)) < avgH * 0.6) {
      currentLine.push(cur);
    } else {
      lines.push(currentLine);
      currentLine = [cur];
    }
  }
  lines.push(currentLine);
  return lines;
}

/**
 * Lines top to bottom, in rows; lines on one row left to right. The engine lists lines by region (a column, then the
 * next), and SoM numbers elements in this order (/code-review on #1092). A line joins a row when its mean midpoint is
 * within 0.6 of their average height of the row's first line — the first, not the previous, or an in-between
 * column's line would chain two rows of a paragraph again — and it does not overlap a line of the row horizontally.
 */
/** Glyph boxes of neighbouring lines may overlap by a pixel or two (mergeLines allows the same -2). */
const ROW_OVERLAP_SLACK = 2;

function rowsTopToBottom(lines: OcrWord[][]): OcrWord[][][] {
  const placed = lines.map((ws) => ({
    ws,
    mid: ws.reduce((sum, w) => sum + midY(w), 0) / ws.length,
    height: ws.reduce((sum, w) => sum + w.bbox.height, 0) / ws.length,
    left: Math.min(...ws.map((w) => w.bbox.x)),
    right: Math.max(...ws.map((w) => w.bbox.x + w.bbox.width)),
  })).sort((a, b) => a.mid - b.mid);
  const rows: Array<typeof placed> = [];
  for (const line of placed) {
    const row = rows.find((r) =>
      Math.abs(line.mid - r[0]!.mid) < ((line.height + r[0]!.height) / 2) * 0.6
      && r.every((l) => line.right <= l.left + ROW_OVERLAP_SLACK || line.left >= l.right - ROW_OVERLAP_SLACK));
    if (row) row.push(line);
    else rows.push([line]);
  }
  rows.sort((a, b) => a[0]!.mid - b[0]!.mid);
  return rows.map((row) => row.sort((a, b) => a.left - b.left).map((l) => l.ws));
}

/**
 * Japanese text sets no space between words, so a gap between two CJK glyphs is never a word space: inside a label or
 * a sentence it is 0–5 px, between two menu items 12–20 px on one engine line (internal #452, win2's reads at 96 dpi:
 * WinForms ファイル(F)·編集(E) 20 px, Ruffle ファイル·表示 12 px, 表示·操作 13 px; inside スタート 3.5 px, 、·修 5 px; text
 * 11–13.5 px tall). At such a boundary either merge pass joins only up to this share of the engine line's height
 * (13 px text: 9.1 px), whatever the caller's floor. The line's height, not the pair's: a short glyph's ink (一, ヶ) would
 * make the cap smaller than the gap inside a word. Latin gaps keep the floor: "Option 2" in a bitmap font is 27 px.
 */
const CJK_JOIN_GAP_RATIO = 0.7;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\u30fc\uff01-\uff0f]/u;
/** A Japanese access key at the end, read whole or not: ファイル(F), 表示(Ⅵ, 編集(E], ヘルプ(H) — "(" and up to 2 more. */
const CJK_ACCESS_KEY_TAIL = new RegExp(`${CJK.source}[(（][^()（）\\s]{0,2}[)）\\]]?$`, "u");

/**
 * The left word ends in a CJK glyph or a Japanese access key (ファイル(F), 表示(Ⅵ), and the right one starts with a CJK
 * glyph. By code point: a Han character outside the BMP (𠮷) is two UTF-16 units.
 */
function cjkItemBoundary(left: string, right: string): boolean {
  const l = left.trimEnd();
  const last = Array.from(l).at(-1) ?? "";
  const first = Array.from(right.trimStart())[0] ?? "";
  return CJK.test(first) && (CJK.test(last) || CJK_ACCESS_KEY_TAIL.test(l));
}

function mergeLines(lines: OcrWord[][], gapThreshold: number): OcrWord[] {
  // ── Step 2+3: within each line, sort left-to-right, then merge ─────────
  const result: OcrWord[] = [];

  for (const line of lines) {
    const lineWords = [...line].sort((a, b) => a.bbox.x - b.bbox.x);
    const cjkCap = Math.max(...lineWords.map((w) => w.bbox.height)) * CJK_JOIN_GAP_RATIO;
    let cur: OcrWord = { ...lineWords[0], bbox: { ...lineWords[0].bbox } };

    for (let i = 1; i < lineWords.length; i++) {
      const next    = lineWords[i];
      const curRight = cur.bbox.x + cur.bbox.width;
      const gap      = next.bbox.x - curRight;
      const avgH     = (cur.bbox.height + next.bbox.height) / 2;
      // DPI-safe threshold: whichever is larger — fixed floor or half glyph height
      const maxGap = cjkItemBoundary(cur.text, next.text)
        ? Math.min(Math.max(gapThreshold, avgH * 0.5), cjkCap)
        : Math.max(gapThreshold, avgH * 0.5);

      if (gap >= -2 && gap <= maxGap) {
        // Insert a space when the gap suggests a word boundary in Latin text
        const lastChar = cur.text[cur.text.length - 1] ?? "";
        const separator = gap > avgH * 0.25 && /[a-zA-Z0-9]/.test(lastChar) ? " " : "";

        const newRight  = Math.max(curRight, next.bbox.x + next.bbox.width);
        const newTop    = Math.min(cur.bbox.y, next.bbox.y);
        const newBottom = Math.max(cur.bbox.y + cur.bbox.height, next.bbox.y + next.bbox.height);

        cur = {
          text: cur.text + separator + next.text,
          bbox: {
            x: cur.bbox.x,
            y: newTop,
            width: newRight - cur.bbox.x,
            height: newBottom - newTop,
          },
          // Merged as they lie (no one shared angle): a pair that agrees keeps its angle for the next pass.
          ...(cur.rowAngle !== undefined && cur.rowAngle === next.rowAngle ? { rowAngle: cur.rowAngle } : {}),
          ...(cur.line !== undefined && cur.line === next.line ? { line: cur.line } : {}),
        };
      } else {
        result.push(cur);
        cur = { ...next, bbox: { ...next.bbox } };
      }
    }
    result.push(cur);
  }

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The OCR language: DESKTOP_TOUCH_OCR_LANG when set (and Windows has an OCR pack for it), otherwise the locale's
 * via Intl.DateTimeFormat().resolvedOptions().locale (on Windows, the regional-format locale).
 *
 * Returns DESKTOP_TOUCH_OCR_LANG as language-script-region (e.g. "en-US"), or the locale's primary tag (e.g. "ja") so
 * win-ocr.exe / Windows.Media.Ocr can resolve it against whichever language
 * packs the OS actually has installed. Falls back to "en" only when the locale
 * is empty (extremely rare; happens with stripped-down container images).
 */
export function detectOcrLanguage(): string {
  // Internal #460: DESKTOP_TOUCH_OCR_LANG picks the language for every OCR road (an English app on a Japanese
  // machine), unless an OCR with it showed that Windows has no pack for it: then the locale, as without it.
  const wanted = configuredOcrLanguage();
  if (wanted !== undefined && !ocrLanguageMissing.has(wanted.toLowerCase())) return wanted;
  const locale = Intl.DateTimeFormat().resolvedOptions().locale;
  const primary = locale.split("-")[0]?.toLowerCase();
  return primary || "en";
}

/** The environment variable that sets the OCR language (BCP-47, e.g. "en-US" or "en"). */
export const OCR_LANGUAGE_ENV = "DESKTOP_TOUCH_OCR_LANG";

/**
 * DESKTOP_TOUCH_OCR_LANG when it is a well-formed BCP-47 tag, canonicalised; else undefined. Checked here, before any
 * read, with the runtime's own BCP-47 parser: a tag Windows would refuse ("en-US-US") never reaches win-ocr, so no
 * read fails on it and nothing is decided from a failure (/code-review on #1106).
 */
function configuredOcrLanguage(): string | undefined {
  const raw = process.env[OCR_LANGUAGE_ENV]?.trim();
  if (!raw) return undefined;
  try {
    // Language, script and region only: extensions and variants ("-u-…", "en-US-posix") are not engine names, and
    // Windows' Language may refuse them (/code-review on #1106).
    const l = new Intl.Locale(Intl.getCanonicalLocales(raw)[0]!);
    return [l.language, l.script, l.region].filter((p) => p !== undefined).join("-");
  } catch {
    return undefined;
  }
}

/** Languages asked for by DESKTOP_TOUCH_OCR_LANG that an OCR read with another engine (no pack installed). */
const ocrLanguageMissing = new Set<string>();

/**
 * While DESKTOP_TOUCH_OCR_LANG is set but not in use — not a well-formed language tag, or with no OCR pack installed
 * (an OCR with it was read by another language's engine) — the reason, for every OCR reply to carry; null otherwise. Said on every reply rather than once: a
 * setting that is silently not in effect is the failure this switch exists to prevent (win2 and /code-review on #1106).
 */
export function ocrLanguageConfigNotice(): string | null {
  const raw = process.env[OCR_LANGUAGE_ENV]?.trim();
  if (!raw) return null;
  const wanted = configuredOcrLanguage();
  const using = detectOcrLanguage();
  if (wanted === undefined) {
    return `ocr_language_config_ignored: ${OCR_LANGUAGE_ENV}='${raw}' is not a language tag (like 'en-US'), so the server's OCR language is '${using}'.`;
  }
  if (ocrLanguageMissing.has(wanted.toLowerCase())) {
    return `ocr_language_config_ignored: Windows has no OCR engine for ${OCR_LANGUAGE_ENV}='${raw}', so the server's OCR language is '${using}'. ` +
      `Add the language's OCR pack (Settings > Time & language > Language & region > its options > Optical character recognition), then restart the server.`;
  }
  return null;
}

/**
 * Run Windows.Media.Ocr on a PNG image (provided as base64).
 * Returns `{ words, deskew? }`: the words with bounding boxes in IMAGE-LOCAL coordinates (the engine's deskewed frame),
 * and the engine's deskew beside them when it turned the image.
 */
export async function runOcr(pngBase64: string, language = detectOcrLanguage()): Promise<OcrRead> {
  if (!existsSync(EXE_PATH)) {
    throw new Error(
      `win-ocr.exe not found at ${EXE_PATH}. ` +
      `Run: cd tools/win-ocr && dotnet publish -c Release -o ../../bin/`
    );
  }
  const pngBytes = Buffer.from(pngBase64, "base64");
  const output = await runOcrExe(pngBytes, language, 20000);
  const parsed = JSON.parse(output) as {
    words?: OcrWord[]; error?: string; language?: unknown; textAngle?: unknown; imageWidth?: unknown; imageHeight?: unknown;
  };
  if (parsed.error) {
    // A well-formed DESKTOP_TOUCH_OCR_LANG tag Windows still refuses: said, naming the setting, instead of a bare
    // WinRT message. Nothing is dropped on an error — an error can be the image's too (/code-review on #1106).
    const wanted = configuredOcrLanguage();
    if (wanted !== undefined && wanted.toLowerCase() === language.toLowerCase()) {
      throw new Error(`Windows OCR refused ${OCR_LANGUAGE_ENV}='${process.env[OCR_LANGUAGE_ENV]?.trim()}' (${parsed.error.trim()}): unset it, or set a language Windows OCR supports such as 'en-US'.`);
    }
    throw new Error(parsed.error);
  }
  // Keyed case-blind; an exe that does not say clears the entry rather than leave another read's answer (agy on #961).
  if (typeof parsed.language === "string" && parsed.language !== "") {
    ocrEngineLanguage.set(language.toLowerCase(), parsed.language);
    // The configured language has no engine: later reads use the locale's (internal #460). This read already went
    // through win-ocr's own fallback, and its warning (ocrLanguageWarning) says so.
    const wanted = configuredOcrLanguage();
    // Another language, or another script of it (zh-Hant read by zh-Hans), counts; another region does not: an English
    // engine of another region (en-GB for en-US) still reads English better than the locale's, and ocrLanguageWarning
    // names the region (/code-review on #1106).
    if (wanted !== undefined && wanted.toLowerCase() === language.toLowerCase() && !sameLanguageAndScript(language, parsed.language)) {
      ocrLanguageMissing.add(wanted.toLowerCase());
    }
  }
  else ocrEngineLanguage.delete(language.toLowerCase());
  const words = withEngineLines(parsed.words ?? []);
  // An older win-ocr.exe sends no angle, and a straight read needs no turn: the rects are used as they are.
  const size = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  if (typeof parsed.textAngle === "number" && Number.isFinite(parsed.textAngle) && parsed.textAngle !== 0
      && size(parsed.imageWidth) && size(parsed.imageHeight)) {
    return { words, deskew: { textAngle: parsed.textAngle, imageWidth: parsed.imageWidth, imageHeight: parsed.imageHeight } };
  }
  return { words };
}

/**
 * win-ocr.exe sends each line's words in order, each with its line's word count (`lineWordCount`). Cut the list into
 * lines by those counts and number them (`OcrWord.line`, unique across reads); the counts themselves are not kept. When any count is
 * missing or the counts do not cut the list exactly (every word of a line carrying the same count), no word gets a
 * line, and mergeNearbyWords groups by height as before.
 */
function withEngineLines(raw: Array<OcrWord & { lineWordCount?: unknown; lineCharCount?: unknown }>): OcrWord[] {
  const words: OcrWord[] = raw.map(({ lineWordCount: _wc, lineCharCount: _cc, ...w }) => w);
  const lines: number[] = [];
  for (let i = 0, line = nextEngineLine; i < raw.length; line++) {
    const n = raw[i]!.lineWordCount;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || i + n > raw.length) return words;
    for (let k = i; k < i + n; k++) {
      if (raw[k]!.lineWordCount !== n) return words;
      lines.push(line);
    }
    i += n;
  }
  if (lines.length > 0) nextEngineLine = lines[lines.length - 1]! + 1;
  return words.map((w, i) => ({ ...w, line: lines[i] }));
}

/** Engine lines are numbered across reads, so words of two reads never share a line (/code-review on #1092). */
let nextEngineLine = 0;

/** The engine's deskew: the angle it turned the image by before reading, and the image's size. */
export interface OcrDeskew { textAngle: number; imageWidth: number; imageHeight: number }

/**
 * runOcr's words, in the engine's deskewed frame as win-ocr.exe gives them, with the deskew beside them when the
 * engine turned the image. Words are scaled and merged in that frame, where the engine's rows are level, and only the
 * merged rects are turned back onto the ink (`undoTextAngle`). A field beside the words, not a property on the array:
 * a copy of the array (map, filter, spread) dropped it silently, and the 10–30 px click offset came back with no type
 * error (internal #444).
 */
export interface OcrRead { words: OcrWord[]; deskew?: OcrDeskew }

/** How image-local OCR coordinates were mapped onto the words' coordinates: out = offset + image · scale. */
export interface OcrImageMap { scaleX: number; scaleY: number; offsetX: number; offsetY: number }

/**
 * Windows.Media.Ocr deskews the image before it reads it, and gives each word's rect in the deskewed image. On
 * straight UI it still finds an angle (±1.6° and more, changing with the image's scale: win2 on #1070's spike),
 * so a rect far from the centre lands 10–30 px off its ink, and a list's clickAt pressed the neighbouring item.
 * Each rect's centre is taken back into the image (`map`), rotated by +textAngle about the image's centre (y
 * down), and mapped out again; its size is kept, so for really tilted text only the centre is on the ink. The
 * turn is the same rigid move for every word and nothing is clamped: a word the engine read stands for ink inside
 * the image, so its turned centre is inside too, and a clamp would move one word off its row-mates for the later
 * merges that turn words level again (/code-review on #1079). Measured on 45 label reads: the distance to the ink centre went from a median of
 * 11.7 px to 0.5 px.
 *
 * Call it on words already merged in the engine's frame (mergeNearbyWords), where the rows are level: merging the
 * turned rects would join a tilted row's words into one tall rect and pull the next row in (/code-review on #1079).
 * Each turned word keeps the row direction, as it falls on its own coordinates, in `rowAngle`.
 */
export function undoTextAngle(words: OcrWord[], deskew: OcrDeskew | undefined, map: OcrImageMap): OcrWord[] {
  if (deskew === undefined || !Number.isFinite(deskew.textAngle) || deskew.textAngle === 0) return words;
  const { textAngle, imageWidth, imageHeight } = deskew;
  const t = (textAngle * Math.PI) / 180;
  const cos = Math.cos(t), sin = Math.sin(t);
  const ox = imageWidth / 2, oy = imageHeight / 2;
  // The row direction (cos, sin) mapped through a scale that may differ by axis.
  const rowAngle = (Math.atan2(sin * map.scaleY, cos * map.scaleX) * 180) / Math.PI;
  return words.map((w) => {
    const cx = (w.bbox.x + w.bbox.width / 2 - map.offsetX) / map.scaleX - ox;
    const cy = (w.bbox.y + w.bbox.height / 2 - map.offsetY) / map.scaleY - oy;
    const nx = ox + cx * cos - cy * sin;
    const ny = oy + cx * sin + cy * cos;
    const x = Math.round(map.offsetX + nx * map.scaleX - w.bbox.width / 2);
    const y = Math.round(map.offsetY + ny * map.scaleY - w.bbox.height / 2);
    return { ...w, bbox: { ...w.bbox, x, y }, rowAngle };
  });
}

/** The row angle every word shares, when they were turned back by `undoTextAngle`; else undefined (level as read). */
function sharedRowAngle(words: OcrWord[]): number | undefined {
  const angle = words[0]?.rowAngle;
  if (angle === undefined || !Number.isFinite(angle) || angle === 0) return undefined;
  return words.every((w) => w.rowAngle === angle) ? angle : undefined;
}

/** The word with its rect's centre turned by `deg` about (0, 0), its size kept, unrounded; `rowAngle` dropped. */
function turnCentre(w: OcrWord, deg: number): OcrWord {
  const t = (deg * Math.PI) / 180;
  const cx = w.bbox.x + w.bbox.width / 2, cy = w.bbox.y + w.bbox.height / 2;
  const nx = cx * Math.cos(t) - cy * Math.sin(t), ny = cx * Math.sin(t) + cy * Math.cos(t);
  const { rowAngle: _dropped, ...rest } = w;
  return { ...rest, bbox: { ...w.bbox, x: nx - w.bbox.width / 2, y: ny - w.bbox.height / 2 } };
}

function roundBox(w: OcrWord): OcrWord {
  const x = Math.round(w.bbox.x), y = Math.round(w.bbox.y);
  return { ...w, bbox: { x, y, width: Math.round(w.bbox.x + w.bbox.width) - x, height: Math.round(w.bbox.y + w.bbox.height) - y } };
}

/**
 * internal #357: the language Windows actually read with, by the language asked for. Windows.Media.Ocr has
 * one engine per installed OCR pack, and win-ocr falls back to a profile language when the one asked for
 * has none — 'en' on a Japanese machine without the English pack reads with 'ja', which garbles Latin
 * text in places. Unknown (an older win-ocr.exe that does not say) is left out, not guessed.
 */
const ocrEngineLanguage = new Map<string, string>();

/** The engine language the last OCR for `requested` used, or undefined when win-ocr did not say. */
export function ocrLanguageUsed(requested: string): string | undefined {
  return ocrEngineLanguage.get(requested.toLowerCase());
}

/** Macrolanguages Windows names by an individual language: Norwegian 'no' is served by the 'nb' engine. */
const OCR_LANGUAGE_ALIASES: Record<string, string> = { no: "nb" };

/** The two primary subtags differ only by an alias ('no' and 'nb'): the same engine, not a fallback (/code-review on #1106). */
function aliasOnly(requested: string, used: string): boolean {
  const p = (t: string) => t.toLowerCase().split("-")[0]!;
  return p(requested) !== p(used) && (OCR_LANGUAGE_ALIASES[p(requested)] ?? p(requested)) === (OCR_LANGUAGE_ALIASES[p(used)] ?? p(used));
}

/**
 * The same language and script, regions aside, with the script each tag implies (`zh-TW` is Hant, `zh-Hans-CN` Hans;
 * `sr` is Cyrl): another region of the same language and script reads it, another script does not (/code-review on
 * #1106). A tag the runtime cannot parse compares by its primary subtag.
 */
function sameLanguageAndScript(requested: string, used: string): boolean {
  const key = (tag: string): string => {
    try {
      const m = new Intl.Locale(tag).maximize();
      return `${OCR_LANGUAGE_ALIASES[m.language] ?? m.language}-${m.script ?? ""}`;
    } catch {
      const p = tag.toLowerCase().split("-")[0]!;
      return `${OCR_LANGUAGE_ALIASES[p] ?? p}-`;
    }
  };
  return key(requested) === key(used);
}

/**
 * The same language when one tag extends the other ('en' and 'en-US', 'zh' and 'zh-Hans-CN'). Script subtags
 * are set aside first, since Windows names its engines with them and callers mostly do not: 'zh-CN' read by
 * 'zh-Hans-CN' is the same (agy on #961). A region the engine does not cover is not ('zh-TW' read by
 * 'zh-Hans-CN'): that text is misread (gate 2 on #961).
 */
function sameOcrLanguage(requested: string, used: string): boolean {
  const isScript = (part: string, i: number): boolean => i > 0 && /^[a-z]{4}$/.test(part);
  const scriptOf = (tag: string): string | undefined => tag.toLowerCase().split("-").find(isScript);
  // A script both name and that differs is another engine: 'zh-Hant' read by 'zh-Hans-CN' (codex on #961).
  const rs = scriptOf(requested);
  const us = scriptOf(used);
  if (rs !== undefined && us !== undefined && rs !== us) return false;
  const norm = (tag: string): string =>
    tag.toLowerCase().split("-").filter((part, i) => !isScript(part, i)).join("-");
  const r = norm(requested);
  const u = norm(used);
  return r === u || u.startsWith(r + "-") || r.startsWith(u + "-");
}

/**
 * A warning when the last OCR for `requested` was read with another language's engine, else null. Call it
 * only after an OCR in the same call, so it describes that read.
 */
export function ocrLanguageWarning(requested: string): string | null {
  const used = ocrEngineLanguage.get(requested.toLowerCase());
  if (used === undefined || (sameOcrLanguage(requested, used) || (sameLanguageAndScript(requested, used) && aliasOnly(requested, used)))) {
    // Read with the server's own language while DESKTOP_TOUCH_OCR_LANG is set but not in use, or asked for that tag
    // and it was dropped during this read (its pack is missing: the read itself found it): why (internal #460).
    const asked = requested.toLowerCase();
    return asked === detectOcrLanguage().toLowerCase() || ocrLanguageMissing.has(asked) ? ocrLanguageConfigNotice() : null;
  }
  // Read with another engine — and, when the server's language was asked for while the setting is not in use, why
  // that was the language asked for.
  const notice = requested.toLowerCase() === detectOcrLanguage().toLowerCase() ? ocrLanguageConfigNotice() : null;
  const fallback = `ocr_language_fallback: no Windows OCR pack is installed for '${requested}', so the text was read ` +
    `with the '${used}' engine and may be misread. The user can add the pack in Settings > Time & language > ` +
    `Language & region > the language's options > Optical character recognition.`;
  return notice !== null ? `${fallback} ${notice}` : fallback;
}

/** Test seam: forget what win-ocr reported. */
export function _resetOcrLanguageUsedForTest(): void {
  ocrEngineLanguage.clear();
  ocrLanguageMissing.clear();
}

/** Internal #457: the warning when a WGC frame could not be placed and its words went through the window rect. */
export const FRAME_UNMAPPED_WARNING =
  "The capture's visible frame could not be placed (the window moved or resized, its frame could not be read, or the " +
  "capture's size did not match it), so the OCR positions were mapped through the window rectangle and may be off by " +
  "its invisible border (about 7 px at 100% scaling, more at higher): read again; if this stays, take positions from " +
  "desktop_discover (UI Automation) or allow for the border.";

/**
 * Capture an OCR result from an explicit window handle (no title-based lookup).
 *
 * Use this when you have already resolved the target hwnd and need subsequent
 * OCR captures to stay bound to the same window — even if title fragments
 * collide with other windows or z-order changes between calls. The caller is
 * responsible for supplying the window's screen-coordinate region (typically
 * obtained at the same time the hwnd was resolved).
 */
export async function recognizeWindowByHwnd(
  hwnd: unknown,
  region: { x: number; y: number; width: number; height: number },
  language = detectOcrLanguage(),
): Promise<{ words: OcrWord[]; origin: { x: number; y: number }; frameUnmapped?: true }> {
  // R3 tool-exclusion: parity with runSomPipeline — refuse to capture+OCR a key-locker window by
  // explicit hwnd (defense-in-depth; the current caller passes a focus-derived, already-filtered
  // hwnd, but the guard keeps this by-hwnd capture primitive from becoming a future bypass). Only a
  // non-null handle (a null handle is never the locker; see the runSomPipeline null-sentinel note).
  if (hwnd != null && isExcludedWindowHandle(hwnd)) {
    throw new WindowExcludedError(`recognizeWindowByHwnd: target window is tool-excluded (key locker)`);
  }
  // Internal #247: a frozen app's capture is its last frame; do not read it as the window now.
  refuseIfFrozen(hwnd, "recognizeWindowByHwnd");
  const origin = { x: region.x, y: region.y };

  // Use PrintWindow (PW_RENDERFULLCONTENT) so the window is captured correctly
  // even when it is behind other windows (e.g. Claude Code covering Paint).
  const captured = await captureWindowBackground(hwnd, ocrCaptureOptions(hwnd));

  // Internal #246: a WGC frame covers the visible frame, not the rect (7 px inside it on win2's
  // machine); map its words through what it covers. Unreadable, moved, or not the capture's shape →
  // the rect, as before. The shape is the frame's own size: the OCR scale rounds each side on its own, and
  // on a short window that alone is past the 0.5 % the check allows (/code-review on #1085).
  const mapped = capturedFrameRect(hwnd, captured.source, region, captured.sourceSize ?? captured);
  const frame = mapped ?? region;
  origin.x = frame.x;
  origin.y = frame.y;

  // Scale factors: the image is scaled for OCR (`ocrReadScale`, usually up), OCR bboxes are in image coords
  const scaleX = frame.width / captured.width;
  const scaleY = frame.height / captured.height;

  const { words: rawWords, deskew } = await runOcr(captured.base64, language);

  // Convert image-local coords → window-local screen coords
  const scaledWords: OcrWord[] = rawWords.map((w) => ({
    ...w, // the engine's line with the text (internal #454)
    bbox: {
      x: Math.round(w.bbox.x * scaleX),
      y: Math.round(w.bbox.y * scaleY),
      width: Math.max(1, Math.round(w.bbox.width * scaleX)),
      height: Math.max(1, Math.round(w.bbox.height * scaleY)),
    },
  }));

  // Merge adjacent characters that Windows OCR split into individual words, in the engine's frame; then turn the
  // merged rects back onto the ink.
  const words = undoTextAngle(mergeNearbyWords(scaledWords), deskew, { scaleX, scaleY, offsetX: 0, offsetY: 0 });
  // A WGC frame mapped through the rect is off by the border (~7 px; internal #457): said, not silent.
  return { words, origin, ...(mapped === null && captured.source === "wgc" && { frameUnmapped: true as const }) };
}

/** Windows OCR reads UI text best at about 1.5× its size on a 96-dpi screen (win2 on #1070's spike: 80 labels). */
const OCR_UPSCALE_AT_96_DPI = 1.5;
/** `OcrEngine.MaxImageDimension`: one pixel more on a side and the whole read fails (win2). */
const OCR_MAX_SIDE = 10_000;
/** A 4K window at 96 dpi read at 1.5× is 17.8 MP: ~590 ms and ~250 MB in win-ocr.exe (win2). Beyond, the image shrinks. */
const OCR_MAX_MEGAPIXELS = 18;

/**
 * The factor a window image of `width`×`height` is scaled by before OCR. Text is drawn `dpi`/96 times as large on a
 * scaled display, so the 1.5× that suits 96 dpi falls to 1× at 144 dpi (win2: on text already that large, more
 * upscaling only turned exact reads into near ones); it is never below 1 for that reason. The engine's side limit
 * and a megapixel budget can bring it lower, below 1 for a huge window.
 *
 * Before: every OCR read took the window downscaled to 1280 px, and on a maximized window that lost 35 of 80
 * labels (a 9pt form read nothing); at native ×1.5, 4 (win2 on #1070's spike).
 */
export function ocrReadScale(width: number, height: number, dpi: number): number {
  if (!(width > 0) || !(height > 0)) return 1;
  const textScale = Number.isFinite(dpi) && dpi > 0 ? dpi / 96 : 1;
  const wanted = Math.max(1, OCR_UPSCALE_AT_96_DPI / textScale);
  const bySide = OCR_MAX_SIDE / Math.max(width, height);
  const byArea = Math.sqrt((OCR_MAX_MEGAPIXELS * 1_000_000) / (width * height));
  // Rounded down a little so the scaled image's rounded size stays within both limits.
  return Math.min(wanted, Math.floor(Math.min(bySide, byArea) * 1000) / 1000);
}

/** Capture options for an OCR read of `hwnd`: native pixels, scaled by `ocrReadScale` for the window's dpi. */
export function ocrCaptureOptions(hwnd: unknown): { scaleBy: (width: number, height: number) => number } {
  const dpi = getWindowDpi(hwnd);
  return { scaleBy: (width, height) => ocrReadScale(width, height, dpi) };
}

/**
 * Capture a window and run OCR on it (title-based lookup wrapper).
 *
 * Resolves the window by title fragment via enumWindowsInZOrder, then delegates
 * to recognizeWindowByHwnd. Prefer recognizeWindowByHwnd when calling repeatedly
 * against the same window so the result cannot drift to a different window
 * sharing the same title fragment.
 */
export async function recognizeWindow(
  windowTitle: string,
  language = detectOcrLanguage()
): Promise<{ words: OcrWord[]; origin: { x: number; y: number }; frameUnmapped?: true }> {
  const wins = enumWindowsInZOrder();
  const win = wins.find((w) => w.title.toLowerCase().includes(windowTitle.toLowerCase()));
  if (!win) throw new Error(`Window not found: "${windowTitle}"`);
  return recognizeWindowByHwnd(win.hwnd, win.region, language);
}

/**
 * Reconstruct lines of text from OCR words: one text line per visual row, its words left to right. Rows are the
 * engine's lines (several on one row joined with a space), or for words without one, clustered on y-midpoint. Used by
 * terminal({action:'read'}) OCR fallback to keep the 2D structure intact (so sinceMarker stays comparable across
 * UIA / OCR sources).
 */
export function ocrWordsToLines(words: OcrWord[]): string {
  if (words.length === 0) return "";
  // Rows are found in the engine's frame, where they are level (see mergeNearbyWords).
  const angle = sharedRowAngle(words);
  const level = angle === undefined ? words : words.map((w) => turnCentre(w, -angle));
  // The engine's lines where the words have them (internal #455, as mergeNearbyWords: #454); a row the engine
  // split into several lines (a prompt and a right-aligned status) stays one text line (/code-review on #1092).
  return rowsTopToBottom(linesOf(level))
    .map((row) => row.map((line) => [...line].sort((a, b) => a.bbox.x - b.bbox.x).map((w) => w.text).join(" ")).join(" "))
    .join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// UIA dictionary snap-correction
// ─────────────────────────────────────────────────────────────────────────────

/** Row-buffer Levenshtein — O(min(m,n)) space. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  // Keep the shorter string in the inner loop (row buffer = b.length + 1)
  const [s, t] = a.length <= b.length ? [a, b] : [b, a];
  const row = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    let prev = i - 1;
    row[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const temp = row[j];
      row[j] = s[i - 1] === t[j - 1] ? prev : 1 + Math.min(prev, row[j], row[j - 1]!);
      prev = temp;
    }
  }
  return row[t.length]!;
}

function bboxCenterDist(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): number {
  const dx = (a.x + a.width / 2) - (b.x + b.width / 2);
  const dy = (a.y + a.height / 2) - (b.y + b.height / 2);
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Snap OCR words toward the nearest matching entry in a UIA-derived dictionary.
 * Improves recognition of broken words (e.g. "こ一AMPLE-SIJPPORT" → "EXAMPLE-SUPPORT")
 * when the correct label exists in the UIA element tree.
 *
 * Matching priority (tie-breaking order):
 *   1. Exact match (NFKC + lowercase) — no correction applied (word already correct)
 *   2. Levenshtein distance (ascending) — minimum edit distance wins
 *   3. Rect distance (ascending) — when two entries share the same Levenshtein distance
 *
 * NOTE: Caller must ensure words[].bbox and dictionary[].rect share the same
 * coordinate space (both screen-absolute or both window-local).
 * No coordinate transformation happens inside this function.
 *
 * @param words       OCR words to correct.
 * @param dictionary  UIA-derived labels to snap toward.
 * @param opts        maxDistance (default min(2, ⌈len×0.2⌉)), localityPx (default 200).
 */
export function snapToDictionary(
  words: OcrWord[],
  dictionary: OcrDictionaryEntry[],
  opts?: { maxDistance?: number; localityPx?: number },
): OcrWord[] {
  if (words.length === 0 || dictionary.length === 0) return words;

  const localityPx = opts?.localityPx ?? 200;

  // Pre-normalise dictionary; skip labels that are too short or become empty after normalisation
  type NormEntry = { entry: OcrDictionaryEntry; norm: string };
  const normDict: NormEntry[] = dictionary
    .filter((e) => e.label.length >= 2)
    .map((e) => ({ entry: e, norm: e.label.normalize("NFKC").toLowerCase() }))
    .filter((ne) => ne.norm.length >= 2);

  if (normDict.length === 0) return words;

  return words.map((word) => {
    const normText = word.text.normalize("NFKC").toLowerCase();
    const maxDist = opts?.maxDistance ?? Math.min(2, Math.ceil(normText.length * 0.2));

    let bestEntry: OcrDictionaryEntry | null = null;
    let bestLev = Infinity;
    let bestRectDist = Infinity;

    for (const { entry, norm: normLabel } of normDict) {
      // Locality filter (O(1)) — runs before Levenshtein to cheaply prune the search
      if (entry.rect !== undefined) {
        const d = bboxCenterDist(word.bbox, entry.rect);
        if (d > localityPx) continue;
      }

      // Exact match after normalisation: word is semantically correct.
      // If the raw text already equals the label (e.g. same halfwidth ASCII) → no-op.
      // If they differ visually (e.g. fullwidth ＡBC vs halfwidth ABC) → correct the form.
      if (normLabel === normText) {
        if (entry.label === word.text) return word;
        return { ...word, text: entry.label, _correctedFrom: word.text };
      }

      // Early termination: length difference exceeds maxDist → Levenshtein lower bound
      if (Math.abs(normLabel.length - normText.length) > maxDist) continue;

      const lev = levenshtein(normText, normLabel);
      if (lev > maxDist) continue;

      // Tie-breaking: prefer minimum Levenshtein, then minimum rect distance
      const rectDist = entry.rect !== undefined ? bboxCenterDist(word.bbox, entry.rect) : Infinity;
      if (
        lev < bestLev ||
        (lev === bestLev && rectDist < bestRectDist)
      ) {
        bestLev = lev;
        bestRectDist = rectDist;
        bestEntry = entry;
      }
    }

    if (bestEntry === null) return word;

    // Apply correction: keep all existing fields (bbox, rowAngle, etc.)
    return { ...word, text: bestEntry.label, _correctedFrom: word.text };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// OCR confidence calibration
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true when the word text shows patterns strongly associated with
 * OCR glyph-confusion errors observed on Outlook PWA and similar sparse-UIA targets:
 * CJK mixed with ASCII letters or digits, CJK brackets mixed with them, circled digits.
 * Pure ASCII is never flagged (internal #454: the lookalike count l/I/1, O/0, S/5 was removed).
 */
export function hasGlyphConfusion(t: string): boolean {
  if (/[぀-ヿ一-鿿　-〿]/.test(t) && /[A-Za-z0-9]/.test(t)) return true;
  if (/[「」【】〔〕]/.test(t) && /[A-Za-z0-9]/.test(t)) return true;
  if (/[①-⓿]/.test(t)) return true;
  // No count of lookalike ASCII (l/I/1, O/0, S/5 with letters and digits): on win2's real-app reads it fired on 5
  // correct reads (product names: "AMD Ryzen 7 5700X", "RM5R-G60S", "admin01") and 1 garbled one (internal #454).
  return false;
}

/**
 * Calibrated OCR confidence score replacing the flat 0.7 placeholder.
 *
 * There is no penalty for a line's word density (win-ocr.exe's lineWordCount / lineCharCount, which it still sends).
 * One was written for over-split garbled ASCII lines but never ran: every road dropped the counts when it scaled the
 * words (internal #442). Measured once the counts reached it (win2): Windows OCR gives Japanese one word per character
 * with a space between each, and spaced page numbers ("1 2 3 4 5 6") read as a dense line, so it lowered correct
 * reads and put the dotByDot suggestion on correct digits, while most garbled reads it was meant for kept their score.
 */
export function calibrateOcrConfidence(word: OcrWord): number {
  const t = word.text;
  if (/�/.test(t)) return 0.2;
  let score = 0.7;
  if (t.length === 1) score *= 0.85;
  if (/^[A-Za-z0-9]{2,3}$/.test(t)) score *= 0.90;
  if (/[ -¿ -⁯]/.test(t)) score *= 0.65;
  if (word.bbox.height < 10) score *= 0.80;
  if (hasGlyphConfusion(t)) score *= 0.70;
  return Math.round(Math.min(1, Math.max(0, score)) * 100) / 100;
}

/**
 * Convert OCR words (with window-local bboxes + origin) into ActionableElements.
 * clickAt is in absolute screen coordinates.
 */
export function ocrWordsToActionable(
  words: OcrWord[],
  origin: { x: number; y: number }
): ActionableElement[] {
  const result: ActionableElement[] = [];
  for (const word of words) {
    if (!word.text.trim()) continue;
    const { bbox } = word;
    const confidence = calibrateOcrConfidence(word);
    const suggest = confidence < 0.55
      ? "Use dotByDot screenshot or browser_eval for verification"
      : undefined;

    result.push({
      action: "click",
      name: word.text,
      type: "OcrText",
      clickAt: {
        x: Math.round(origin.x + bbox.x + bbox.width / 2),
        y: Math.round(origin.y + bbox.y + bbox.height / 2),
      },
      region: {
        x: origin.x + bbox.x,
        y: origin.y + bbox.y,
        width: bbox.width,
        height: bbox.height,
      },
      source: "ocr",
      confidence,
      ...(suggest ? { suggest } : {}),
    });
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Set-of-Mark pipeline (Step 3 + Step 5 — Hybrid Non-CDP)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One UI element produced by the SoM pipeline.
 * `clickAt` and `region` are in **absolute screen coordinates**.
 */
export interface SomElement {
  /** Sequential 1-based ID matching the badge drawn on the SoM image. */
  id: number;
  /** Merged text label (after word clustering). */
  text: string;
  /** Absolute screen coordinates of the element centre — pass to mouse_click. */
  clickAt: { x: number; y: number };
  /** Absolute screen bounding rectangle. */
  region: { x: number; y: number; width: number; height: number };
  /**
   * Aggregated OCR confidence (minimum of constituent word scores).
   * Present when the SoM pipeline had access to word-level confidence values.
   * Used by ocr-provider to propagate quality signals to UiEntityCandidate.
   */
  confidence?: number;
}

export interface SomPipelineResult {
  /** Annotated SoM image (PNG base64). null when Rust draw_som_labels unavailable. */
  somImage: { base64: string; mimeType: "image/png" } | null;
  /** Structured element list with ID-to-coordinate mapping. */
  elements: SomElement[];
  /**
   * The word spans before the element pass joins neighbours (stage 1, gap 12 px), screen-absolute. Absent on the early
   * returns that read nothing.
   */
  spans?: Array<{
    text: string; clickAt: { x: number; y: number }; region: { x: number; y: number; width: number; height: number };
    /** The OCR rows' direction where the read was tilted (`OcrWord.rowAngle`): rows are grouped along it. */
    rowAngle?: number;
  }>;
  /** Upscale factor used during OCR preprocessing (for debugging). */
  preprocessScale: number;
  /**
   * Screen position of the SoM image's top-left pixel (the captured window's, or its ROI's), and the window's rect read
   * at the same moment, before the capture and the OCR. Absent when the window could not be placed (its elements are
   * then image-local).
   */
  origin?: { x: number; y: number };
  windowRect?: { x: number; y: number; width: number; height: number };
  /** Full title of the resolved window. When hwnd is passed, reflects the window's current title rather than the windowTitle argument. */
  resolvedWindowTitle: string;
  /**
   * HWND (decimal string) of the window whose pixels were captured — the one this
   * pipeline resolved the title to, or the caller's hwnd when it supplied one.
   *
   * ADR-029: consumers record it as the entity's origin so the viewport gate can
   * check a stable identity instead of re-resolving the title at act time, where
   * a Z-order change between discovery and act could select a different window.
   * Absent only when capture never got as far as resolving a window.
   */
  resolvedHwnd?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Preprocessing policy
// ─────────────────────────────────────────────────────────────────────────────

const OOM_THRESHOLD_MP = 8;
const AUTO_DPI_THRESHOLD = 144;   // 150% scaling — conservative baseline
const AGGRESSIVE_DPI_THRESHOLD = 168; // 175% scaling — aggressive limit

/**
 * Decide the effective upscale factor to apply before OCR, based on the
 * preprocessing policy, base scale, image megapixels, and window DPI.
 *
 * OOM guard (megapixels > 8 → scale=1) is always applied regardless of policy.
 *
 * @param policy      "auto" | "aggressive" | "minimal"
 * @param baseScale   Caller-specified base scale (1..4).
 * @param megapixels  Captured image area in megapixels (width×height / 1_000_000).
 * @param windowDpi   Logical DPI of the target window (96 = 100%).
 */
export function decideEffectiveScale(
  policy: "auto" | "aggressive" | "minimal",
  baseScale: number,
  megapixels: number,
  windowDpi: number,
): number {
  if (policy === "minimal") return 1;
  if (megapixels > OOM_THRESHOLD_MP) return 1; // OOM guard — same for all policies
  if (policy === "aggressive") {
    return windowDpi >= AGGRESSIVE_DPI_THRESHOLD ? 1 : baseScale;
  }
  // "auto" — original behaviour
  return windowDpi >= AUTO_DPI_THRESHOLD ? 1 : baseScale;
}

/**
 * Cluster merged OCR words into UI element groups and assign sequential IDs.
 *
 * Applies a second pass of `mergeNearbyWords` with a larger gap threshold
 * (`elementGapThreshold`, default 35px) to join words that form a single
 * clickable element (e.g., "Save As", "検索 ボタン").
 *
 * The result is a flat array of `SomElement` ordered top→bottom, left→right. Words of different engine lines
 * (`OcrWord.line`) are not joined, even within the gap: the engine puts separate items on separate lines, so an
 * icon stays apart from its label (internal #454). The exception is a Japanese label the engine splits over two lines on
 * one row whose halves almost touch, which the word pass joins (internal #456).
 */
export function clusterOcrWords(words: OcrWord[], elementGapThreshold = 35): SomElement[] {
  // Reuse the merge logic with a wider gap to produce element-level groups.
  const clustered = mergeNearbyWords(words, elementGapThreshold);

  return clustered
    .filter((w) => w.text.trim().length > 0)
    .map((w, i): SomElement => {
      const conf = calibrateOcrConfidence(w);
      return {
        id: i + 1,
        text: w.text.trim(),
        clickAt: {
          x: Math.round(w.bbox.x + w.bbox.width / 2),
          y: Math.round(w.bbox.y + w.bbox.height / 2),
        },
        region: {
          x: w.bbox.x,
          y: w.bbox.y,
          width: w.bbox.width,
          height: w.bbox.height,
        },
        confidence: conf,
      };
    });
}

/**
 * The windows a title names, by the OCR lane's rule: plain case-insensitive substring, in Z-order.
 * The first of them is the one the OCR lane reads (ADR-029: this find is the authority on which window
 * a visual-only entity came from); discover's frozen test when UIA could not read the target looks at
 * all of them (internal #288).
 */
export function findOcrWindowsByTitle(windowTitle: string): WindowZInfo[] {
  const wanted = windowTitle.toLowerCase();
  return enumWindowsInZOrder().filter((w) => w.title.toLowerCase().includes(wanted));
}

/**
 * Full UIA-Blind SoM pipeline for a single window.
 *
 * Steps:
 *  1. Capture raw RGBA via PrintWindow (background-safe, no focus steal).
 *  2. Preprocess via Rust `preprocessImage` (or sharp fallback):
 *     upscale `scale`× + grayscale + contrast stretch.
 *  3. Encode preprocessed buffer to PNG → feed to win-ocr.exe.
 *  4. Scale OCR bbox coords back to original image space (÷ scale).
 *  5. Convert image-local coords → absolute screen coords (+ origin).
 *  6. `mergeNearbyWords` → `clusterOcrWords` → `SomElement[]`.
 *  7. Render SoM image via Rust `drawSomLabels` (or skip if unavailable).
 *  8. Return `{ somImage, elements, preprocessScale, resolvedWindowTitle }`.
 *
 * @param windowTitle      Partial window title (same matching convention as UIA calls).
 * @param hwnd             Optional HWND (bigint) — uses enumWindowsInZOrder when null.
 * @param ocrLang          BCP-47 language tag (default: DESKTOP_TOUCH_OCR_LANG, else the system locale).
 * @param scale            Base upscale factor for OCR preprocessing: 1..4 (default 2).
 * @param preprocessPolicy Controls effective scale selection strategy (default "auto").
 *   "auto"       — current behaviour: clamp to 1 on OOM (>8MP) or high-DPI (≥144dpi).
 *   "aggressive" — relax DPI clamp to 168dpi; auto-promotes adaptive=true.
 *   "minimal"    — always scale=1 regardless of DPI/OOM.
 * @param adaptive   When true, apply Sauvola adaptive binarization after contrast stretch.
 *   Automatically promoted to true when preprocessPolicy="aggressive".
 *   Ignored (warning logged) when Rust native engine is unavailable.
 * @param dictionary UIA-derived label dictionary for snap-correction (commit 2-4).
 *   Applied to screen-absolute words between mergeNearbyWords and clusterOcrWords.
 *   Caller must provide screen-absolute rects (same space as OcrWord.bbox after origin offset).
 */
export async function runSomPipeline(
  windowTitle: string,
  hwnd?: bigint | null,
  ocrLang = detectOcrLanguage(),
  scale = 2,
  preprocessPolicy: "auto" | "aggressive" | "minimal" = "auto",
  adaptive = false,
  dictionary: OcrDictionaryEntry[] = [],
  // ADR-024 Seed-2 S4 — optional image-local ROI to OCR a sub-region of the
  // captured window instead of the whole window (visual-only post-action ROI
  // crop). MUST be the LAST positional param: existing callers pass `dictionary`
  // positionally, so inserting `roi` earlier would shift their args and break
  // byte-equality. Omitted by every existing caller → full-window OCR unchanged.
  roi?: Rect,
): Promise<SomPipelineResult> {
  // ── Locate window & capture raw RGBA ───────────────────────────────────────
  let targetHwnd: unknown = hwnd ?? null;
  let origin = { x: 0, y: 0 };
  // The window's rect at the moment its origin was read (null: not placed, origin stays 0,0).
  let placedRect: { x: number; y: number; width: number; height: number } | null = null;
  let resolvedWindowTitle = windowTitle;
  const resolvedHwndOf = (h: unknown): string | undefined =>
    typeof h === "bigint" || typeof h === "number" ? String(h) : undefined;

  // R3 tool-exclusion backstop: refuse to OCR a key-locker window reached by EXPLICIT hwnd. The
  // title-only branch below already relies on the filtered enumWindowsInZOrder (the locker is not
  // in it), but an explicit hwnd bypasses that search entirely (line ~713 only reads its origin).
  // This is the definitive guard for every OCR-read caller (discover, screenshot som, roiCapture,
  // ocr-adapter) regardless of how the hwnd was obtained. Short-circuits when no locker is alive.
  //
  // Guard ONLY a non-null hwnd: for title-only calls `targetHwnd` is null and
  // `isExcludedWindowHandle(null)` fails closed → true, which would wrongly refuse every title-only
  // OCR while any locker is alive (Codex P2). A null handle is never the locker anyway — the
  // filtered enumerator handles the title case.
  if (targetHwnd != null && isExcludedWindowHandle(targetHwnd)) {
    throw new WindowExcludedError(`runSomPipeline: target window is tool-excluded (key locker)`);
  }

  if (!targetHwnd) {
    // ADR-029: this find IS the authority on which window a visual-only entity
    // came from — plain case-insensitive substring, first hit in Z-order. The
    // resolved handle is returned so consumers can record it as the entity's
    // origin instead of re-running this search at act time.
    const win = findOcrWindowsByTitle(windowTitle)[0];
    if (!win) throw new Error(`runSomPipeline: window not found: "${windowTitle}"`);
    targetHwnd = win.hwnd;
    origin = { x: win.region.x, y: win.region.y };
    placedRect = { ...win.region };
    resolvedWindowTitle = win.title;
  } else {
    // Resolve origin from enumWindowsInZOrder for the known hwnd
    const wins = enumWindowsInZOrder();
    const win  = wins.find((w) => w.hwnd === targetHwnd);
    // The list leaves untitled windows out; the handle's own rect still places one (gate 2 on #963).
    const rect = win ? null : getWindowRectByHwnd(targetHwnd);
    if (win) {
      origin = { x: win.region.x, y: win.region.y };
      placedRect = { ...win.region };
      resolvedWindowTitle = win.title;
    } else if (rect !== null) {
      origin = { x: rect.x, y: rect.y };
      placedRect = { ...rect };
    } else {
      console.error(
        `[SoM] WARNING: hwnd provided but window not found in enumWindowsInZOrder ` +
        `(hwnd=${String(targetHwnd)}). Screen coordinates will be image-local (origin=0,0). ` +
        `The window may be minimized or on a different virtual desktop.`,
      );
    }
  }

  // `let` (not `const`) so the optional ROI crop below can reassign these +
  // the `origin` offset, after which the ENTIRE downstream pipeline (scale,
  // preprocess, OCR, image-local→screen conversion, SoM label placement)
  // operates on the cropped buffer transparently — no other change needed.
  // Internal #247: a frozen app's capture is its last frame; do not read it as the window now.
  refuseIfFrozen(targetHwnd, "runSomPipeline");
  let { data: rawData, width, height } = printWindowToBuffer(targetHwnd);
  // printWindowToBuffer returns RGBA (4 channels)

  // ── ADR-024 Seed-2 S4 — optional ROI crop ──────────────────────────────────
  // When a ROI is supplied (image-local, = window-relative from S3b), crop the
  // captured buffer to it and shift `origin` by the clamped crop offset so the
  // `origin + bbox` screen-absolute conversion still lands entities at their
  // true screen coordinates (acceptance ②: a ROI-crop entity has the same
  // screen-abs rect a full-window OCR would have produced).
  if (roi) {
    const cropped = cropRgbaToRoi(rawData, width, height, roi);
    if (cropped === null) {
      // ROI does not overlap the captured buffer → nothing to OCR.
      return { somImage: null, elements: [], preprocessScale: scale, resolvedWindowTitle, resolvedHwnd: resolvedHwndOf(targetHwnd) };
    }
    rawData = cropped.data;
    width = cropped.width;
    height = cropped.height;
    origin = { x: origin.x + cropped.x, y: origin.y + cropped.y };
  }

  const _somT0 = performance.now();

  // ── Scale decision via preprocessPolicy ─────────────────────────────────────
  // OOM guard and DPI clamp are delegated to decideEffectiveScale().
  // "auto"       — original thresholds (OOM>8MP or DPI≥144 → scale=1)
  // "aggressive" — relaxed DPI clamp to 168dpi (175% scaling)
  // "minimal"    — always scale=1
  const megapixels = (width * height) / 1_000_000;
  const windowDpi = getWindowDpi(targetHwnd);
  const effectiveScale = decideEffectiveScale(preprocessPolicy, scale, megapixels, windowDpi);
  console.error(
    `[SoM] scale: policy=${preprocessPolicy} base=${scale} mp=${megapixels.toFixed(1)} dpi=${windowDpi}` +
    ` (${Math.round(windowDpi / 96 * 100)}%) → effectiveScale=${effectiveScale}`,
  );

  // ── Step 2: Preprocess (upscale + grayscale + contrast [+ optional Sauvola]) ──
  // "aggressive" policy auto-promotes adaptive binarization — the relaxed DPI clamp
  // means we're processing denser pixels where Sauvola's local thresholding helps.
  const effectiveAdaptive = preprocessPolicy === "aggressive" ? true : adaptive;

  let preprocessedData: Buffer;
  let outW: number;
  let outH: number;

  const _tPreStart = performance.now();
  if (nativeEngine?.preprocessImage) {
    const res = await nativeEngine.preprocessImage({
      data: rawData,
      width,
      height,
      channels: 4,
      scale: effectiveScale,
      adaptive: effectiveAdaptive,
    });
    preprocessedData = res.data as Buffer;
    outW = res.width;
    outH = res.height;
  } else {
    // sharp fallback: grayscale + bilinear upscale (matches Rust bilinear_resize_u8)
    if (effectiveAdaptive) {
      console.error("[SoM] adaptive=true requested but Rust native engine unavailable — skipping Sauvola");
    }
    const { data, info } = await sharp(rawData, { raw: { width, height, channels: 4 } })
      .grayscale()
      .resize({ width: width * effectiveScale, height: height * effectiveScale, kernel: "mitchell" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    preprocessedData = data;
    outW = info.width;
    outH = info.height;
  }
  console.error(`[SoM] preprocess: ${(performance.now() - _tPreStart).toFixed(1)}ms  (${width}×${height} → ${outW}×${outH}, effectiveScale=${effectiveScale})`);

  // ── Step 3: OCR on preprocessed PNG ────────────────────────────────────────
  const pngBuffer = await sharp(preprocessedData, {
    raw: { width: outW, height: outH, channels: 1 },
  })
    .png({ compressionLevel: 1 })
    .toBuffer();

  const _tOcrStart = performance.now();
  const { words: rawWords, deskew } = await runOcr(pngBuffer.toString("base64"), ocrLang);
  console.error(`[SoM] win-ocr: ${(performance.now() - _tOcrStart).toFixed(1)}ms  (${rawWords.length} words)`);

  // ── Scale OCR coords back to original image space (÷ effectiveScale) ────────
  // Use effectiveScale (not scale) — DPI/OOM guards may have clamped it to 1.
  const scaledWords: OcrWord[] = rawWords.map((w) => ({
    ...w, // the engine's line with the text (internal #454)
    bbox: {
      x:      Math.round(w.bbox.x      / effectiveScale),
      y:      Math.round(w.bbox.y      / effectiveScale),
      width:  Math.max(1, Math.round(w.bbox.width  / effectiveScale)),
      height: Math.max(1, Math.round(w.bbox.height / effectiveScale)),
    },
  }));

  // Convert image-local → absolute screen coordinates
  const screenWords: OcrWord[] = scaledWords.map((w) => ({
    ...w, // the engine's line with the text (internal #454)
    bbox: {
      x:      origin.x + w.bbox.x,
      y:      origin.y + w.bbox.y,
      width:  w.bbox.width,
      height: w.bbox.height,
    },
  }));

  // ── Merge chars → words → elements (2-stage clustering) ────────────────────
  // Stage 1 (gap≈12px): raw OCR words → merged word spans  [handled in clusterOcrWords]
  // Stage 2 (gap=35px): word spans   → logical UI elements [handled in clusterOcrWords]
  // UIA dictionary snap is applied after stage 1 (word-span level) for best accuracy.
  // Words are already screen-absolute at this point; dictionary rects must match.
  const _tClsStart = performance.now();
  // Merged in the engine's frame, then turned back onto the ink, before the dictionary snap and the element pass.
  const merged  = undoTextAngle(mergeNearbyWords(screenWords), deskew, {
    scaleX: 1 / effectiveScale, scaleY: 1 / effectiveScale, offsetX: origin.x, offsetY: origin.y,
  });
  const snapped = dictionary.length > 0 ? snapToDictionary(merged, dictionary) : merged;
  const elements = clusterOcrWords(snapped);
  console.error(`[SoM] clustering: ${(performance.now() - _tClsStart).toFixed(1)}ms  (${merged.length} words → ${elements.length} elements)`);

  // ── Step 4: Render SoM image via Rust ───────────────────────────────────────
  let somImage: SomPipelineResult["somImage"] = null;

  if (nativeEngine?.drawSomLabels) {
    // Labels are in image-local coordinates (subtract origin)
    const labels = elements.map((el) => ({
      id:     el.id,
      x:      Math.max(0, el.region.x - origin.x),
      y:      Math.max(0, el.region.y - origin.y),
      width:  el.region.width,
      height: el.region.height,
    }));

    const _tDrawStart = performance.now();
    const drawn = await nativeEngine.drawSomLabels({
      data:     rawData,
      width,
      height,
      channels: 4,
      labels,
    });
    console.error(`[SoM] drawSomLabels (Rust): ${(performance.now() - _tDrawStart).toFixed(1)}ms  (${labels.length} labels)`);

    const pngOut = await sharp(drawn.data as Buffer, {
      raw: { width: drawn.width, height: drawn.height, channels: drawn.channels as 1 | 2 | 3 | 4 },
    })
      .png({ compressionLevel: 6 })
      .toBuffer();

    somImage = { base64: pngOut.toString("base64"), mimeType: "image/png" };
  }

  console.error(`[SoM] total pipeline: ${(performance.now() - _somT0).toFixed(1)}ms`);

  // The stage-1 spans as well: the element pass joins neighbours on one engine line up to 35 px apart ("OK Cancel"), and a caller
  // matching one label needs them apart (mouse_click({text}), /code-review on #1087).
  const spans = snapped.filter((w) => w.text.trim().length > 0).map((w) => ({
    text: w.text.trim(),
    clickAt: { x: Math.round(w.bbox.x + w.bbox.width / 2), y: Math.round(w.bbox.y + w.bbox.height / 2) },
    region: { ...w.bbox },
    ...(w.rowAngle !== undefined && { rowAngle: w.rowAngle }),
  }));
  return { somImage, elements, spans, ...(placedRect && { origin, windowRect: placedRect }), preprocessScale: effectiveScale, resolvedWindowTitle, resolvedHwnd: resolvedHwndOf(targetHwnd) };
}
