/**
 * Public #1066 (/code-review) — detectFocusLoss answers null both when the focus held and when nothing was compared.
 * `outcome.checked` tells the two apart, so keyboard does not claim focus_only for a check that never ran.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const wins: Array<{ hwnd: bigint; title: string; isActive: boolean }> = [];
let enumThrows = false;
vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  return {
    ...actual,
    enumWindowsInZOrder: () => { if (enumThrows) throw new Error("enum failed"); return wins; },
    getWindowProcessId: () => 0,
    getProcessIdentityByPid: () => ({ pid: 0, processName: "", processStartTimeMs: 0 }),
  };
});

import { detectFocusLoss } from "../../src/tools/_focus.js";

beforeEach(() => { wins.length = 0; enumThrows = false; });
const check = async (opts: { target?: string; hwnd?: bigint }) => {
  const outcome = { checked: false };
  const lost = await detectFocusLoss({ ...opts, settleMs: 0, outcome });
  return { lost, checked: outcome.checked };
};

describe("detectFocusLoss says whether it compared", () => {
  it("held, by title and by hwnd: null and checked", async () => {
    wins.push({ hwnd: 7n, title: "Ruffle - game.swf", isActive: true });
    expect(await check({ target: "Ruffle" })).toEqual({ lost: null, checked: true });
    expect(await check({ hwnd: 7n })).toEqual({ lost: null, checked: true });
  });

  it("moved: a record and checked", async () => {
    wins.push({ hwnd: 8n, title: "Other", isActive: true });
    const r = await check({ target: "Ruffle" });
    expect(r.lost).not.toBeNull();
    expect(r.checked).toBe(true);
  });

  it.each([
    ["no target", {}, () => undefined],
    ["no active window with a title", { target: "Ruffle" }, () => { wins.push({ hwnd: 7n, title: "Ruffle", isActive: false }); }],
    ["the window list unreadable", { target: "Ruffle" }, () => { enumThrows = true; }],
  ])("nothing compared (%s): null and not checked", async (_name, opts, setup) => {
    setup();
    expect(await check(opts as { target?: string })).toEqual({ lost: null, checked: false });
  });
});
