/**
 * Public #1066 — a foreground press holds its keys like a person.
 *
 * MEASURED by win2 (internal dev/w1066-sweep): the press used to go up about 15 ms after it went down, and a game that
 * reads key state once per frame (Ruffle 0.8.0) missed it 12 of 20 times at 24 fps. Held for one frame it was seen
 * every time (80 ms at 12 fps). So the default hold is 80 ms, holdMs sets it per call, and down, hold and up run under
 * one keyboard lock, so no other key call splices in between.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// Partial mock — keep constants live so transitive imports through
// bg-input.ts continue to resolve.
vi.mock(import("../../src/engine/win32.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    enumWindowsInZOrder: vi.fn(),
    restoreAndFocusWindow: vi.fn(),
    getWindowClassName: vi.fn(() => ""),
  };
});

vi.mock("../../src/tools/_action-guard.js", () => ({
  runActionGuard: vi.fn(),
  isAutoGuardEnabled: vi.fn(() => false),
  validateAndPrepareFix: vi.fn(() => null),
  consumeFix: vi.fn(),
  // ADR-038: this file replaces the whole `_action-guard` module (no
  // `importOriginal`), so every export the handler reaches must be stubbed or
  // the call throws before the foreground ladder it pins is exercised. The
  // fixtures below all pass `windowTitle`, so the real helper would answer
  // `{ok:true}` here too.
  assertKeyboardDestination: vi.fn(() => ({ ok: true })),
}));

vi.mock("../../src/engine/perception/registry.js", () => ({
  evaluatePreToolGuards: vi.fn(),
  buildEnvelopeFor: vi.fn(),
}));

vi.mock("../../src/engine/uia-bridge.js", () => ({
  getTextViaTextPattern: vi.fn(() => Promise.resolve("")),
}));

const events: Array<[string, number]> = [];
let lockDepth = 0;
vi.mock("../../src/engine/nutjs.js", () => ({
  keyboard: { pressKey: vi.fn(), releaseKey: vi.fn() },
  rawKeyboard: {
    pressKeyDown: vi.fn(async () => { events.push([`down@lock${lockDepth}`, performance.now()]); }),
    pressKeyUp: vi.fn(async () => { events.push([`up@lock${lockDepth}`, performance.now()]); }),
  },
  withKeyboardLock: async (fn: () => Promise<unknown>) => { lockDepth++; events.push(["lock", performance.now()]); try { return await fn(); } finally { lockDepth--; events.push(["unlock", performance.now()]); } },
}));

vi.mock("../../src/tools/_focus.js", () => ({
  detectFocusLoss: vi.fn(() => Promise.resolve(undefined)),
  checkForegroundOnce: vi.fn(),
}));

vi.mock("../../src/tools/_resolve-window.js", () => ({
  resolveWindowTarget: vi.fn(async ({ windowTitle }) => ({
    title: windowTitle,
    warnings: [],
  })),
}));

import { keyboardPressHandler, PRESS_HOLD_DEFAULT_MS } from "../../src/tools/keyboard.js";
import * as win32 from "../../src/engine/win32.js";

const target = { hwnd: 100n, title: "Ruffle - game.swf", isActive: true, zOrder: 0, isMinimized: false, isMaximized: false, region: { x: 0, y: 0, width: 800, height: 600 }, processName: "ruffle.exe" };
beforeEach(() => {
  vi.clearAllMocks();
  events.length = 0;
  vi.mocked(win32.enumWindowsInZOrder).mockReturnValue([target]);
  vi.mocked(win32.restoreAndFocusWindow).mockReturnValue(target.region);
});

const press = (holdMs?: number) => keyboardPressHandler({
  keys: "j", windowTitle: "Ruffle", method: "foreground", trackFocus: false, settleMs: 0, ...(holdMs !== undefined && { holdMs }),
} as never);
const held = () => {
  const down = events.find(([e]) => e.startsWith("down"))![1];
  const up = events.find(([e]) => e.startsWith("up"))![1];
  return up - down;
};

describe("keyboard(action:'press') in the foreground holds the keys", () => {
  it("80 ms by default, a person's shortest keypress and one frame at 12 fps", async () => {
    expect(PRESS_HOLD_DEFAULT_MS).toBe(80);
    await press();
    expect(held()).toBeGreaterThanOrEqual(78);
  });

  it("as long as holdMs says, and at once for 0", async () => {
    await press(200);
    expect(held()).toBeGreaterThanOrEqual(198);
    events.length = 0;
    await press(0);
    expect(held()).toBeLessThan(30);
  });

  it("goes down, holds and comes up under one keyboard lock", async () => {
    await press();
    expect(events.map(([e]) => e)).toEqual(["lock", "down@lock1", "up@lock1", "unlock"]);
  });

  it("null or \"\" for holdMs means the default, not 0 (the old ~15 ms press)", async () => {
    const { keyboardSchema } = await import("../../src/tools/keyboard.js");
    for (const v of [null, ""]) {
      const parsed = keyboardSchema.parse({ action: "press", keys: "j", windowTitle: "Ruffle", holdMs: v }) as { holdMs?: number };
      expect(parsed.holdMs).toBeUndefined();
    }
  });

  it("releases the keys when going down failed part way", async () => {
    const { rawKeyboard } = await import("../../src/engine/nutjs.js");
    vi.mocked(rawKeyboard.pressKeyDown).mockRejectedValueOnce(new Error("SendInput failed after ctrl went down"));
    await keyboardPressHandler({ keys: "ctrl+s", windowTitle: "Ruffle", method: "foreground", trackFocus: false, settleMs: 0 } as never);
    expect(rawKeyboard.pressKeyUp).toHaveBeenCalledTimes(1);
  });
});
