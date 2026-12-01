/**
 * Internal #452 (win2 on a WinForms MenuStrip): OCR reads a Japanese menu item with its access key, "ヘルプ(H)", and
 * mouse_click({text:'ヘルプ'}) answered TextNotFound because a label matches only as a whole. The access key after a
 * kana or kanji label is set aside for the match; an English label's own parenthesis is not.
 */
import { describe, it, expect } from "vitest";
import { matchText } from "../../src/tools/_text-match.js";
import type { SomElement } from "../../src/engine/ocr-bridge.js";
import { ocrMatchRank, ocrLabelMatchesQuery } from "../../src/tools/desktop.js";
import type { UiEntity } from "../../src/engine/world-graph/types.js";

const el = (text: string, x: number): SomElement =>
  ({ id: 0, text, clickAt: { x, y: 10 }, region: { x: x - 20, y: 0, width: 40, height: 20 }, confidence: 0.7 });

describe("matchText and a Japanese access key", () => {
  const menu = [el("ファイル(F)", 30), el("編集(E)", 90), el("表示（V）", 150), el("ヘルプ(H)", 210)];

  it("matches the label without its key", () => {
    for (const [query, x] of [["ヘルプ", 210], ["ファイル", 30], ["表示", 150], ["編集", 90]] as const) {
      const r = matchText(menu, query);
      expect(r.kind).toBe("one");
      if (r.kind === "one") expect(r.target.clickAt.x).toBe(x);
    }
  });

  it("still matches the label as written, key included", () => {
    expect(matchText(menu, "ヘルプ(H)").kind).toBe("one");
  });

  it("does not set aside an English label's parenthesis", () => {
    expect(matchText([el("Option (1)", 30), el("Save (A)", 90)], "Option").kind).toBe("none");
    expect(matchText([el("Save (A)", 90)], "Save").kind).toBe("none");
  });

  it("does not set aside more than one letter, or a key that is not last", () => {
    expect(matchText([el("ヘルプ(HE)", 30)], "ヘルプ").kind).toBe("none");
    expect(matchText([el("ヘルプ(H)を表示", 30)], "ヘルプ").kind).toBe("none");
  });

  it("covers the forms OCR gives: spaces inside, a full-width key, half-width kana (/code-review on #1095)", () => {
    for (const label of ["ヘルプ ( H )", "ヘルプ(H )", "ヘルプ（Ｈ）", "ﾍﾙﾌﾟ(H)"]) {
      expect(matchText([el(label, 30)], "ヘルプ").kind).toBe("one");
    }
  });

  it("sets aside a key before a dialog item's ellipsis, with or without the ellipsis in the query", () => {
    const file = [el("開く(O)...", 30), el("名前を付けて保存(A)...", 90), el("印刷(P)…", 150)];
    for (const [query, x] of [["開く", 30], ["開く...", 30], ["名前を付けて保存", 90], ["印刷", 150], ["印刷...", 150]] as const) {
      const r = matchText(file, query);
      expect(r.kind).toBe("one");
      if (r.kind === "one") expect(r.target.clickAt.x).toBe(x);
    }
  });

  it("prefers the label as written: a button 'ヘルプ' is clicked though a menu 'ヘルプ(H)' is also on screen", () => {
    const r = matchText([el("ヘルプ(H)", 30), el("ヘルプ", 210)], "ヘルプ");
    expect(r.kind).toBe("one");
    if (r.kind === "one") expect(r.target.clickAt.x).toBe(210);
  });

  it("lists a key-bearing label equal but for OCR look-alikes as near, not clicked", () => {
    const r = matchText([el("ツ・ル(T)", 30)], "ツール");
    expect(r.kind).toBe("none");
    if (r.kind === "none") expect(r.near.map((n) => n.text)).toEqual(["ツ・ル(T)"]);
  });
});


describe("desktop_discover ranks the label mouse_click would click first (/code-review on #1095)", () => {
  const ocr = (label: string) => ({ label, sources: ["ocr"] }) as unknown as UiEntity;
  it("a label with a Japanese access key is a whole match, after the label as written", () => {
    expect(ocrMatchRank(ocr("ヘルプ"), "ヘルプ")).toBe(0);
    expect(ocrMatchRank(ocr("ヘルプ(H)"), "ヘルプ")).toBe(0.5);
    expect(ocrMatchRank(ocr("ツ・ル(T)"), "ツール")).toBe(1);
    expect(ocrMatchRank(ocr("Option (1)"), "Option")).toBe(2);
  });
});

describe("desktop_discover lists what mouse_click({text}) would click (/code-review on #1095)", () => {
  const ocr = (label: string) => ({ label, sources: ["ocr"] }) as unknown as UiEntity;
  it("finds '開く(O)...' by '開く...' and 'ファイル名(N):' by 'ファイル名'", () => {
    expect(ocrLabelMatchesQuery(ocr("開く(O)..."), "開く...")).toBe(true);
    expect(ocrLabelMatchesQuery(ocr("ファイル名(N):"), "ファイル名")).toBe(true);
    expect(matchText([el("ファイル名(N):", 30)], "ファイル名").kind).toBe("one");
  });
});
