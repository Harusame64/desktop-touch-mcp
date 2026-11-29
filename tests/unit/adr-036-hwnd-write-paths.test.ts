/**
 * adr-036-hwnd-write-paths.test.ts — ADR-036 I-1 / I-3 / I-4 through the real
 * keyboard handlers.
 *
 * `adr-036-hwnd-guard-resolution.test.ts` pins the guard once it HAS the
 * handle. This file pins the three places a write could still drop it on the
 * way there, each of which was independently broken:
 *
 *   I-1  the guard descriptor        — built from the resolved title only, so
 *                                      the guard re-counted the siblings
 *   I-3  the focus step              — matched by title substring, so a sibling
 *                                      was brought to the front and the keys
 *                                      landed there whatever the guard verified
 *   I-4  the background / flash send — re-resolved by title and posted WM_CHAR
 *                                      to the first match in z-order
 *
 * The descriptor assertions run for every dispatch method on purpose. Only the
 * default foreground path builds its descriptor inline in the handler;
 * `background` and `foreground_flash` build theirs in `evaluateKeyboardGuards`,
 * so a passthrough wired only into the inline sites would pass a
 * foreground-only test and still refuse every background call.
 *
 * Fixture: two windows sharing a title, neither in the foreground, and the
 * pinned one is NOT the one the title rule would pick.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const SHARED_TITLE = "pictkura — Chrome";
const SIBLING = 0x1111n;   // first title match (lowest zOrder) — the wrong window
const LIVE = 0x2222n;      // what the caller names by handle
const ELSEWHERE = 0x3333n; // foreground, unrelated — so focus really has to move

// ─── Win32: two same-titled windows, plus a foreground bystander ─────────────
//
// `restoreAndFocusWindow` moves the foreground in the fake exactly as it does on
// the desktop, because `focusWindowForKeyboard` verifies the move by
// re-enumerating: a static fake would report every focus attempt as refused and
// the handlers would return `ForegroundRestricted` before reaching the guard.
const { mockEnum, mockRestoreAndFocus, foregroundRef } = vi.hoisted(() => ({
  mockEnum: vi.fn(),
  mockRestoreAndFocus: vi.fn(),
  foregroundRef: { hwnd: 0x3333n },
}));

vi.mock("../../src/engine/win32.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/win32.js")>();
  return {
    ...actual,
    enumWindowsInZOrder: mockEnum,
    restoreAndFocusWindow: mockRestoreAndFocus,
    getForegroundHwnd: vi.fn(() => foregroundRef.hwnd),
    getWindowClassName: vi.fn(() => "Chrome_WidgetWin_1"),
    getWindowTitleW: vi.fn(() => SHARED_TITLE),
    getWindowIdentity: vi.fn(() => ({ pid: 7, processName: "chrome.exe", processStartTimeMs: 0 })),
    getWindowProcessId: vi.fn(() => 7),
    getWindowRectByHwnd: vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 })),
    // Not asked, unless a cell says otherwise: the keystroke goes out as it always did.
    getThreadFocus: vi.fn(() => undefined),
  };
});

vi.mock("../../src/engine/perception/sensors-win32.js", () => ({
  refreshWin32Fluents: vi.fn(() => []),
  buildWindowIdentity: vi.fn((hwnd: string) => ({
    hwnd, pid: 7, processName: "chrome.exe", processStartTimeMs: 1700000000000,
    titleResolved: SHARED_TITLE,
  })),
}));

vi.mock("../../src/engine/perception/guards.js", () => ({
  evaluateGuards: vi.fn(() => ({
    ok: true, policy: "block", attention: "ok", results: [], failedGuard: undefined,
  })),
}));

// ─── Sinks — nothing may reach the real desktop ──────────────────────────────

const { mockType, mockPostChars, mockPostCombo, mockPostEnter, mockPressKey, mockRawDown } = vi.hoisted(() => ({
  mockPressKey: vi.fn(async () => {}),
  // Public #1066: the foreground press goes down and up inside one keyboard lock, through the raw primitives.
  mockRawDown: vi.fn(async () => {}),
  mockType: vi.fn(async () => {}),
  mockPostChars: vi.fn(() => ({ full: true, sent: 8 })),
  mockPostCombo: vi.fn(() => true),
  mockPostEnter: vi.fn(() => true),
}));

vi.mock("../../src/engine/nutjs.js", () => ({
  keyboard: {
    type: (...a: unknown[]) => mockType(...(a as [])),
    pressKey: (...a: unknown[]) => mockPressKey(...(a as [])),
    releaseKey: vi.fn(async () => {}),
  },
  rawKeyboard: { pressKeyDown: (...a: unknown[]) => mockRawDown(...(a as [])), pressKeyUp: vi.fn() },
  withKeyboardLock: (fn: () => Promise<unknown>) => fn(),
}));

vi.mock("../../src/engine/bg-input.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/bg-input.js")>();
  return {
    ...actual,
    isBgAutoEnabled: vi.fn(() => false),
    canInjectViaPostMessage: vi.fn(() => ({ supported: true })),
    postCharsToHwnd: (...a: unknown[]) => mockPostChars(...(a as [])),
    postKeyComboToHwnd: (...a: unknown[]) => mockPostCombo(...(a as [])),
    postEnterToHwnd: (...a: unknown[]) => mockPostEnter(...(a as [])),
  };
});

// The background delivery verification reads the target back through UIA. Left
// real it would reach the live desktop from a unit test; mocked, it also makes
// "did the read-back run at all?" observable, which is what the pinned case
// turns on.
const { mockGetText, mockGetValue } = vi.hoisted(() => ({
  mockGetText: vi.fn(async () => "abcdefgh"),
  mockGetValue: vi.fn(async () => "abcdefgh"),
}));
vi.mock("../../src/engine/uia-bridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/engine/uia-bridge.js")>();
  return {
    ...actual,
    getTextViaTextPattern: (...a: unknown[]) => mockGetText(...(a as [])),
    getTextViaValuePattern: (...a: unknown[]) => mockGetValue(...(a as [])),
  };
});

// The flash path's channel choice is not what this file is about; pinning it to
// WM_CHAR keeps the delivery handle observable without a clipboard round-trip.
vi.mock("../../src/engine/background-channel-resolver.js", () => ({
  resolveBackgroundInputChannel: vi.fn(() => ({ kind: "wm_char" })),
}));

// The focus checks are observed, not just silenced: the leash decides whether
// to keep sending, so WHAT IT ASKS ABOUT is behaviour, not bookkeeping.
const { mockCheckForeground, mockDetectFocusLoss } = vi.hoisted(() => ({
  mockCheckForeground: vi.fn(async () => null),
  mockDetectFocusLoss: vi.fn(async () => null),
}));
vi.mock("../../src/tools/_focus.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/_focus.js")>();
  return {
    ...actual,
    detectFocusLoss: (...a: unknown[]) => mockDetectFocusLoss(...(a as [])),
    checkForegroundOnce: (...a: unknown[]) => mockCheckForeground(...(a as [])),
  };
});

// ─── The window resolver, in the two shapes the handlers actually see ────────
//
// Case 1 (explicit hwnd) returns the window; a plain `windowTitle` that matches
// a normal top-level window returns null and the handler keeps the caller's
// string. Getting this pair right is the whole reason the pin reads the public
// `hwnd` argument instead of "did the resolver return something".
vi.mock("../../src/tools/_resolve-window.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/_resolve-window.js")>();
  return {
    ...actual,
    resolveWindowTarget: vi.fn(async (p: { hwnd?: string; windowTitle?: string }) =>
      p.hwnd !== undefined
        ? { hwnd: BigInt(p.hwnd), title: SHARED_TITLE, warnings: [], className: "Chrome_WidgetWin_1" }
        : null
    ),
  };
});

// ─── The guard: real, but observed ───────────────────────────────────────────
//
// Wrapping rather than stubbing. The descriptor a handler builds is the thing
// under test, and the block/pass outcome has to stay real so a descriptor that
// silently lost its handle still shows up as `ambiguous_target`.
const { mockRunActionGuard } = vi.hoisted(() => ({ mockRunActionGuard: vi.fn() }));
vi.mock("../../src/tools/_action-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/_action-guard.js")>();
  mockRunActionGuard.mockImplementation(actual.runActionGuard);
  return { ...actual, runActionGuard: mockRunActionGuard };
});

const { keyboardTypeHandler, keyboardPressHandler, keyboardSequenceHandler } =
  await import("../../src/tools/keyboard.js");
import { _resetForTest as resetHotCache } from "../../src/engine/perception/hot-target-cache.js";

function win(hwnd: bigint, title: string, zOrder: number) {
  return {
    hwnd, title, zOrder,
    isActive: hwnd === foregroundRef.hwnd,
    region: { x: 0, y: 0, width: 800, height: 600 },
    isMinimized: false, isMaximized: false, className: "Chrome_WidgetWin_1", ownerHwnd: null,
  };
}

/** The descriptor the handler handed to the guard on its (single) guard call. */
function guardDescriptor(): Record<string, unknown> | null {
  expect(mockRunActionGuard).toHaveBeenCalled();
  const last = mockRunActionGuard.mock.calls.at(-1)![0] as { descriptor: Record<string, unknown> | null };
  return last.descriptor;
}

