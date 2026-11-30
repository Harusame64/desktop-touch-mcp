/**
 * Public #1070, win2's spike (80 labels on saved frames): OCR read every window downscaled to 1280 px, and on a
 * maximized window that lost 35 of 80 labels (a 9pt form read nothing). At native size ×1.5 it lost 4. The OCR
 * paths now capture at native size and scale by `ocrReadScale`: 1.5× at 96 dpi, less as the display's dpi makes
 * text larger, never below 1 for that, and within the engine's side limit and a megapixel budget.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockPrintWindowToBuffer, mockDpi } = vi.hoisted(() => ({
  mockPrintWindowToBuffer: vi.fn(),
  mockDpi: { value: 96 },
}));

vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  return {
    ...actual,
    printWindowToBuffer: mockPrintWindowToBuffer,
    canCaptureWindowViaWgc: () => false,
    getWindowDpi: () => mockDpi.value,
  };
});

const { ocrReadScale, ocrCaptureOptions } = await import("../../src/engine/ocr-bridge.js");
const { captureWindowBackground } = await import("../../src/engine/image.js");

function gradient(width: number, height: number): Buffer {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    buf[i * 4] = (i * 7) % 256;
    buf[i * 4 + 1] = (i * 13) % 256;
    buf[i * 4 + 2] = (i * 29) % 256;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

describe("ocrReadScale: how much a window image is scaled before OCR", () => {
  it("1.5× at 96 dpi, for a normal and a maximized window", () => {
    expect(ocrReadScale(786, 593, 96)).toBe(1.5);
    expect(ocrReadScale(1920, 1032, 96)).toBe(1.5);
  });

  it("less as the dpi makes text larger: 1.2× at 120 dpi, 1× at 144, and never below 1 for the dpi alone", () => {
    expect(ocrReadScale(1920, 1032, 120)).toBeCloseTo(1.2, 9);
    expect(ocrReadScale(1920, 1032, 144)).toBe(1);
    expect(ocrReadScale(1920, 1032, 192)).toBe(1);
  });

  it("an unreadable dpi counts as 96", () => {
    expect(ocrReadScale(786, 593, 0)).toBe(1.5);
    expect(ocrReadScale(786, 593, Number.NaN)).toBe(1.5);
  });

  it("a 4K window at 96 dpi still gets 1.5× (17.8 MP, inside the budget)", () => {
    expect(ocrReadScale(3840, 2064, 96)).toBe(1.5);
  });

  it("stays within the engine's 10000 px side: one pixel more fails the whole read (win2)", () => {
    const f = ocrReadScale(7680, 800, 96);
    expect(f).toBeLessThan(1.5);
    expect(Math.round(7680 * f)).toBeLessThanOrEqual(10_000);
  });

  it("stays within 18 MP, below 1 for a huge window", () => {
    const f = ocrReadScale(7680, 4320, 96);
    expect(f).toBeLessThan(1);
    expect(Math.round(7680 * f) * Math.round(4320 * f)).toBeLessThanOrEqual(18_000_000);
    expect(Math.round(7680 * f)).toBeLessThanOrEqual(10_000);
  });

  it("an empty size gives 1", () => {
    expect(ocrReadScale(0, 600, 96)).toBe(1);
  });
});

describe("captureWindowBackground with scaleBy: the OCR capture", () => {
  beforeEach(() => {
    mockPrintWindowToBuffer.mockReset();
    mockDpi.value = 96;
  });

  it("enlarges by the factor, and says the size it came from", async () => {
    mockPrintWindowToBuffer.mockReturnValue({ data: gradient(80, 60), width: 80, height: 60 });
    const r = await captureWindowBackground(1n, { scaleBy: () => 1.5 });
    expect([r.width, r.height]).toEqual([120, 90]);
    expect(r.sourceSize).toEqual({ width: 80, height: 60 });
  });

  it("is not capped at 1280: a 2000 px wide window read at 1× stays 2000 px", async () => {
    mockPrintWindowToBuffer.mockReturnValue({ data: gradient(2000, 20), width: 2000, height: 20 });
    const r = await captureWindowBackground(1n, { scaleBy: () => 1 });
    expect([r.width, r.height]).toEqual([2000, 20]);
  });

  it("a factor that is not a finite positive number falls back to the 1280 cap (/code-review on #1085)", async () => {
    for (const bad of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
      mockPrintWindowToBuffer.mockReturnValue({ data: gradient(2000, 20), width: 2000, height: 20 });
      const r = await captureWindowBackground(1n, { scaleBy: () => bad });
      expect(r.width).toBe(1280);
    }
  });

  it("without scaleBy the 1280 cap is as it was (every other capture)", async () => {
    mockPrintWindowToBuffer.mockReturnValue({ data: gradient(2000, 20), width: 2000, height: 20 });
    const r = await captureWindowBackground(1n, 1280);
    expect(r.width).toBe(1280);
  });

  it("ocrCaptureOptions reads the window's dpi: 1.5× at 96 dpi, 1× at 144 dpi", async () => {
    mockPrintWindowToBuffer.mockReturnValue({ data: gradient(80, 60), width: 80, height: 60 });
    expect((await captureWindowBackground(1n, ocrCaptureOptions(1n))).width).toBe(120);
    mockDpi.value = 144;
    expect((await captureWindowBackground(1n, ocrCaptureOptions(1n))).width).toBe(80);
  });
});
