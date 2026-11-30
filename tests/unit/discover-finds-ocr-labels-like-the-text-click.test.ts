/**
 * Public #1087 follow-up (the user chose discover → act over a lease-less act): desktop_discover's OCR lane offers the
 * labels mouse_click({text}) matches, and a query finds them the same way, so a model can find "Start" in Ruffle and
 * act on its lease.
 *  - The lane lists the SoM elements plus the word spans the element pass joined when they stand apart ([OK] [Cancel]
 *    read as one element "OK Cancel").
 *  - A query matches an OCR label folded (width, case, spaces, dashes, the OCR's o/0, l/1/i, ー/・); UIA labels keep
 *    their substring rule.
 *  - Whole-label matches come first, so the cap keeps them and the first is not "Press Start to begin".
 */
import { describe, it, expect, vi } from "vitest";

const { mockSom } = vi.hoisted(() => ({ mockSom: vi.fn() }));
vi.mock(import("../../src/engine/ocr-bridge.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runSomPipeline: mockSom, detectOcrLanguage: () => "ja" };
});
vi.mock("../../src/engine/vision-gpu/ocr-adapter-registry.js", () => ({
  getOcrVisualAdapter: () => ({ pollOnce: () => Promise.resolve() }),
}));

const { fetchOcrCandidates } = await import("../../src/tools/desktop-providers/ocr-provider.js");
const { ocrLabelMatchesQuery, ocrMatchRank, entityMatchesQuery, DesktopFacade } = await import("../../src/tools/desktop.js");

const el = (text: string, x: number, y: number, width = 80) =>
  ({ id: 1, text, clickAt: { x: x + width / 2, y: y + 10 }, region: { x, y, width, height: 20 }, confidence: 0.9 });

const entity = (label: string, sources: string[]) => ({ label, sources }) as never;

describe("the OCR lane offers the labels the text click matches", () => {
  it("[OK] [Cancel] joined as one element are offered as OK and Cancel instead, not three overlapping entities", async () => {
    mockSom.mockResolvedValue({
      somImage: null, preprocessScale: 2, resolvedWindowTitle: "Dialog", resolvedHwnd: "77",
      elements: [el("OK Cancel", 300, 400, 160)],
      spans: [
        { text: "OK", clickAt: { x: 315, y: 410 }, region: { x: 300, y: 400, width: 30, height: 20 } },
        { text: "Cancel", clickAt: { x: 435, y: 410 }, region: { x: 410, y: 400, width: 50, height: 20 } },
      ],
    });
    const r = await fetchOcrCandidates({ windowTitle: "Dialog" });
    expect(r.candidates.map((c) => c.label)).toEqual(["OK", "Cancel"]);
    expect(r.candidates.every((c) => c.source === "ocr" && c.originHwnd === "77")).toBe(true);
  });
});

describe("a discover query finds an OCR label as the text click folds it", () => {
  it("width, spaces and the OCR's misreads do not hide an OCR label; a UIA label keeps its substring rule", () => {
    expect(ocrLabelMatchesQuery(entity("S t a r t", ["ocr"]), "Start")).toBe(true);
    expect(ocrLabelMatchesQuery(entity("Ｓｔａｒｔ", ["visual_gpu"]), "start")).toBe(true);
    expect(ocrLabelMatchesQuery(entity("St0p", ["ocr"]), "Stop")).toBe(true);
    expect(ocrLabelMatchesQuery(entity("S t a r t", ["uia"]), "Start")).toBe(false);
    expect(entityMatchesQuery(entity("Start", ["uia"]), "sta")).toBe(true);
  });

  it("whole-label matches rank first, then those equal but for misreads, then labels that contain it", () => {
    expect(ocrMatchRank(entity("Start", ["ocr"]), "start")).toBe(0);
    expect(ocrMatchRank(entity("St4rt", ["ocr"]), "start")).toBe(2);
    expect(ocrMatchRank(entity("Sta1t", ["ocr"]), "stalt")).toBe(1);
    expect(ocrMatchRank(entity("Press Start tO begin", ["ocr"]), "Start")).toBe(2);
    // A UIA name that is the query is an exact match too: it comes before an OCR look-alike (/code-review on #1088).
    expect(ocrMatchRank(entity("Mail", ["uia"]), "mail")).toBe(0);
    expect(ocrMatchRank(entity("Mall", ["ocr"]), "Mail")).toBe(1);
    expect(ocrMatchRank(entity("Mailbox", ["uia"]), "Mail")).toBe(2);
  });
});

describe("desktop_discover with a query on an OCR read", () => {
  const ocr = (label: string, y: number) => ({
    source: "ocr", target: { kind: "window", id: "Ruffle" }, label, role: "label",
    rect: { x: 100, y, width: 80, height: 20 }, actionability: ["click"], confidence: 0.9, observedAtMs: Date.now(), provisional: false,
  }) as never;

  it("lists the whole match first, the sentence that contains it after, and folds what the OCR varies", async () => {
    const facade = new DesktopFacade(async () => [ocr("Press Start tO begin", 100), ocr("S t a r t", 300), ocr("Quit", 400)], { executorFn: async () => "mouse" });
    const view = await facade.see({ target: { windowTitle: "Ruffle" }, query: "Start" });
    expect(view.entities.map((e) => e.label)).toEqual(["S t a r t", "Press Start tO begin"]);
  });
});