function parse(result: { content?: Array<{ type: string; text: string }> }): Record<string, any> {
  const text = result.content?.[0]?.text;
  return text ? JSON.parse(text) : {};
}

const TYPE_BASE = {
  text: "abcdefgh",
  use_clipboard: false,
  replaceAll: false,
  forceKeystrokes: false,
  trackFocus: false,
  settleMs: 0,
};

beforeEach(() => {
  resetHotCache();
  foregroundRef.hwnd = ELSEWHERE;
  mockEnum.mockReset();
  mockEnum.mockImplementation(() => [
    win(ELSEWHERE, "Some other app", 0),
    win(SIBLING, SHARED_TITLE, 1),
    win(LIVE, SHARED_TITLE, 2),
  ]);
  mockRestoreAndFocus.mockReset();
  // Focus really moves, so `focusWindowForKeyboard` can verify it did.
  mockRestoreAndFocus.mockImplementation((hwnd: bigint) => { foregroundRef.hwnd = hwnd; });
  mockRunActionGuard.mockClear();
  mockType.mockClear();
  mockPostChars.mockClear();
  mockPostCombo.mockClear();
  mockPostEnter.mockClear();
  mockPressKey.mockClear();
  mockRawDown.mockClear();
  mockGetText.mockClear();
  mockGetValue.mockClear();
  mockCheckForeground.mockClear();
  mockDetectFocusLoss.mockClear();
});

