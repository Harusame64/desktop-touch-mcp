import { describe, it, expect } from "vitest";
import { calibrateOcrConfidence, hasGlyphConfusion } from "../../src/engine/ocr-bridge.js";
import type { OcrWord } from "../../src/engine/ocr-bridge.js";

function word(text: string, height = 14): OcrWord {
  return { text, bbox: { x: 0, y: 0, width: 60, height } };
}

// ── hasGlyphConfusion ────────────────────────────────────────────────────────

describe("hasGlyphConfusion", () => {
  it("CJK mixed into ASCII → true", () => {
    expect(hasGlyphConfusion("こ一AMPLE")).toBe(true);  // Outlook observed
    expect(hasGlyphConfusion("Ex「ample")).toBe(true); // 「 mixed into ASCII
  });

  it("pure CJK word → false", () => {
    expect(hasGlyphConfusion("受信トレイ")).toBe(false);
  });

  it("pure ASCII → false", () => {
    expect(hasGlyphConfusion("NORTH")).toBe(false);
    expect(hasGlyphConfusion("Service")).toBe(false);
  });

  it("circled digits → true", () => {
    expect(hasGlyphConfusion("①")).toBe(true);
    expect(hasGlyphConfusion("⑨印")).toBe(true);
  });

  it("lookalike ASCII with letters and digits is not counted (internal #454)", () => {
    // Real product names and ids that the count flagged on win2's real-app reads.
    for (const t of ["AMD Ryzen 7 5700X", "RM5R-G60S", "admin01", "MS-DOS/9x", "Option 1", "5ABC2030", "I1nstall9"]) {
      expect(hasGlyphConfusion(t)).toBe(false);
    }
  });

  it("short ASCII with no confusion (SEND) → false", () => {
    expect(hasGlyphConfusion("Send")).toBe(false);
  });

  it("all-alpha ASCII with l/I confusion but no digit → false (hasNumLetter guard)", () => {
    // "SllJPPORT": [lI1|]→"l","l"=2 but hasNumLetter=false (no digit) → false
    expect(hasGlyphConfusion("SllJPPORT")).toBe(false);
  });
});

// ── calibrateOcrConfidence ───────────────────────────────────────────────────

describe("calibrateOcrConfidence", () => {
  it("healthy ASCII word keeps the 0.7 base (no penalties)", () => {
    const result = calibrateOcrConfidence(word("Send", 14));
    // 0.7, and /^[A-Za-z0-9]{2,3}$/ → no (length=4) → 0.7
    expect(result).toBeGreaterThanOrEqual(0.68);
    expect(result).toBeLessThanOrEqual(0.72);
  });

  it("U+FFFD returns flat 0.2 regardless of other fields", () => {
    expect(calibrateOcrConfidence(word("�", 14))).toBe(0.2);
    expect(calibrateOcrConfidence(word("A�B", 14))).toBe(0.2);
  });

  it("known broken glyph-confusion pattern scores ≤ 0.5", () => {
    // こ一AMPLE: hasGlyphConfusion=true → ×0.70 → ~0.49
    const w = word("こ一AMPLE", 14);
    expect(calibrateOcrConfidence(w)).toBeLessThanOrEqual(0.5);
  });

  it("a product name with lookalike digits keeps the 0.7 base (internal #454)", () => {
    expect(calibrateOcrConfidence(word("RM5R-G60S", 14))).toBe(0.7);
  });

  it("single character returns < 0.65", () => {
    expect(calibrateOcrConfidence(word("A"))).toBeLessThan(0.65);
  });

  it("small bbox (height < 10) applies penalty", () => {
    const big = calibrateOcrConfidence(word("Test", 14));
    const small = calibrateOcrConfidence(word("Test", 8));
    expect(small).toBeLessThan(big);
  });

  it("suggest fires at confidence < 0.55", () => {
    // Test indirectly: glyph confusion lowers to ~0.49 → suggest expected
    // We can't easily test the suggest field here since calibrateOcrConfidence returns a number.
    // Just verify the score boundary.
    const confused = calibrateOcrConfidence(word("こ一AMPLE", 14));
    expect(confused).toBeLessThan(0.55);
  });

  it("a line's word density does not lower a word (internal #442)", () => {
    // win-ocr.exe still sends lineWordCount / lineCharCount. Measured on win2, spaced page numbers read as
    // "1 2 3 4 5 6" (6 words, 11 chars) and Japanese as one word per character with spaces between, so a density
    // rule put the dotByDot suggestion on correct digits. The engine's counts leave the score as it is.
    for (const [text, words, chars] of [["1", 6, 11], ["OK", 4, 8], ["Fq", 12, 15]] as const) {
      const fromEngine = { text, bbox: { x: 0, y: 0, width: 60, height: 14 }, lineWordCount: words, lineCharCount: chars };
      expect(calibrateOcrConfidence(fromEngine as OcrWord)).toBe(calibrateOcrConfidence(word(text)));
    }
    expect(calibrateOcrConfidence(word("1"))).toBe(0.6);
  });

  it("result is clamped to [0,1] and rounded to 2 decimals", () => {
    const result = calibrateOcrConfidence(word("NORTH Integration Service", 14));
    expect(result).toBeGreaterThanOrEqual(0);
    expect(result).toBeLessThanOrEqual(1);
    expect(result).toBe(Math.round(result * 100) / 100);
  });
});
