/**
 * Internal #462 (/code-review on public #1110): terminal(action:'run') passed on only `ocr_language_fallback:` from the
 * read it makes, so `ocr_language_config_ignored:` (DESKTOP_TOUCH_OCR_LANG not a language tag, or no pack for it) was
 * dropped on that road while terminal(action:'read') kept it. Both now pass; other read warnings stay with the read.
 */
import { describe, it, expect } from "vitest";
import { ocrLanguageWarningsOf } from "../../src/tools/terminal.js";

describe("terminal run passes on the OCR-language warnings of its read", () => {
  it("passes the engine fallback and the config notice", () => {
    const fallback = "ocr_language_fallback: the 'ko' OCR engine is not installed, so 'ja' read it.";
    const ignored = "ocr_language_config_ignored: DESKTOP_TOUCH_OCR_LANG='en_US' is not a language tag (like 'en-US'), so the server's OCR language is 'ja'.";
    expect(ocrLanguageWarningsOf([fallback, ignored])).toEqual([fallback, ignored]);
  });

  it("leaves other warnings out", () => {
    expect(ocrLanguageWarningsOf(["terminal marker invalidated", "frameUnmapped: …"])).toEqual([]);
    expect(ocrLanguageWarningsOf(undefined)).toEqual([]);
  });
});