// ─── I-1: the descriptor carries the handle on every dispatch method ─────────

describe("ADR-036 I-1 — the guard descriptor carries the caller's handle", () => {
  it("refuses a title-only type with ambiguous_target — the failure this ADR starts from", async () => {
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "foreground",
    } as never));
    expect(r.ok).toBe(false);
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE });
    expect(JSON.stringify(r)).toContain("ambiguous_target");
  });

  it("passes when the same call names the handle (default foreground path)", async () => {
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, hwnd: String(LIVE), method: "foreground",
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE, hwnd: LIVE });
    expect(r.ok).toBe(true);
    expect(mockType).toHaveBeenCalled();
  });

  it("carries the handle through the shared helper on method:'background'", async () => {
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, hwnd: String(LIVE), method: "background",
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE, hwnd: LIVE });
    expect(r.ok).toBe(true);
  });

  it("carries the handle through the shared helper on method:'foreground_flash'", async () => {
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, hwnd: String(LIVE), windowTitle: SHARED_TITLE, method: "foreground_flash",
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE, hwnd: LIVE });
    expect(r.ok).toBe(true);
  });

  it("refuses the background call when the handle is left out — the pin is load-bearing", async () => {
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "background",
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE });
    expect(r.ok).toBe(false);
    expect(mockPostChars).not.toHaveBeenCalled();
  });

  it("covers keyboard:press on both its foreground and background paths", async () => {
    const fg = parse(await keyboardPressHandler({
      keys: "enter", hwnd: String(LIVE), method: "foreground", trackFocus: false, settleMs: 0,
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE, hwnd: LIVE });
    expect(fg.ok).toBe(true);

    mockRunActionGuard.mockClear();
    const bg = parse(await keyboardPressHandler({
      keys: "enter", hwnd: String(LIVE), method: "background", trackFocus: false, settleMs: 0,
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE, hwnd: LIVE });
    expect(bg.ok).toBe(true);
  });

  it("says a holdMs the background road could not apply was dropped (public #1066), and nothing when none was asked", async () => {
    const held = parse(await keyboardPressHandler({
      keys: "enter", hwnd: String(LIVE), method: "background", trackFocus: false, settleMs: 0, holdMs: 200,
    } as never));
    expect(held.ok).toBe(true);
    expect(JSON.stringify(held.hints?.warnings ?? [])).toContain("holdMs 200 was not applied");
    const plain = parse(await keyboardPressHandler({
      keys: "enter", hwnd: String(LIVE), method: "background", trackFocus: false, settleMs: 0,
    } as never));
    expect(JSON.stringify(plain.hints?.warnings ?? [])).not.toContain("holdMs");
  });

  it("covers keyboard:sequence", async () => {
    const r = parse(await keyboardSequenceHandler({
      steps: [{ keys: "ctrl+a" }], hwnd: String(LIVE), trackFocus: false, settleMs: 0,
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE, hwnd: LIVE });
    expect(r.ok).toBe(true);
  });

  it("does not pin a handle the caller never named, even when the resolver returns one", async () => {
    // `_resolve-window.ts` Case 4: a plain `windowTitle` that matches no plain
    // top-level window is resolved through the owner chain to a common dialog,
    // and that DOES return a handle. Reading "the resolver returned something"
    // as "the caller named a handle" would pin one for every title-only call
    // and retire `ambiguous_target` by accident.
    const resolveWindowTarget = vi.mocked(
      (await import("../../src/tools/_resolve-window.js")).resolveWindowTarget
    );
    resolveWindowTarget.mockResolvedValueOnce({
      hwnd: LIVE, title: SHARED_TITLE, warnings: [], className: "#32770",
    } as never);

    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "foreground",
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE });
    expect(r.ok).toBe(false);
  });

  it("never builds an empty needle — a titleless window stays unguarded, not matched against everything", async () => {
    // `String.includes("")` is true for every window, so a descriptor built from
    // a resolved empty title would silently address the whole desktop. ADR-038
    // lets a titleless window through only while it is the foreground one; here
    // that pass must reach the guard as "no descriptor", never as `""`.
    const TITLELESS = 0x4444n;
    foregroundRef.hwnd = TITLELESS;
    const resolveWindowTarget = vi.mocked(
      (await import("../../src/tools/_resolve-window.js")).resolveWindowTarget
    );
    resolveWindowTarget.mockResolvedValueOnce({
      hwnd: TITLELESS, title: "", warnings: [], className: "Chrome_WidgetWin_1",
    } as never);

    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, hwnd: String(TITLELESS), method: "foreground",
    } as never));
    expect(r.ok).toBe(true);
    expect(guardDescriptor()).toBeNull();
  });
});

