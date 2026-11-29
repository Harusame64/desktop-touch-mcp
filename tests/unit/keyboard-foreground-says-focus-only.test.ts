/**
 * Public #1066 — a foreground keystroke says what it knows about its delivery.
 *
 * keyboard(action:'press') to a Ruffle 0.8.0 window (wgpu/winit) answered {ok:true, pressed:'j'} with no
 * hints.verifyDelivery, while the key did nothing in the game. The foreground road sends into the window in front and
 * does not observe what the app did with it, so the reply now says `focus_only` (the window kept the focus after the
 * send; the matrix doc's "keyboard FG" limit), or `unverifiable` when the focus was lost or not checked.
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

vi.mock("../../src/engine/nutjs.js", () => ({
  keyboard: { pressKey: vi.fn(), releaseKey: vi.fn(), type: vi.fn(), config: { autoDelayMs: 0 } },
  // #1074: the foreground press goes down and up inside one keyboard lock, through the raw primitives.
  rawKeyboard: { pressKeyDown: vi.fn(async () => {}), pressKeyUp: vi.fn(async () => {}) },
  withKeyboardLock: (fn: () => Promise<unknown>) => fn(),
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

import { keyboardPressHandler, keyboardTypeHandler } from "../../src/tools/keyboard.js";
import * as win32 from "../../src/engine/win32.js";
import * as focus from "../../src/tools/_focus.js";

const mockEnum = vi.mocked(win32.enumWindowsInZOrder);
const mockRestore = vi.mocked(win32.restoreAndFocusWindow);
const mockFocusLoss = vi.mocked(focus.detectFocusLoss);

const ruffle = { hwnd: 100n, title: "Ruffle - game.swf", isActive: true, zOrder: 0, isMinimized: false, isMaximized: false, region: { x: 0, y: 0, width: 862, height: 752 }, processName: "ruffle_desktop.exe" };
const parse = (r: { content: { type: string; text: string }[] }) => JSON.parse(r.content[0]!.text);

beforeEach(() => {
  vi.clearAllMocks();
  mockEnum.mockReturnValue([ruffle]);
  mockRestore.mockReturnValue(ruffle.region);
  // A check that compared the foreground with the target and found it held.
  mockFocusLoss.mockImplementation(async (o: { outcome?: { checked: boolean } }) => { if (o.outcome) o.outcome.checked = true; return null; });
});

const press = (trackFocus: boolean) => keyboardPressHandler({ keys: "j", windowTitle: "Ruffle", method: "foreground", trackFocus, settleMs: 0 } as never).then(parse);
const type = (trackFocus: boolean) => keyboardTypeHandler({ text: "abc", windowTitle: "Ruffle", method: "foreground", trackFocus, settleMs: 0, forceKeystrokes: true } as never).then(parse);

describe.each([
  ["press", press, "key_effect_not_observable"],
  ["type", type, "typed_text_not_read_back"],
] as const)("keyboard(action:'%s') in the foreground", (_name, call, reason) => {
  it("says focus_only when the window kept the focus after the send", async () => {
    const r = await call(true);
    expect(r.ok).toBe(true);
    expect(r.hints.verifyDelivery).toEqual({ status: "focus_only", reason, channel: "sendinput" });
  });

  it("says unverifiable when the foreground moved after the send", async () => {
    mockFocusLoss.mockImplementation(async (o: { outcome?: { checked: boolean } }) => {
      if (o.outcome) o.outcome.checked = true;
      return { afterMs: 10, expected: "Ruffle", stolenBy: "Other" } as never;
    });
    const r = await call(true);
    // "moved", not "lost": a key meant to move the focus (alt+f4) did its job.
    expect(r.hints.verifyDelivery).toEqual({ status: "unverifiable", reason: "focus_moved_after_send", channel: "sendinput" });
  });

  it("says unverifiable when nothing could be compared (no titled foreground window), not focus_only", async () => {
    mockFocusLoss.mockResolvedValue(null);
    const r = await call(true);
    expect(r.hints.verifyDelivery).toEqual({ status: "unverifiable", reason: "focus_not_checked", channel: "sendinput" });
  });

  it("says unverifiable when the focus was not checked (trackFocus:false)", async () => {
    const r = await call(false);
    expect(r.hints.verifyDelivery).toEqual({ status: "unverifiable", reason: "focus_not_tracked", channel: "sendinput" });
  });
});
