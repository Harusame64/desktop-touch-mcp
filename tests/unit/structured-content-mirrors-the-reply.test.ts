/**
 * Public #1068 — a reply that is one JSON text block carries it as structuredContent too (from the final text), and
 * screenshot's image replies carry the capture's geometry as one JSON block in the content. Not as structuredContent:
 * Claude Code shows structuredContent INSTEAD of the content (measured, internal #440), which would hide the image.
 */
import { describe, it, expect } from "vitest";
import { withStructuredContent, wrapHandlerArgWithStructuredContent } from "../../src/utils/structured-content-wrap.js";

const text = (t: string) => ({ type: "text" as const, text: t });

describe("withStructuredContent", () => {
  it("mirrors a reply that is one JSON text block", () => {
    const r = withStructuredContent({ content: [text('{"ok":true,"focusedWindow":{"title":"Notepad"}}')] });
    expect(r.structuredContent).toEqual({ ok: true, focusedWindow: { title: "Notepad" } });
  });

  it("leaves a reply with more than that alone: Claude Code shows structuredContent INSTEAD of the content", () => {
    const none = (r: unknown) => (withStructuredContent(r) as Record<string, unknown>).structuredContent;
    // Prose plus a JSON block (screenshot), an image plus JSON (SoM), two JSON blocks.
    expect(none({ content: [text("Screenshot captured: 10x10px"), text('{"hints":{"a":1}}')] })).toBeUndefined();
    expect(none({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }, text('{"elements":[]}')] })).toBeUndefined();
    expect(none({ content: [text('{"a":1}'), text('{"b":2}')] })).toBeUndefined();
    // Not a JSON object.
    expect(none({ content: [text("just prose")] })).toBeUndefined();
    expect(none({ content: [text("[1,2,3]")] })).toBeUndefined();
    expect(none({ content: [text("{not json")] })).toBeUndefined();
  });

  it("keeps a structuredContent the reply already has", () => {
    const own = { content: [text('{"ok":true}')], structuredContent: { width: 5 } };
    expect(withStructuredContent(own).structuredContent).toEqual({ width: 5 });
  });

  it("is applied to the handler of a tool registration (the last argument)", async () => {
    const args = wrapHandlerArgWithStructuredContent(["t", { description: "d" }, async () => ({ content: [text('{"ok":true}')] })]);
    const r = await (args[2] as () => Promise<Record<string, unknown>>)();
    expect(r.structuredContent).toEqual({ ok: true });
  });
});

describe("buildImageResponse", () => {
  it("puts the geometry, captureId, uri and size into one JSON block, and sets no structuredContent", async () => {
    const { buildImageResponse } = await import("../../src/tools/screenshot-response.js");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "sc1068-"));
    try {
      const r = buildImageResponse({
        base64: Buffer.from("png").toString("base64"), mimeType: "image/png", width: 640, height: 420, wantInline: true,
        textBlocks: ["Screenshot (dot-by-dot): 640x420px | origin: (100, 80)"], env: { DESKTOP_TOUCH_SCREENSHOTS_DIR: dir },
        structured: { dotByDot: true, origin: { x: 100, y: 80 }, scale: 1 },
      });
      // The image still reaches the model: no structuredContent to stand in for the content.
      expect((r as Record<string, unknown>).structuredContent).toBeUndefined();
      expect(r.content[0]).toMatchObject({ type: "image" });
      const block = r.content.find((b) => b.type === "text" && (b as { text: string }).text.startsWith('{"capture"')) as { text: string };
      const cap = JSON.parse(block.text).capture;
      expect(cap).toMatchObject({ width: 640, height: 420, mimeType: "image/png", dotByDot: true, origin: { x: 100, y: 80 }, scale: 1 });
      expect(cap.uri).toBe(`screenshot://by-ref/${cap.captureId}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("both servers apply it outermost to every registration (source pin: the servers load natives on import)", () => {
  it("Windows: s.tool and s.registerTool, around the ask / call-id / timing / failsafe chain", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/server-windows.ts", "utf8");
    const chains = src.match(/\.\.\.wrapHandlerArgWithStructuredContent\(wrapHandlerArgWithAsk\(/g) ?? [];
    expect(chains.length).toBe(2);
  });

  it("macOS: server.tool", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/server-darwin.ts", "utf8");
    expect(src).toMatch(/\(server as any\)\.tool = \(\.\.\.toolArgs: any\[\]\) => _originalTool\(\.\.\.wrapHandlerArgWithStructuredContent\(toolArgs\)\)/);
    // Registered after the wrap is installed.
    expect(src.indexOf("wrapHandlerArgWithStructuredContent(toolArgs)")).toBeLessThan(src.indexOf('server.tool("desktop_state"'));
  });
});