/** What the handler asked the guard to do about on-block `fixId` hints. */
function guardSuppressedFixHint(): unknown {
  expect(mockRunActionGuard).toHaveBeenCalled();
  return (mockRunActionGuard.mock.calls.at(-1)![0] as { suppressSuggestedFix?: unknown })
    .suppressSuggestedFix;
}

describe("internal #309 — a refusal by title names the minimised windows that share the title", () => {
  it("says which match is minimised and the handle of the one on screen, and offers @active to keyboard", async () => {
    mockEnum.mockImplementation(() => [
      win(ELSEWHERE, "Some other app", 0),
      { ...win(SIBLING, SHARED_TITLE, 1), isMinimized: true },
      win(LIVE, SHARED_TITLE, 2),
    ]);
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "foreground",
    } as never));
    const text = JSON.stringify(r);
    expect(r.ok).toBe(false);
    expect(text).toContain("ambiguous_target");
    expect(text).toContain(`1 of the 2 windows with this title is minimised (hwnd ${String(SIBLING)})`);
    expect(text).toContain(`pass hwnd \\"${String(LIVE)}\\"`);
    expect(text).toContain("@active");
    expect(mockType).not.toHaveBeenCalled();
  });

  it("adds nothing when no match is minimised", async () => {
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "foreground",
    } as never));
    expect(JSON.stringify(r)).toContain("ambiguous_target");
    expect(JSON.stringify(r)).not.toContain("minimised");
  });
});

describe("internal #309 — @active pins the foreground window, not a search by its title", () => {
  // win2 2026-10-28: Edge shown and in front, the same page minimised in Chrome; `@active` resolved
  // to Edge and the guard still counted both titles and refused with ambiguous_target.
  afterEach(async () => {
    // Back to the module mock's own rule, which the describes after this one read.
    vi.mocked((await import("../../src/tools/_resolve-window.js")).resolveWindowTarget).mockImplementation(
      async (p: { hwnd?: string; windowTitle?: string }) =>
        p.hwnd !== undefined
          ? { hwnd: BigInt(p.hwnd), title: SHARED_TITLE, warnings: [], className: "Chrome_WidgetWin_1" } as never
          : null
    );
  });

  const asActive = async () => {
    foregroundRef.hwnd = LIVE;
    const resolveWindowTarget = vi.mocked(
      (await import("../../src/tools/_resolve-window.js")).resolveWindowTarget
    );
    resolveWindowTarget.mockImplementation(async (p: { hwnd?: string; windowTitle?: string }) =>
      p.hwnd !== undefined || p.windowTitle === "@active"
        ? { hwnd: p.hwnd !== undefined ? BigInt(p.hwnd) : LIVE, title: SHARED_TITLE, warnings: [], className: "Chrome_WidgetWin_1" }
        : null
    );
  };

  it("keyboard:type with @active reaches the guard pinned to the foreground handle", async () => {
    await asActive();
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, windowTitle: "@active", method: "foreground",
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE, hwnd: LIVE });
    expect(r.ok).toBe(true);
  });

  it("covers keyboard:press and keyboard:sequence", async () => {
    await asActive();
    const press = parse(await keyboardPressHandler({
      keys: "enter", windowTitle: "@active", method: "foreground", trackFocus: false, settleMs: 0,
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE, hwnd: LIVE });
    expect(press.ok).toBe(true);

    mockRunActionGuard.mockClear();
    const seq = parse(await keyboardSequenceHandler({
      steps: [{ keys: "ctrl+a" }], windowTitle: "@active", trackFocus: false, settleMs: 0,
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE, hwnd: LIVE });
    expect(seq.ok).toBe(true);
  });

  it("the same window named by its title is still a search, and still refused", async () => {
    await asActive();
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "foreground",
    } as never));
    expect(guardDescriptor()).toEqual({ kind: "window", titleIncludes: SHARED_TITLE });
    expect(JSON.stringify(r)).toContain("ambiguous_target");
  });
});

