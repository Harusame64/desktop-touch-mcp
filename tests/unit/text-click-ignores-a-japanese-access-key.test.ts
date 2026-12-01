/**
 * Internal #452 (win2 on a WinForms MenuStrip): OCR reads a Japanese menu item with its access key, "ヘルプ(H)", and
 * mouse_click({text:'ヘルプ'}) answered TextNotFound with nothing to go on. Such a label is now listed in context.near
 * — never clicked: on win2's window with a button "ヘルプ" and a menu "ヘルプ(H)", clicking it whenever no label read
 * "ヘルプ" as written pressed the menu 4 times in 5, after a read that missed the button (the user's decision on #1095).
 * desktop_discover lists and ranks it just after the labels as written.
 */
import { describe, it, expect } from "vitest";
import { matchText, wholeLabelMatch } from "../../src/tools/_text-match.js";
import type { SomElement } from "../../src/engine/ocr-bridge.js";
import { ocrMatchRank, ocrLabelMatchesQuery } from "../../src/tools/desktop.js";
import type { UiEntity } from "../../src/engine/world-graph/types.js";

const el = (text: string, x: number): SomElement =>
  ({ id: 0, text, clickAt: { x, y: 10 }, region: { x: x - 20, y: 0, width: 40, height: 20 }, confidence: 0.7 });
const nearOf = (els: SomElement[], query: string) => {
  const r = matchText(els, query);
  return r.kind === "none" ? r.near.map((n) => n.text) : `clicked ${r.kind}`;
};

describe("mouse_click({text}) and a Japanese access key", () => {
  const menu = [el("ファイル(F)", 30), el("編集(E)", 90), el("表示（V）", 150), el("ヘルプ(H)", 210)];

  it("lists the label with its key as near, and clicks nothing", () => {
    expect(nearOf(menu, "ヘルプ")).toEqual(["ヘルプ(H)"]);
    expect(nearOf(menu, "表示")).toEqual(["表示（V）"]);
  });

  it("clicks the label when the caller names it as read", () => {
    const r = matchText(menu, "ヘルプ(H)");
    expect(r.kind).toBe("one");
    if (r.kind === "one") expect(r.target.clickAt.x).toBe(210);
  });

  it("clicks the label as written and leaves the one with a key alone", () => {
    const r = matchText([el("ヘルプ(H)", 30), el("ヘルプ", 210)], "ヘルプ");
    expect(r.kind).toBe("one");
    if (r.kind === "one") expect(r.target.clickAt.x).toBe(210);
  });

  it("covers the forms OCR gives: spaces inside, full width, half-width kana, an ellipsis, a colon", () => {
    for (const [label, query] of [
      ["ヘルプ ( H )", "ヘルプ"], ["ヘルプ(H )", "ヘルプ"], ["ヘルプ（Ｈ）", "ヘルプ"], ["ﾍﾙﾌﾟ(H)", "ヘルプ"],
      ["開く(O)...", "開く"], ["開く(O)...", "開く..."], ["印刷(P)…", "印刷"], ["ファイル名(N):", "ファイル名"],
    ] as const) {
      expect(wholeLabelMatch(label, query)).toBe("key");
      expect(nearOf([el(label, 30)], query)).toEqual([label]);
    }
  });

  it("does not set aside an English label's parenthesis, two letters, or a key that is not last", () => {
    for (const [label, query] of [["Save (A)", "Save"], ["Option (1)", "Option"], ["ヘルプ(HE)", "ヘルプ"], ["ヘルプ(H)を表示", "ヘルプ"]] as const) {
      expect(wholeLabelMatch(label, query)).toBeNull();
      expect(nearOf([el(label, 30)], query)).toEqual([]);
    }
  });

  it("lists a label whose key letter (or the ー before it) is read as a look-alike as near (/code-review on #1095)", () => {
    expect(nearOf([el("開く(0)...", 30)], "開く")).toEqual(["開く(0)..."]);
    expect(nearOf([el("ツール(1)", 30)], "ツール")).toEqual(["ツール(1)"]);
    expect(nearOf([el("カラ-(C)", 30)], "カラー")).toEqual(["カラ-(C)"]);
    expect(wholeLabelMatch("開く(0)...", "開く")).toBeNull();
  });

  it("an ellipsis read as ・・・, 。。。 or .. is an ellipsis for near, either way round", () => {
    for (const label of ["印刷(P)・・・", "印刷(P)。。。", "印刷(P).."]) {
      expect(nearOf([el(label, 30)], "印刷...")).toEqual([label]);
      expect(nearOf([el(label, 30)], "印刷(P)...")).toEqual([label]);
      expect(wholeLabelMatch(label, "印刷")).toBe("key");
    }
    expect(nearOf([el("印刷...", 30)], "印刷・・・")).toEqual(["印刷..."]);
    expect(nearOf([el("印刷・・・", 30)], "印刷...")).toEqual(["印刷・・・"]);
  });

  it("the ellipsis as read still finds the label (印刷・・・ for 印刷(P)・・・, as on main)", () => {
    expect(wholeLabelMatch("印刷(P)・・・", "印刷・・・")).toBe("key");
  });

  it("a number that is content is not a look-alike key (手順(2)), and a Latin label's dash does not open one (Zoom-(1))", () => {
    expect(nearOf([el("手順(2)", 30), el("図(3)", 90)], "手順")).toEqual([]);
    expect(nearOf([el("Zoom-(1)", 30)], "Zoom-")).toEqual([]);
  });

  it("the ー before the key read as ・ also opens a look-alike key (カラ・(C))", () => {
    expect(nearOf([el("カラ・(C)", 30)], "カラー")).toEqual(["カラ・(C)"]);
  });

  it("a query that names the key but not the ellipsis finds the label as near", () => {
    expect(wholeLabelMatch("開く(O)...", "開く(O)")).toBe("key");
    expect(nearOf([el("開く(O)...", 30)], "開く(O)")).toEqual(["開く(O)..."]);
  });

  it("a look-alike key is still not set aside after a Latin label (Option (1))", () => {
    expect(nearOf([el("Option (1)", 30)], "Option")).toEqual([]);
  });

  it("lists a key-bearing label equal but for OCR look-alikes as near too", () => {
    expect(nearOf([el("ツ・ル(T)", 30)], "ツール")).toEqual(["ツ・ル(T)"]);
  });
});

describe("desktop_discover lists and ranks a label with its key (/code-review on #1095)", () => {
  const ocr = (label: string) => ({ label, sources: ["ocr"] }) as unknown as UiEntity;
  it("ranks it just after the label as written, before look-alikes", () => {
    expect(ocrMatchRank(ocr("ヘルプ"), "ヘルプ")).toBe(0);
    expect(ocrMatchRank(ocr("ヘルプ(H)"), "ヘルプ")).toBe(0.5);
    expect(ocrMatchRank(ocr("ツ・ル(T)"), "ツール")).toBe(1);
    expect(ocrMatchRank(ocr("Option (1)"), "Option")).toBe(2);
  });

  it("ranks a UIA menu item with its key the same way, before OCR look-alikes", () => {
    const uia = (label: string) => ({ label, sources: ["uia"] }) as unknown as UiEntity;
    expect(ocrMatchRank(uia("ヘルプ(H)"), "ヘルプ")).toBe(0.5);
    expect(ocrMatchRank(uia("Save (A)"), "Save")).toBe(2);
  });

  it("finds '開く(O)...' by '開く...', where a substring test does not", () => {
    expect(ocrLabelMatchesQuery(ocr("開く(O)..."), "開く...")).toBe(true);
  });
});
