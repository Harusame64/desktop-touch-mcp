/**
 * Public #1066 (/code-review) — detectFocusLoss answers null both when the focus held and when nothing was compared.
 * `outcome.checked` tells the two apart, so keyboard does not claim focus_only for a check that never ran.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const wins: Array<{ hwnd: bigint; title: string; isActive: boolean }> = [];
let enumThrows = false;
let osFront: bigint | null | undefined = undefined;
const titles = new Map<bigint, string>();
vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  return {
    ...actual,
    enumWindowsInZOrder: () => { if (enumThrows) throw new Error("enum failed"); return wins; },
    getWindowProcessId: () => 0,
    getProcessIdentityByPid: () => ({ pid: 0, processName: "", processStartTimeMs: 0 }),
    readForegroundHwnd: () => osFront,
    getWindowTitleW: (h: bigint) => titles.get(h) ?? "",
  };
});

import { detectFocusLoss } from "../../src/tools/_focus.js";

beforeEach(() => { wins.length = 0; enumThrows = false; osFront = undefined; titles.clear(); });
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

  describe("a front the window list leaves out (an untitled window, win2 on #1073) is asked of the OS", () => {
    it("an untitled front after the titled target closed: moved, and checked", async () => {
      osFront = 99n;
      const r = await check({ target: "Ruffle" });
      expect(r.lost).not.toBeNull();
      expect(r.checked).toBe(true);
    });

    it("the target itself, named by hwnd and untitled: held, and checked", async () => {
      osFront = 7n;
      expect(await check({ hwnd: 7n })).toEqual({ lost: null, checked: true });
    });

    it("the OS cannot tell: not checked", async () => {
      osFront = undefined;
      expect(await check({ target: "Ruffle" })).toEqual({ lost: null, checked: false });
    });

    it("a caller that does not ask for outcome (the leash, mouse, terminal) keeps its old answer", async () => {
      osFront = 99n;
      expect(await detectFocusLoss({ target: "Ruffle", settleMs: 0 })).toBeNull();
    });
  });
});