describe("ADR-036 — a handle-pinned call is not offered a fixId it cannot use", () => {
  // The stored fix carries the TITLE and the replay prologue skips window
  // resolution, so following the hint comes back to the guard with the handle
  // gone — landing on the very refusal `hwnd` was passed to get past. Before
  // this change the hint could not reach a caller in that state at all, because
  // the ambiguity refusal returns before a fix is minted.
  it("suppresses the hint on every dispatch method when a handle is named", async () => {
    for (const method of ["foreground", "background"] as const) {
      mockRunActionGuard.mockClear();
      await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE), method } as never);
      expect(guardSuppressedFixHint()).toBe(true);
    }
    mockRunActionGuard.mockClear();
    await keyboardTypeHandler({
      ...TYPE_BASE, hwnd: String(LIVE), windowTitle: SHARED_TITLE, method: "foreground_flash",
    } as never);
    expect(guardSuppressedFixHint()).toBe(true);
  });

  it("covers press and sequence", async () => {
    await keyboardPressHandler({
      keys: "a", hwnd: String(LIVE), method: "foreground", trackFocus: false, settleMs: 0,
    } as never);
    expect(guardSuppressedFixHint()).toBe(true);

    mockRunActionGuard.mockClear();
    await keyboardSequenceHandler({
      steps: [{ keys: "ctrl+a" }], hwnd: String(LIVE), trackFocus: false, settleMs: 0,
    } as never);
    expect(guardSuppressedFixHint()).toBe(true);
  });

  it("leaves the hint alone for a title-only call, which can honour it", async () => {
    // A unique title, so the guard actually runs (a title-only call against the
    // shared title is refused before the question arises) and the replay it
    // would offer really can resolve the same window again.
    mockEnum.mockImplementation(() => [
      win(ELSEWHERE, "Some other app", 0),
      win(LIVE, SHARED_TITLE, 1),
    ]);
    await keyboardTypeHandler({
      ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "foreground",
    } as never);
    expect(guardSuppressedFixHint()).toBeUndefined();
  });
});

describe("ADR-036 — the delivery check does not judge a pinned write by a sibling's contents", () => {
  // The background read-back asks UIA for a window BY TITLE. Pinned delivery
  // plus a shared title means it can read the wrong window, so it is skipped
  // and the result stays unverifiable rather than confidently wrong.
  it("skips the read-back when the pinned window's title is shared", async () => {
    await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE), method: "background" } as never);
    expect(mockPostChars.mock.calls[0]![0]).toBe(LIVE);   // delivery still happened
    expect(mockGetText).not.toHaveBeenCalled();
    expect(mockGetValue).not.toHaveBeenCalled();
  });

  it("still reads back when the pinned window's title is unique", async () => {
    // The control: nothing about pinning suppresses verification by itself —
    // only the inability to address the pinned window does.
    mockEnum.mockImplementation(() => [
      win(ELSEWHERE, "Some other app", 0),
      win(LIVE, SHARED_TITLE, 1),
    ]);
    await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE), method: "background" } as never);
    expect(mockGetText).toHaveBeenCalled();
  });
});

// ─── I-3: focus follows the handle ───────────────────────────────────────────

describe("ADR-036 I-3 — focus is taken by the named window, not by a same-titled sibling", () => {
  it("brings the named window to the front", async () => {
    await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE), method: "foreground" } as never);
    expect(mockRestoreAndFocus).toHaveBeenCalled();
    expect(mockRestoreAndFocus.mock.calls[0]![0]).toBe(LIVE);
  });

  it("brings the FIRST title match to the front without a handle — what the pin replaces", async () => {
    // Guard off, or the title-only call would be refused before it ever focused
    // anything and this control would prove nothing.
    const prev = process.env.DESKTOP_TOUCH_AUTO_GUARD;
    process.env.DESKTOP_TOUCH_AUTO_GUARD = "0";
    try {
      await keyboardTypeHandler({ ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "foreground" } as never);
      expect(mockRestoreAndFocus.mock.calls[0]![0]).toBe(SIBLING);
    } finally {
      if (prev === undefined) delete process.env.DESKTOP_TOUCH_AUTO_GUARD;
      else process.env.DESKTOP_TOUCH_AUTO_GUARD = prev;
    }
  });

  it("covers keyboard:press, whose focus call had no pin at all", async () => {
    await keyboardPressHandler({
      keys: "a", hwnd: String(LIVE), method: "foreground", trackFocus: false, settleMs: 0,
    } as never);
    expect(mockRestoreAndFocus.mock.calls[0]![0]).toBe(LIVE);
  });
});

