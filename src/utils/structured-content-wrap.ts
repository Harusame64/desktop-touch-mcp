/**
 * Public #1068 — a reply that is one JSON text block also carries that JSON as `structuredContent`, so a script reads
 * data instead of `JSON.parse`-ing text meant for the model.
 *
 * Only such a reply. MEASURED on Claude Code 2.1.332 (internal #440): when a reply has structuredContent, Claude Code
 * passes it to the model INSTEAD of the content. A short text with a large structuredContent showed the model the
 * structured part; a large text with a small one showed only the small one. So a reply with an image, prose, or more
 * than one block keeps no structuredContent (the model would lose the rest), and a reply that already has one keeps it.
 * Made at the outermost layer, after every wrapper that reshapes the text (envelope, narration, post), from the final
 * text, so the two are the same whichever the client passes. A client may still log or forward both: the JSON travels
 * twice on the wire.
 */

type Block = { type?: unknown; text?: unknown };
type Reply = { content?: unknown; structuredContent?: unknown; [k: string]: unknown };

/** The JSON object of a reply that is exactly one text block holding one; `undefined` otherwise. */
function soleJsonObject(content: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const b = content[0] as Block;
  if (b?.type !== "text" || typeof b.text !== "string" || !b.text.trimStart().startsWith("{")) return undefined;
  try {
    const v: unknown = JSON.parse(b.text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The reply with `structuredContent` added, when it is exactly one JSON text block and has none yet. */
export function withStructuredContent<T>(result: T): T {
  if (result === null || typeof result !== "object") return result;
  const r = result as Reply;
  if (r.structuredContent !== undefined) return result;
  const obj = soleJsonObject(r.content);
  return obj ? ({ ...r, structuredContent: obj } as T) : result;
}

/**
 * Wrap the handler in a tool-registration argument list (the handler is the LAST argument of both `s.tool` and
 * `s.registerTool`), so its reply gets `structuredContent`. Applied outermost, so it sees the final reply.
 */
export function wrapHandlerArgWithStructuredContent(toolArgs: unknown[]): unknown[] {
  const last = toolArgs.length - 1;
  const handler = toolArgs[last];
  if (last < 0 || typeof handler !== "function") return toolArgs;
  toolArgs[last] = async (...handlerArgs: unknown[]) =>
    withStructuredContent(await (handler as (...a: unknown[]) => Promise<unknown>)(...handlerArgs));
  return toolArgs;
}