describe("ADR-036 — the focus leash asks about the named window, not its title", () => {
  it("passes the handle to the mid-stream check that decides whether to keep sending", async () => {
    // Chunked sending re-checks the foreground between chunks. Asked by title,
    // it answered "still focused" when a same-titled SIBLING had taken the
    // foreground mid-stream, and the rest of the text went there — after the
    // guard and the focus step had both been pinned correctly.
    await keyboardTypeHandler({
      ...TYPE_BASE, hwnd: String(LIVE), method: "foreground", abortOnFocusLoss: true,
    } as never);
    expect(mockCheckForeground).toHaveBeenCalled();
    expect((mockCheckForeground.mock.calls[0]![0] as { hwnd?: bigint }).hwnd).toBe(LIVE);
  });

  it("passes the handle to the post-action check too", async () => {
    await keyboardTypeHandler({
      ...TYPE_BASE, hwnd: String(LIVE), method: "foreground", trackFocus: true,
    } as never);
    expect(mockDetectFocusLoss).toHaveBeenCalled();
    expect((mockDetectFocusLoss.mock.calls[0]![0] as { hwnd?: bigint }).hwnd).toBe(LIVE);
  });

  it("covers keyboard:press, whose post-action check is a separate site", async () => {
    await keyboardPressHandler({
      keys: "a", hwnd: String(LIVE), method: "foreground", trackFocus: true, settleMs: 0,
    } as never);
    expect(mockDetectFocusLoss).toHaveBeenCalled();
    expect((mockDetectFocusLoss.mock.calls[0]![0] as { hwnd?: bigint }).hwnd).toBe(LIVE);
  });

  it("asks by title alone when no handle was named — the control", async () => {
    mockEnum.mockImplementation(() => [
      win(ELSEWHERE, "Some other app", 0),
      win(LIVE, SHARED_TITLE, 1),
    ]);
    await keyboardTypeHandler({
      ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "foreground", trackFocus: true,
    } as never);
    expect(mockDetectFocusLoss).toHaveBeenCalled();
    const arg = mockDetectFocusLoss.mock.calls[0]![0] as { hwnd?: bigint; target?: string };
    expect(arg.hwnd).toBeUndefined();
    expect(arg.target).toBe(SHARED_TITLE);
  });
});

// ─── I-4: the background and flash sends deliver to the handle ───────────────

describe("ADR-036 I-4 — background delivery is addressed to the named window", () => {
  it("posts the characters to the named window", async () => {
    await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE), method: "background" } as never);
    expect(mockPostChars).toHaveBeenCalled();
    expect(mockPostChars.mock.calls[0]![0]).toBe(LIVE);
  });

  it("posts to the first title match without a handle — what the pin replaces", async () => {
    const prev = process.env.DESKTOP_TOUCH_AUTO_GUARD;
    process.env.DESKTOP_TOUCH_AUTO_GUARD = "0";
    try {
      await keyboardTypeHandler({ ...TYPE_BASE, windowTitle: SHARED_TITLE, method: "background" } as never);
      expect(mockPostChars.mock.calls[0]![0]).toBe(SIBLING);
    } finally {
      if (prev === undefined) delete process.env.DESKTOP_TOUCH_AUTO_GUARD;
      else process.env.DESKTOP_TOUCH_AUTO_GUARD = prev;
    }
  });

  it("addresses the flash paste to the named window too", async () => {
    await keyboardTypeHandler({
      ...TYPE_BASE, hwnd: String(LIVE), windowTitle: SHARED_TITLE, method: "foreground_flash",
    } as never);
    expect(mockPostChars).toHaveBeenCalled();
    expect(mockPostChars.mock.calls[0]![0]).toBe(LIVE);
  });

  it("addresses a background key press to the named window", async () => {
    await keyboardPressHandler({
      keys: "enter", hwnd: String(LIVE), method: "background", trackFocus: false, settleMs: 0,
    } as never);
    expect(mockPostEnter).toHaveBeenCalled();
    expect(mockPostEnter.mock.calls[0]![0]).toBe(LIVE);
  });
});

// ─── A modifier cannot be posted ─────────────────────────────────────────────
// MEASURED on the v2.0.0 release build (Notepad, background): `press ctrl+a` typed the letter "a"
// into the text and answered ok:true. A posted WM_KEYDOWN for Ctrl does not hold Ctrl.

describe("a key combo with a modifier is not sent in the background", () => {
  it("keyboard:press ctrl+a with method:'background' is refused, and nothing is posted", async () => {
    const r = parse(await keyboardPressHandler({
      keys: "ctrl+a", hwnd: String(LIVE), method: "background", trackFocus: false, settleMs: 0,
    } as never));
    expect(r.ok).toBe(false);
    expect(r.code).toBe("BackgroundModifierComboUnsupported");
    expect(mockPostCombo).not.toHaveBeenCalled();
    expect(mockPostChars).not.toHaveBeenCalled();
    expect(mockPostEnter).not.toHaveBeenCalled();
  });

  it("CONTROL: a key without a modifier is still posted in the background", async () => {
    const r = parse(await keyboardPressHandler({
      keys: "escape", hwnd: String(LIVE), method: "background", trackFocus: false, settleMs: 0,
    } as never));
    expect(r.ok).toBe(true);
    expect(mockPostCombo).toHaveBeenCalledOnce();
  });

  it("chosen automatically (DTM_BG_AUTO), a modifier combo takes the foreground road instead of failing", async () => {
    const { isBgAutoEnabled } = await import("../../src/engine/bg-input.js");
    vi.mocked(isBgAutoEnabled).mockReturnValue(true);
    try {
      const r = parse(await keyboardPressHandler({
        keys: "ctrl+a", hwnd: String(LIVE), trackFocus: false, settleMs: 0,
      } as never));
      // Delivered, and through the foreground road: SendInput pressed the combo (gate 2 on #732 —
      // "not refused" alone passed any foreground failure).
      expect(r.ok).toBe(true);
      expect(mockPostCombo).not.toHaveBeenCalled();
      expect(mockRawDown).toHaveBeenCalled();
    } finally {
      vi.mocked(isBgAutoEnabled).mockReturnValue(false);
    }
  });

  for (const [how, arrange, undo] of [
    ["DTM_BG_AUTO", async () => { const m = await import("../../src/engine/bg-input.js"); vi.mocked(m.isBgAutoEnabled).mockReturnValue(true); },
      async () => { const m = await import("../../src/engine/bg-input.js"); vi.mocked(m.isBgAutoEnabled).mockReturnValue(false); }],
    ["a terminal-class window", async () => { const w = await import("../../src/engine/win32.js"); vi.mocked(w.getWindowClassName).mockReturnValue("ConsoleWindowClass"); },
      async () => { const w = await import("../../src/engine/win32.js"); vi.mocked(w.getWindowClassName).mockReturnValue("Chrome_WidgetWin_1"); }],
  ] as const) {
    it(`type with replaceAll, background chosen automatically (${how}), goes through the foreground: Ctrl+A by SendInput, nothing posted`, async () => {
      await arrange();
      try {
        const r = parse(await keyboardTypeHandler({ ...TYPE_BASE, replaceAll: true, hwnd: String(LIVE) } as never));
        expect(r.code).not.toBe("BackgroundModifierComboUnsupported");
        expect(mockPostChars).not.toHaveBeenCalled();
        expect(mockPostCombo).not.toHaveBeenCalled();
        // The select-all went out on the foreground road before the text.
        expect(mockPressKey).toHaveBeenCalled();
      } finally {
        await undo();
      }
    });
  }

  it("keyboard:type with replaceAll and method:'background' is refused before a character is sent", async () => {
    const r = parse(await keyboardTypeHandler({ ...TYPE_BASE, replaceAll: true, hwnd: String(LIVE), method: "background" } as never));
    expect(r.ok).toBe(false);
    expect(r.code).toBe("BackgroundModifierComboUnsupported");
    expect(mockPostCombo).not.toHaveBeenCalled();
    expect(mockPostChars).not.toHaveBeenCalled();
  });

  it("keyboard:type with replaceAll on the flash road's WM_CHAR channel is refused before a character is sent", async () => {
    const r = parse(await keyboardTypeHandler({
      ...TYPE_BASE, replaceAll: true, hwnd: String(LIVE), windowTitle: SHARED_TITLE, method: "foreground_flash",
    } as never));
    expect(r.ok).toBe(false);
    expect(r.code).toBe("BackgroundModifierComboUnsupported");
    expect(mockPostChars).not.toHaveBeenCalled();
  });

  it("CONTROL: keyboard:type without replaceAll in the background still posts the characters", async () => {
    await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE), method: "background" } as never);
    expect(mockPostChars).toHaveBeenCalled();
  });
});

// ─── A thread with no focused window drops a background keystroke ────────────
// MEASURED (win2, 2026-09-24, internal e4c54dcf): the server's own forced focus leaves the window it
// moves away from with thread focus 0; a background type there went nowhere in Notepad, WinForms and
// WPF, and Notepad's road answered ok:true. conhost took it.

describe("a background keystroke is not sent to a thread with no focused window", () => {
  async function withThreadFocus(answer: { focus: bigint | null; active: bigint | null } | undefined, cls = "Chrome_WidgetWin_1") {
    const w = await import("../../src/engine/win32.js");
    vi.mocked(w.getThreadFocus).mockReturnValue(answer);
    vi.mocked(w.getWindowClassName).mockReturnValue(cls);
  }
  afterEach(async () => {
    const w = await import("../../src/engine/win32.js");
    vi.mocked(w.getThreadFocus).mockReturnValue(undefined);
    vi.mocked(w.getWindowClassName).mockReturnValue("Chrome_WidgetWin_1");
  });
  const NO_FOCUS = { focus: null, active: null };

  it("keyboard:type with method:'background' is refused, and no character is posted", async () => {
    await withThreadFocus(NO_FOCUS);
    const r = parse(await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE), method: "background" } as never));
    expect(r.ok).toBe(false);
    expect(r.code).toBe("BackgroundTargetHasNoFocus");
    expect(mockPostChars).not.toHaveBeenCalled();
  });

  it("keyboard:press with method:'background' is refused, and no key is posted", async () => {
    await withThreadFocus(NO_FOCUS);
    const r = parse(await keyboardPressHandler({ keys: "enter", hwnd: String(LIVE), method: "background", trackFocus: false, settleMs: 0 } as never));
    expect(r.ok).toBe(false);
    expect(r.code).toBe("BackgroundTargetHasNoFocus");
    expect(mockPostEnter).not.toHaveBeenCalled();
    expect(mockPostCombo).not.toHaveBeenCalled();
  });

  it("chosen automatically (DTM_BG_AUTO), the type goes through the foreground instead", async () => {
    await withThreadFocus(NO_FOCUS);
    const { isBgAutoEnabled } = await import("../../src/engine/bg-input.js");
    vi.mocked(isBgAutoEnabled).mockReturnValue(true);
    try {
      const r = parse(await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE) } as never));
      expect(r.code).not.toBe("BackgroundTargetHasNoFocus");
      expect(mockPostChars).not.toHaveBeenCalled();
      expect(mockType).toHaveBeenCalled();
    } finally {
      vi.mocked(isBgAutoEnabled).mockReturnValue(false);
    }
  });

  it("keyboard:press chosen automatically (DTM_BG_AUTO) goes through the foreground instead", async () => {
    await withThreadFocus(NO_FOCUS);
    const { isBgAutoEnabled } = await import("../../src/engine/bg-input.js");
    vi.mocked(isBgAutoEnabled).mockReturnValue(true);
    try {
      const r = parse(await keyboardPressHandler({ keys: "enter", hwnd: String(LIVE), trackFocus: false, settleMs: 0 } as never));
      expect(r.code).not.toBe("BackgroundTargetHasNoFocus");
      expect(mockPostEnter).not.toHaveBeenCalled();
      expect(mockRawDown).toHaveBeenCalled();
    } finally {
      vi.mocked(isBgAutoEnabled).mockReturnValue(false);
    }
  });

  it("keyboard:type on the flash road's WM_CHAR channel is refused too, and no character is posted", async () => {
    await withThreadFocus(NO_FOCUS);
    const r = parse(await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE), windowTitle: SHARED_TITLE, method: "foreground_flash" } as never));
    expect(r.ok).toBe(false);
    expect(r.code).toBe("BackgroundTargetHasNoFocus");
    expect(mockPostChars).not.toHaveBeenCalled();
  });

  for (const [what, answer, cls] of [
    ["a thread with a focused window", { focus: 0x9999n, active: LIVE }, "Chrome_WidgetWin_1"],
    ["a question that could not be asked", undefined, "Chrome_WidgetWin_1"],
    ["a console, which takes WM_CHAR on its own window", { focus: null, active: null }, "ConsoleWindowClass"],
  ] as const) {
    it(`CONTROL: ${what} still takes the background type`, async () => {
      await withThreadFocus(answer as never, cls);
      await keyboardTypeHandler({ ...TYPE_BASE, hwnd: String(LIVE), method: "background" } as never);
      expect(mockPostChars).toHaveBeenCalled();
    });
    it(`CONTROL: ${what} still takes the background press`, async () => {
      await withThreadFocus(answer as never, cls);
      await keyboardPressHandler({ keys: "enter", hwnd: String(LIVE), method: "background", trackFocus: false, settleMs: 0 } as never);
      expect(mockPostEnter).toHaveBeenCalled();
    });
  }
});
