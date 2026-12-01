import type { CollectionItemAdviceClass } from "../engine/collection-item.js";
import {
  renderAdviceForCaller,
  ADVICE_WITHHELD_FLOOR,
  adviceExisted,
} from "./_advice-capability.js";
import { fail, type ToolFailure, type ToolResult } from "./_types.js";
import { ToolFailureError } from "../errors/typed-errors.js";

// Context keys that must be hoisted to the root of the failure JSON so that
// _post.ts (withPostState) can find them. `_post.ts` reads obj._perceptionForPost /
// obj._richForPost from the root of the parsed response body; if we let failWith
// put them under `context`, the failure path never attaches post.perception.
//
// Issue #181: `hints` is also hoisted so that typed delivery codes
// (BrowserClickNotDelivered / BrowserFillNotDelivered) can carry a
// verifyDelivery hint at the same envelope position as the success path
// (matrix doc §4.2 規範 shape). Without hoisting, the hint would be buried
// under `context.hints.verifyDelivery` on failures and `hints.verifyDelivery`
// on success — an asymmetry that would force callers to look in two places.
const ROOT_HOISTED_KEYS = new Set<string>(["_perceptionForPost", "_richForPost", "hints"]);

// ─────────────────────────────────────────────────────────────────────────────
// Error code → suggest dictionary
// ─────────────────────────────────────────────────────────────────────────────

const SUGGESTS: Record<string, string[]> = {
  // Only lines true of every InvalidArgs. A line about one tool's arguments belongs in that
  // tool's message: "At least one of name or automationId must be provided" sat here and was
  // handed to screenshot, scroll and terminal refusals too (internal #244). The three tools it
  // was written for already say it in their own message ("Provide at least one of: name,
  // automationId").
  InvalidArgs: [
    "Check the required parameters for this tool",
  ],
  WindowNotFound: [
    "Run {tool:list_window_titles} to see available titles",
    "Try a shorter partial title match (e.g. first word only)",
    "The window may be minimized — try focus_window first",
    "If the app is still launching, use wait_until(condition='window_appears') before focus_window",
    "If the target is a Chrome/Edge tab (only the active tab's title appears in window titles), use browser_open to get the tabId, then browser_navigate to the target URL to switch tabs",
  ],
  ElementNotFound: [
    // TWO FAMILIES REACH THIS ONE CODE, and only one of them has a UIA tree. `classify`
    // routes on the substring "element not found", and the DOM side produces exactly
    // that string — `cdp-bridge.ts` (`Element not found: <selector>`), `browser.ts`'s
    // eval returns, and `failWith("Element not found", "browser_form", …)`. For that
    // caller both providers of `reidentify_element` are the wrong instrument:
    // `desktop_discover` and `get_ui_elements` enumerate native UIA names and
    // automationIds, and a CSS selector matches none of them. The product already says
    // so where it is registered — `browser_locate`'s own description names
    // `browser_overview` / `browser_search` as the re-discovery path — so the dictionary
    // was contradicting the tool description it ships beside (gate 1, 2026-09-13).
    //
    // The condition goes FIRST because it is the disambiguator: the desktop reader skips
    // one line, and the browser reader is not sent to a tree that cannot hold their
    // target. Neither browser tool is behind either kill switch (`registerBrowserTools`
    // runs before the `_desktopV2` branch in `server-windows.ts`), so these are plain
    // names, not capabilities — there is nothing for the presenter to resolve.
    "If the target was a CSS selector (browser_locate / browser_click / browser_form), re-discover it with browser_overview or browser_search — everything below is for native UIA targets and cannot match a DOM node.",
    // AND THE LINE THE SPLIT WAS MEANT TO SCOPE HAS TO SAY SO ITSELF. Adding the
    // browser line above left this one unconditional, so a selector miss read "use
    // browser_search" and then, in the next breath, "call desktop_discover" — the
    // contradiction the split existed to remove, moved down one line (gate 1 on
    // `a1cc0f4`, 2026-09-13). The scope is stated twice on purpose: at the end of the
    // line above, for a reader going in order, and at the head of this one, for a
    // reader who lands on a single row.
    "For a native target, call {tool:reidentify_element} to see candidate names and automationIds",
    "Use screenshot(detail='text') for actionable[] with clickAt coords",
    "Try a shorter partial name match",
    "The element may not be visible yet — use wait_until(condition='element_appears')",
  ],
  InvokePatternNotSupported: [
    "Use mouse_click with clickAt coords from screenshot(detail='text')",
    // REACHED, not inferred: win2 put a Label in a fixture window and called
    // `click_element` at both kill-switch corners, and the caller got
    // `desktop_act({action:'setValue'})` — a tool that surface never registered.
    // `click_element` is registered at `server-windows.ts:241`, outside the v2 branch,
    // so this line ships wherever that tool does.
    //
    // The registered reason for keeping it verbatim was sound and is not what changed:
    // `set_element_value` takes no `action`, so substituting the NAME alone makes the
    // sentence false. What changed is that the sentence had to say what the caller can
    // do at THIS corner rather than name the tool of another one — the treatment
    // `KeyLockerConsentRequired` got. Dropping the argument is what makes one sentence
    // true of both providers: `set the value` is `desktop_act`'s `action:'setValue'`
    // and is all `set_element_value` does.
    //
    // It is also the first line to use `set_value`. The capability was defined in B1
    // and no advice line had ever carried it — an arm of the table the conversion
    // never wired (gate 2, 2026-09-13).
    //
    // AND DROPPING THE ARGUMENT DROPPED TOO MUCH — the second line exists because of
    // it. `desktop_act`'s `action` is OPTIONAL and defaults to `'auto'`, and its `text`
    // is a separate optional field required only when the action is named; so a caller
    // who reads "use desktop_act" literally sends `desktop_act({lease})`, the executor
    // takes the auto affordance, and the auto affordance is the UIA invoke this very
    // refusal was raised to say does not work. `set_element_value` has no `action` at
    // all and takes its `value` directly. The NAMES differ across providers and the
    // CALL SHAPES differ too, and only the first is something the presenter can
    // substitute — so the argument the caller must supply is stated in one line, and
    // the argument that only one provider has is stated conditionally in the next
    // (gate 2, 2026-09-13; the general form of this axis is B4's sweep).
    // "THE SET-VALUE TOOL", not "that tool". The two lines below are riders on this one,
    // and drop is PER LINE: if `set_value` ever gained a null arm — a third surface, a
    // switch that removes both providers — this line would go and the riders would ship
    // alone, saying "if that tool also takes an `action` argument" with no tool named
    // anywhere in the refusal. That is the rider shape this same round merged back into
    // `KeyLockerConsentRequired`, and the survivors registry cannot catch it because it
    // only pins pairs that drop TODAY (gate 2 on `44fa0fa`, 2026-09-13). Naming the
    // subject in each rider costs two words and removes the dependency; merging all
    // three into one line would cost the reader more than it saves.
    "Use {tool:set_value} for text input fields — set the value rather than invoking the control, passing the new text as the value argument its schema names.",
    "If the set-value tool also takes an `action` argument, name the set-value action explicitly: its default affordance is the invoke that has just failed.",
    // THE THIRD ARGUMENT, and the one the caller cannot invent. This refusal comes from
    // `click_element` — a name, an automationId and a window — while `desktop_act`'s
    // `lease` is REQUIRED, and no lease is anywhere in what the caller has. Following
    // the two lines above literally therefore fails at the protocol layer, unless a
    // still-valid lease happened to survive from an earlier discovery (gate 1,
    // 2026-09-13). win2's sweep had classified exactly this as `ONE_HOP` — obtainable,
    // one call away — and a hop the advice does not name is a hop the caller does not
    // take. The source is not named here on purpose: the tool that needs a lease says
    // in its own schema which call returns one, and the tool that does not need one
    // does not exist at the corner where that call does.
    "If the set-value tool takes a `lease`, this refusal has none to hand over: run the discovery call its schema names first, then set the value on what that returns.",
    "Use screenshot({region:{x,y,width,height}}) to inspect the element region (after {tool:reidentify_element})",
  ],
  BlockedKeyCombo: [
    "Use workspace_launch to open applications by name instead",
    "If you need shell execution, use terminal({action:'send'}) to an existing terminal window",
  ],
  UiaTimeout: [
    "The target app may be unresponsive — wait and retry",
    "Try screenshot(detail='image') as a visual fallback",
  ],
  ElementDisabled: [
    "The element exists but is currently disabled",
    "Use wait_until(condition='value_changes') to wait for it to become enabled",
    "Check page state with screenshot(detail='text') before retrying",
  ],
  BrowserNotConnected: [
    "Call browser_open first with the correct port",
    "Verify Chrome was launched with --remote-debugging-port",
    "Or call browser_open({launch:{}}) to spawn a debug-mode Chrome on the configured port",
  ],
  TerminalWindowNotFound: [
    "Call {tool:list_window_titles} to see available titles",
    "Try a partial title match (e.g. 'PowerShell' or 'pwsh')",
    "Filter by processName: pwsh / powershell / cmd / bash / WindowsTerminal",
  ],
  TerminalTextPatternUnavailable: [
    "Retry with source:'ocr' to use Windows OCR",
    "Or source:'auto' to auto-fallback when TextPattern is missing",
    "Some terminal apps (e.g. WSL inside vt100) do not implement TextPattern",
  ],
  // issue #386: terminal(action='run', until:{mode:'exit'}) appends a completion
  // epilogue after your command. If the command ends in an OPEN construct, the
  // shell keeps parsing into the epilogue instead of running it, so the
  // completion sentinel never prints and the run would time out. Rejected
  // up front (no command sent) so the caller can fix the input or pick a mode
  // that does not inject an epilogue. context.reason names the detected
  // construct.
  ExitModeUnsafeInput: [
    "until:{mode:'exit'} cannot append its completion epilogue after an input that ends in an open construct — close it first.",
    "context.reason names what was detected: heredoc (<<EOF), unbalanced_quotes, unterminated_command_substitution ($(…), powershell_herestring (@\"…\"@), or trailing_line_continuation (\\ or backtick).",
    "Or switch to until:{mode:'pattern', pattern:'<final output>'} / {mode:'quiet'} — those do not inject an epilogue and accept any input.",
  ],
  // issue #386: until:{mode:'exit'} resolved (or was told) to cmd.exe. cmd's
  // exit code needs delayed expansion (`cmd /v:on` + !ERRORLEVEL!), a separate
  // invocation path not wired in the first release. bash and PowerShell are
  // first-class.
  ExitModeShellUnsupported: [
    "until:{mode:'exit'} supports shell:'bash' and shell:'powershell'. cmd.exe is not supported yet (its exit code needs a separate `cmd /v:on` delayed-expansion path).",
    "If the terminal runs bash or PowerShell, pass that shell explicitly (shell:'bash' / shell:'powershell').",
    "For cmd.exe, use until:{mode:'pattern', pattern:'<final output>'} instead.",
  ],
  // issue #386: until:{mode:'exit', shell:'auto'} could not identify the shell
  // from the window's process. Hosts like Windows Terminal / conhost / OpenSSH
  // hide the real shell (classic PowerShell often surfaces as conhost; an
  // SSH/WSL session hides the remote shell entirely). Guessing wrong would send
  // a broken epilogue, so this fails loudly and asks for an explicit shell.
  ExitModeShellAmbiguous: [
    "until:{mode:'exit', shell:'auto'} could not tell which shell the terminal runs — the host process hides it (Windows Terminal / conhost / OpenSSH, or an SSH/WSL session).",
    "Pass shell:'bash' or shell:'powershell' explicitly to match the shell actually running in that window.",
    "context.processName shows the host process that was detected, for reference.",
  ],
  BrowserSearchNoResults: [
    "Try a different 'by' axis (text → ariaLabel, regex → role)",
    "Remove the scope parameter to search the full document",
    "Set visibleOnly:false to include hidden / off-viewport elements",
    "Toggle caseSensitive:false for text and regex",
  ],
  BrowserSearchTimeout: [
    "Reduce maxResults",
    "Narrow the scope via a CSS selector",
    "Try by:'selector' for a specific element if you know it",
  ],
  ScopeNotFound: [
    "Verify the scope CSS selector matches at least one element",
    "Omit the scope parameter to search the full document",
  ],
  WaitTimeout: [
    "Increase timeoutMs",
    "Verify the target window/element appears as expected",
    "Check intermediate state with screenshot(detail='meta') or desktop_state()",
  ],
  ScrollbarUnavailable: [
    "The target window has no Win32 scrollbar (e.g. overlay scrollbars or non-scrollable content)",
    "Try strategy:'image' with a hint param for binary-search scrolling",
    "Verify the target is actually a scrollable container",
  ],
  OverflowHiddenAncestor: [
    "An overflow:hidden box, or a page locked by html/body overflow:hidden, would have to scroll to show the target; a person could not scroll it",
    "If a dialog, menu or drawer is open, close it first; or use the page's own control (a next or expand button, a tab) to reveal the content",
    "Pass expandHidden:true to scroll anyway (the page's CSS is not changed)",
  ],
  VirtualScrollExhausted: [
    "The virtualised list did not reach the target after retryCount attempts",
    "Provide virtualIndex + virtualTotal for direct proportional seeking",
    "Increase retryCount (default 3) or narrow search with hint:'above'|'below'",
  ],
  // internal #423: scroll(action:'smart') brought the target inside the window, but an ancestor cuts it off.
  TargetClipped: [
    "None of the target is on screen: an ancestor cuts it off (overflow:clip, clip-path and contain:paint cannot be scrolled; an overflow box may not have scrolled far enough)",
    "Reveal it the way a person would, with the page's own control (a carousel's next button, a tab, an expand toggle), then scroll again",
  ],
  // internal #433: scroll(action:'smart') left the target outside the window.
  TargetOutOfView: [
    "The scroll did not bring it in: it may sit in an overflow:clip box, position:fixed or a transform may place it outside the window, or the page is too short to scroll that far (context.scrolled says whether anything moved)",
    "After a virtual-list scroll (virtualIndex), only the list moved: scroll the window to the list first, then scroll again",
    "Reveal it the way a person would, with the page's own control (a carousel's next button, a tab, an expand toggle), then scroll again",
  ],
  GuardFailed: [
    "Read the perception envelope for attention/guard details",
    "Call desktop_state to force a fresh observation before retrying",
    "Consider a corrective action: focus_window, dismiss modal, or wait_until",
  ],
  // Phase 6 PR-B (epic #211 6-4): AutoGuard pre-action gate refused the
  // operation because the target's perception envelope is unsafe for an
  // immediate action. The error message preserves the guard's 1-sentence
  // `summary.next` (`AutoGuardEnvelope.next`) which encodes a tailored
  // recovery for the specific block reason. Block-reason space is the
  // `AutoGuardStatus` enum at `src/engine/perception/action-target.ts:53`
  // (10 values: ok / unguarded / ambiguous_target / target_not_found /
  // identity_changed / blocked_by_modal / unsafe_coordinates /
  // browser_not_ready / needs_escalation / destination_required; only the
  // latter 8 surface as blocks since `ok` / `unguarded` allow the action
  // through). `destination_required` (ADR-038) is the one block status that
  // does NOT reach the caller as `AutoGuardBlocked` — it is refused before
  // the guard runs and carries its own `DestinationRequired` code below.
  AutoGuardBlocked: [
    "Read the error message — its tail preserves the auto-guard's 1-sentence recommended next step (refreshed each call from `summary.next`).",
    "If the descriptor matched multiple targets (ambiguous_target), narrow windowTitle until one window matches — the guard counts WINDOWS, so name / automationId do not change the count.",
    "Or pass hwnd to name that window exactly, which {tool:disambiguate_window_by_handle} returns.",
    // THE ROUTE THAT SURVIVES WHERE THE LINE ABOVE DROPS. `disambiguate_window_by_handle`
    // has no provider under the v2 kill switch — `get_windows` reads each handle and
    // leaves it out of the result, and `screenshot(detail='meta')` returns title and
    // region only — so the row above disappears there and, before this line, every
    // mention of the hwnd recovery went with it. But `click_element`,
    // `set_element_value` and `get_ui_elements` all still ACCEPT `hwnd` at that corner,
    // and `desktop_state` (registered before the `_desktopV2` branch, so present at all
    // four corners) reports `focusedWindow.hwnd` for a window the enumeration keeps —
    // NOT unconditionally: `focusedWindow` is built from `wins.find(w => w.isActive)` over
    // `enumWindowsInZOrder()`, the same enumeration this file says elsewhere drops
    // untitled windows, so a titleless foreground gives `focusedWindow: null` and no
    // handle. It holds for the windows `ambiguous_target` is raised over, which are
    // titled by construction — the enumeration is what counted them. "Always" was the
    // word, and it was the load-bearing one (gate 2 on `42524cb`, 2026-09-13). What the
    // kill switch removes is
    // the ENUMERATION of handles, not handles — and the capability table cannot tell
    // those apart, which is why a `null` there read as "no recovery exists" for a whole
    // round (gate 2, 2026-09-13).
    //
    // Stated with the condition it needs, not flat: it is a recovery exactly when the
    // caller can get the intended window in front, which is the case title narrowing
    // provably cannot serve — two windows whose normalized titles are equal ("Report"
    // beside "REPORT", one page open in Chrome and in Edge) can never be told apart by
    // title, and can be told apart by bringing one forward.
    //
    // It is a WEAKER DUPLICATE at the v2 corner, where the line above already hands back
    // every window's handle, and that is a decision rather than an oversight: this is the
    // STATIC catalogue, so conditioning it on the corner means a hand-branched call site,
    // and `AutoGuardBlocked` reaches its producers through this one array. One redundant
    // sentence where a better route exists is the cheaper half of that trade than no
    // sentence where it does not.
    "Or bring the intended window to the front and pass the hwnd desktop_state reports for it — worth doing when the titles cannot be told apart by narrowing (matching lowercases, trims, and strips a browser suffix from both sides).",
    // ONE SUBJECT, because the sentence had two and the providers split under the kill
    // switch: "the window" is `list_window_titles` (→ get_windows) and "the element" is
    // `reidentify_element` (→ get_ui_elements). The conversion picked one, which is the
    // mixed-line shape this round splits everywhere else (win2, measured on the wire,
    // 2026-09-13).
    //
    // Narrowed rather than split, because splitting makes it two lines and BOTH resolve
    // to `desktop_discover` at the v2 corner — "run desktop_discover" twice, which is
    // worse than what it replaces. The window half is already answered in the same
    // response: `summary.next` says "verify the window title" and resolves
    // `list_window_titles`. So this line keeps the half `next` does not cover.
    //
    // NARROWED ON THE ANTECEDENT, not the consequent — the first attempt got the
    // direction wrong. Cutting "the window or" made the CLAIM specific
    // ("the element no longer matches") while the CONDITION stayed broad
    // (`target_not_found` fires for a vanished window too), so the line asserted a
    // cause that is false in half the cases it introduces itself with. Gate 1 found it
    // from the other end: following the advice for a missing window returns another
    // `WindowNotFound` and no titles, because `get_ui_elements` resolves the window
    // first. Conditioning the line on the case it serves makes both halves agree, and
    // `summary.next` — which resolves `list_window_titles` — is what answers the other
    // case, in the same response.
    //
    // The earlier measurement still holds: `get_ui_elements` answers the window half
    // too if you ask it (a missing window comes back as `WindowNotFound`). It is a
    // diagnosis there, not a recovery, which is the distinction this line now respects.
    //
    // AND `target_not_found` HAS A SECOND PRODUCER, which the narrowed antecedent still
    // covered: a `browser_*` call with a stale `tabId`. `resolveBrowserTabTarget`
    // returns `candidates: 0` when no open tab carries the id
    // (`engine/perception/action-target.ts`, the `tabId` filter), and the guard turns
    // every `candidates === 0` into `target_not_found` — with the Chrome window still
    // open, so "its window is still open" is satisfied too. Neither provider of
    // `reidentify_element` returns tab ids: `browser_open` is the recovery there.
    // Split by producer rather than narrowed again, because narrowing "desktop" into
    // the first line leaves the browser caller with no line at all (gate 1, 2026-09-13
    // — the third correction to this one sentence, and the second where the ANTECEDENT
    // was broader than the cause named in the consequent).
    "If a desktop element was not found (target_not_found) and its window is still open, run {tool:reidentify_element} — the element no longer matches the current desktop state.",
    // AND THE DIAGNOSIS IS NOT NAMED, because the first version of this line named the
    // wrong half again. "The stale part is the tabId" asserts one cause where
    // `resolveBrowserTabTarget` has four: a supplied id that matches no open tab, an
    // unavailable CDP, an empty tab list, and a title/URL binding that misses — and
    // `tabId` is optional in the browser schemas, so a caller who never sent one was
    // told theirs had gone stale. Same shape as the correction two comments up, made
    // one round later on the line that correction produced: the RECOVERY is stable
    // across all four, so the recovery is what the line carries (gate 1, 2026-09-13).
    "If a browser_* call was refused with target_not_found, the target is a tab and not a desktop element: call browser_open to reconnect and list the current tabs, then retry with one of them. No tab appears in what {tool:reidentify_element} returns.",
    "If a modal is blocking the action (blocked_by_modal), dismiss it (Escape, or click the appropriate button) before retrying.",
    "If the browser tab is not ready (browser_not_ready), call browser_open or wait_until({condition:'ready_state'}) on the target tab.",
    "If the target requires admin elevation (needs_escalation), re-run the MCP server elevated, or match elevation levels on both sides.",
    "If app state shifted under the lens (identity_changed) or coords look stale (unsafe_coordinates), refresh via desktop_state or screenshot before retrying.",
  ],
  // ADR-038: a keyboard write (`type` / `press` / `sequence`) arrived with
  // neither `windowTitle` nor `hwnd`. Emitted EXPLICITLY via `failCode` by
  // `assertKeyboardDestination` (`_action-guard.ts`) — routing relies on the
  // declared-code arm at the top of `classify`, NOT on a substring arm, so the
  // guard-envelope wording can change without breaking classification (same
  // shape as the key_locker producers below).
  DestinationRequired: [
    "Pass `windowTitle` or `hwnd` so the input has an explicit destination window.",
    "Call `{tool:list_window_titles}` (or `desktop_state`) to list windows and pick a target.",
    "To deliberately type into the current foreground window, set DESKTOP_TOUCH_REQUIRE_DESTINATION=0 (downgrades this stop to a warning — never a silent pass).",
  ],
  LensNotFound: [
    "Drop the lensId — Auto Perception tracks state when you pass windowTitle / tabId directly",
    "If you cached a lensId from a prior session, treat it as expired",
  ],
  BackgroundInputUnsupported: [
    "Target app does not accept background input - use method:'foreground' or omit",
    "For Chrome/Edge: use browser_fill instead",
  ],
  // Issue #197: focus_window auto-escalation (default SetForegroundWindow →
  // 100ms wait → re-enum → AttachThreadInput force-focus → re-enum) failed to
  // bring the target window to the foreground. Win11 enforces tight foreground
  // transfer rules (UIPI cross-elevation, calling-thread-not-foreground rule,
  // admin/non-admin asymmetry); when both the default and force paths are
  // refused we surface this typed code so callers stop trusting a silent
  // ok:true and choose a fallback path explicitly.
  ForegroundRestricted: [
    "Windows blocked SetForegroundWindow even after AttachThreadInput escalation — UIPI cross-elevation barrier or admin-only target.",
    "Run the MCP server elevated (admin) if the target is elevated, or match elevation levels on both sides.",
    "If the call originates from a background process or service, the OS suppresses foreground transfers — proxy the focus request via the foreground app.",
    "Skip explicit focus_window: tools that accept windowTitle directly (keyboard / desktop_act / browser_click) handle focus internally and may succeed where focus_window cannot.",
  ],
  // internal #286: terminal(action:'send'/'run') was about to bring Windows Terminal in front and
  // paste into it, and the destination failed a check; context.detail names which.
  WindowsTerminalTargetUnsafe: [
    "Nothing was typed. context.detail says why: tab_split (its selected tab is split into panes), tab_not_terminal (its selected tab is not a terminal, e.g. Settings), tab_unreadable (its selected tab could not be read), tab_changed (the selected tab changed while the window came forward; context.foregroundRestored:false says the window the user was in could not be put back), tab_reader_unavailable (this server cannot read Windows Terminal's tabs at all), foreground_moved (another window came in front while the tab was read or the pane was focused; send again), pane_not_focused (the pane did not take the keyboard focus), pane_focus_unavailable (this server's native addon is too old to focus the pane; nothing moved), own_tab (the selected tab is the one this server's client runs in: the text would arrive as the user's own input), and for method:'foreground_flash' minimized (the flash does not restore it).",
    "tab_reader_unavailable / pane_focus_unavailable: sending again gives the same answer. Native UI Automation is disabled (DESKTOP_TOUCH_DISABLE_NATIVE_UIA=1) or the native addon is too old; tell the user, or use a classic console (key_locker launch_console with host:'classic').",
    "tab_split / tab_not_terminal / own_tab: ask the user to select a terminal tab that is not split and is not the client's own, or open one with key_locker launch_console. Do not pass focusFirst:false (terminal) or type without a window to get past it: the text would go to whichever pane or control has the focus.",
    "minimized: restore the window (focus_window), or send without method:'foreground_flash'.",
    "tab_unreadable / tab_changed / pane_not_focused: read the terminal (terminal action:'read') and send again once its tab is settled. When context.foregroundRestored is false, tell the user first that the terminal was left in front.",
  ],
  // internal #387: terminal send with focusFirst:false found another window in front; nothing was sent.
  TerminalNotInFront: [
    "Nothing was sent: with focusFirst:false the text goes to the window in front, and context.inFront is not this terminal (null: no window is in front — the session may be locked).",
    "Send again without focusFirst:false (the default brings the terminal in front first), or use method:'background' for a classic console.",
  ],
  // internal #221: the window the call would bring forward is on another virtual desktop. Refused
  // by `_off-desktop.ts` so the user's desktop is not switched; the message carries this code.
  WindowOnOtherDesktop: [
    "Nothing was sent: the window is on another virtual desktop, and bringing it forward would switch the user's desktop.",
    "If context.sameTitleOnScreen is true, a window with that title is on this desktop — name that one exactly (its hwnd, where the tool takes one, or a more specific windowTitle) to act on it.",
    "To act on the window itself, ask the user to switch to its desktop or move it here, then retry.",
  ],
  // internal #380: the window is disabled while its own dialog is open (Notepad's Save As), so it
  // takes no input; refused by `_blocked-by-dialog.ts` before anything is focused.
  WindowBlockedByDialog: [
    "Nothing was focused or sent: the window takes no input while the dialog it opened is in front.",
    "To type into the dialog, pass context.dialogHwnd as hwnd (context.dialogTitle names it; a title is matched as a substring and can pick another window).",
    "To type into the window itself, the dialog has to be finished or closed first — if it is the user's, ask them.",
    "No context.dialogHwnd: no dialog of the window is showing. It may be minimized together with its dialog — bring it back (focus_window) and look (desktop_state hasModal) before typing again.",
  ],
  // ADR-029: a click / move / drag aimed at a point that is on no monitor.
  // Since Phase 2a mouse input reaches every monitor, so this is almost always
  // stale coordinates; the primary-monitor-only wording applies to an
  // installation running without its native input module, which the message
  // says explicitly. The first line therefore sends the caller to the message
  // rather than guessing — the two cases have opposite recoveries, and a static
  // list cannot know which one it is in.
  CoordinateOutsideReachableBounds: [
    "Read the error message first: it says whether the point is off every monitor (stale coordinates) or whether this installation is limited to the primary monitor.",
    // THE TITLE-FREE ROUTE LEADS, because this refusal's caller may have no title to
    // give. A coordinate-only `mouse_click` / `mouse_drag` carries a point and nothing
    // else, and the two providers of `reidentify_element` disagree about whether that is
    // enough: `desktop_discover`'s `windowTitle` is optional, `get_ui_elements`'s is
    // REQUIRED (`ui-elements.ts`, `getUiElementsSchema`). So at the kill-switch corners
    // the substituted name is registered and still not callable from where the refusal
    // leaves the caller — "the surface has this tool" and "this caller can call it" are
    // different questions, and the capability table only answers the first (gate 1,
    // 2026-09-13; the general sweep of this axis is B4's, this is the instance that
    // shipped). `screenshot` takes no required argument, so it leads and the tool is
    // offered to the caller who can name a window.
    "Off every monitor → the coordinates are stale: take a fresh screenshot and act on the new coordinates. If you can name the window the target is in, {tool:reidentify_element} gives its elements with current bounds.",
    "Limited to the primary monitor → move the target window onto the primary monitor (drag it, or press Win+Shift+Left/Right), then take a fresh screenshot and retry — or {tool:reidentify_element} on that window, once you can name it. Reinstalling or updating the server restores input on the other monitors.",
    "Retrying the same coordinate with mouse_click / mouse_drag / scroll / desktop_act / browser_click fails the same way — the coordinate is the problem, not the tool.",
    "If the target exposes UIA, click_element(name=…) invokes the element directly and never moves the cursor.",
  ],
  // ADR-031: a screenshot region that the capture backend of this process
  // cannot read. Like its cursor-side twin above, the three cases have opposite
  // recoveries — off every monitor (stale coordinates), overlapping a monitor
  // but running past the capturable area (coordinates are CURRENT; the
  // rectangle is what has to change), or a process limited to the primary
  // monitor — so the first line sends the caller to the message, which names
  // which one applies and why. The middle case must never inherit the
  // re-discover advice: re-discovering hands back the same rectangle, so that
  // loop cannot terminate.
  RegionOutsideCapturableBounds: [
    "Read the error message first: it names which of three cases applies — the region is off every monitor, or it overlaps a monitor but extends past the capturable area, or this server is limited to capturing the primary monitor. In that last case it also says whether per-window capture still works here, which decides the recovery below.",
    // Same title-free ordering as its cursor-side twin above, for the same reason and
    // by the same rule: a region is a rectangle, and this refusal's caller may hold no
    // window title at all, which `get_ui_elements` requires and `desktop_discover` does
    // not. Gate 1 named the twin; this one is the identical sentence one entry down, and
    // fixing only the instance that was reported is the shape that keeps coming back.
    "Off every monitor → the coordinates are stale: take a fresh screenshot, then capture the new region. If you can name the window the region was around, {tool:reidentify_element} gives its current bounds.",
    // No per-window route named here on purpose: an overhang can occur on
    // either backend, and whether screenshot(windowTitle=…) works depends on
    // the determinant — which the two lines below own. Shrinking is the one
    // answer that holds in every case.
    "Overlaps a monitor but extends beyond the capturable area → the coordinates are NOT stale; re-discovering returns the same rectangle. Shrink the region to fit the monitor.",
    // Keyed on what the message OFFERS, not on why the process is limited:
    // per-window capture and region capture are separate bindings, so an addon
    // can have one without the other. The message asks that question directly.
    "Limited to the primary monitor, and the message offers screenshot(windowTitle=…) → per-window capture still reads every monitor on this build, so use it.",
    "Limited to the primary monitor, and the message says window capture would fail too → this build cannot read another monitor either way: move the window onto the primary monitor, or reinstall / update the server to restore multi-monitor capture.",
    "Retrying the same region fails the same way — the region is the problem, not the tool. screenshot(detail='meta') still lists every monitor and window, including the ones that cannot be captured this way.",
  ],
  // ADR-031: the capture backend ran and produced nothing. Distinct from the
  // bounds refusal above: the region was fine, so re-discovering it changes
  // nothing. Per-window capture leads because it reads through a different
  // Windows API (PrintWindow / WGC) and routinely works when a screen read
  // does not.
  CaptureBackendFailed: [
    "Capture the window directly with screenshot(windowTitle=…) — it reads through a different Windows path (PrintWindow / Windows.Graphics.Capture) that usually works when a whole-screen read does not.",
    "If this is a remote-desktop session, reconnect to it and retry — a disconnected session has no desktop to capture. A lock screen or a UAC prompt blocks capture the same way until it is dismissed.",
    "Transient failures happen while displays are being added, removed or rearranged: retry once after the layout settles.",
    "If the message says the monitor layout could not be read, the whole-screen capture cannot pick a rectangle at all; screenshot(windowTitle=…) and screenshot(detail='text') do not depend on it.",
    "The failure is recorded in the diagnostic log (%USERPROFILE%\\.desktop-touch-mcp\\logs\\diagnostic.log, `\"kind\":\"capture\"` entries) with the requested region and the capture backend in use.",
  ],
  // ADR-029 Phase 2a: the coordinate was fine, but Windows would not put the
  // pointer there. Nothing was clicked. Recovery has nothing in common with the
  // unreachable-coordinate case above, which is why it is a separate code:
  // re-discovering returns the same (correct) point and fails identically.
  // click_element leads because it is the one route that works while the cursor
  // is held, whichever cause applies.
  // ADR-036 — the window this act was aimed at is gone. The advice has to do two things, and the
  // second is why this entry exists at all: say where to go, and CLOSE the road the generic
  // fallback would have opened. `executor_failed`'s advice is "fall back to mouse_click", and the
  // only coordinates a caller holds are the entity's rect — which is where that window used to
  // be, so following it presses whatever moved in behind it. Measured on Windows 2026-09-09: with
  // no entry here the envelope came back "Inspect the underlying error and retry with adjusted
  // args", which does not forbid the coordinate retry either — a weaker version of the same road.
  AimWindowGone: [
    "Re-run {tool:reidentify_element}: the window this act was aimed at no longer exists, so the lease and every entity taken from it describe something that is gone.",
    "Do NOT retry by coordinate. The entity's rect is where that window used to be, and another window may be occupying it now — the click would land on that one.",
    "If the app was expected to close (a dialog that was dismissed, a document that was saved), this is the normal outcome and there may be nothing left to do.",
    "If the app was NOT expected to close, it may have crashed or restarted: {tool:reidentify_element} will show the replacement window, which needs a fresh lease — the old handle is not reusable.",
  ],
  // ADR-036 — the handle belongs to somebody else now. The advice has to say the thing that is
  // easy to miss: nothing failed. The action was refused because it would have worked, on a window
  // the caller never looked at.
  AimIdentityChanged: [
    "Re-run {tool:reidentify_element}. The window this act named has gone, and Windows has given its handle to a different window — the lease, the entities and their coordinates all describe a window that is gone.",
    "Nothing was done. This is a refusal, not a failure: an action addressed to that handle would have reached whatever holds it now, which is not what was discovered. Any of three things happened — another process took the handle, the same process was restarted, or the same program put a different KIND of window on it — and the recovery is the same for all three.",
    "Do NOT retry with the same handle, and do NOT retry by coordinate: both address whatever occupies that window's place now.",
    "If the application was expected to restart (an update, a crash, a document reopened), the new window is a normal target — discover it and take a fresh lease. Handles are not stable across a restart.",
  ],
  // ADR-036 item 6 — the point is covered. The advice must not send the caller back to
  // desktop_discover as its first move: the coordinates are already right, and a fresh lease
  // returns them unchanged with the same window on top.
  //
  // **And the line that names the covering window is back, because item 13 landed.** It was removed
  // on 2026-09-10: the engine's `AimOccludedError` named the window — title, handle and point — and
  // `desktop-register.ts` rebuilt the error with fixed text that named nothing, keeping only the
  // class. The advice survived that rebuild and the message did not, so a line saying "read the
  // message" pointed at text the caller never receives (win2). Paired with the next line, which
  // says to pass that name to `focus_window`, it told the caller to use a title the envelope
  // withholds — the same family as the refusal that recommended the press it had just refused.
  //
  // What changed: the engine's sentence now travels as `TouchResult.detail` and lands in
  // `if_unexpected.detail`. **The line below points at that field by name rather than at "the
  // message"** — a caller cannot read a field that is not in the response, and the previous version
  // of this line was a promise about a field that did not exist.
  AimOccluded: [
    "Another window on top of the point this act would have pressed would take the press, so nothing was done. Windows' own hit test decides this, and an overlay whose pixels let presses through there — a click-through HUD, the fully transparent parts of a per-pixel-alpha layer — is not counted. On a build whose native addon cannot ask Windows, the window list decides instead, and any window on top counts unless it has both WS_EX_TRANSPARENT and WS_EX_LAYERED.",
    "The detail field in if_unexpected names the window that is on top — its handle always, its title when it has one — as the engine saw it at the moment of the refusal. That is the window in the way; the window you named is the one to bring forward. (Under include:[\"envelope\"] the failure hint sits at data.if_unexpected.)",
    "Bring the intended window forward (focus_window with its title) and act again — this is the case the specification calls 'block or refocus', and the refocus is left to you because raising a window is itself a focus change.",
    "Or act through a route that does not use coordinates: click_element(name=…) invokes through the accessibility API, which reaches a window that is not on top.",
    "Re-running {tool:reidentify_element} does NOT help by itself. The entity's coordinates are correct; what is wrong is what is drawn over them.",
  ],
  // ADR-036 — the aimed press would land outside the window the call named. Every line here has
  // to hold one door shut: `executor_failed` opens with "fall back to mouse_click using the entity
  // rect center", and that centre is the point this refusal just rejected. Unlike AimWindowGone
  // the window is still there, so re-discovering is not a consolation — it is the fix.
  AimPointOutsideWindow: [
    "Re-run {tool:reidentify_element} and act on the entity it returns now: the window this act named is still open, but the coordinates taken from it can no longer be trusted.",
    "A window that moved WITHOUT resizing does not reach here — the point is carried with it by the same offset, when the coordinates were measured in the same read that measured the window. Among the reasons that do reach here: the window was minimised; it changed SIZE, and a resize may have reflowed the contents, so it is refused even where the point still falls inside; it moved WHILE it was being discovered, in which case that snapshot's coordinates were measured against more than one position and no correction can describe them — discover again once the window has settled; the coordinates came from a lane whose measurement moment cannot be established, such as a stored visual snapshot captured while the window was somewhere else; or they were captured in a window OTHER than the one this act named — a menu, dialog or dropdown has an origin of its own and does not move with the window that owns it, so it is followed only while it is still what sits under the point. A move large enough to put the point off the window is usually answered earlier, as entity_outside_viewport — that check passes uia / cdp / terminal entities without looking, so it is not a second guarantee.",
    "Do NOT retry by coordinate. Whatever is under that point now would take the press.",
    "If the window was minimised, restore it first (focus_window), then re-run {tool:reidentify_element}: a minimised window reports its rectangle at -32000 and no point on screen belongs to it.",
    "If the window keeps moving (a drag in progress, an animation), wait for it to settle before discovering — a rectangle read mid-move goes stale the same way.",
  ],
  // ADR-036 — every route to the named window failed and the coordinate fallback is refused. Same
  // door as the stale-aim entry above, different cause: the aim is current, the attempt failed. So
  // this advice may offer element-level routes, which a stale rect must not be given. Covers the
  // click path and the write ladder — the message names which one, and both refuse the same press.
  // The detail's line comes first: re-discovering helps only one of the failures it can name, and a
  // caller reading top-down would otherwise spend a round trip on the other three (win の外からの読み).
  AimRouteFailed: [
    "if_unexpected.detail says which failure it was when the backend's answer is one this server recognises — the element was not found, or the element the route matched does not support this action through UI Automation, is disabled, or is read-only — and says nothing more when it is not: on this road an unrecognised answer can be a shell rejection carrying the command that produced it. Not found: re-discover. No pattern for this action (a custom-drawn button, a canvas): act on a different affordance or reach it by keyboard navigation. Disabled: find what enables it before trying again. Read-only: it does not take typed text — act on the control that edits it, or read the value instead. The route matches by name, so when another element's name contains the same text, the answer can be about that element.",
    "When the detail names no failure, or says the element was not found: re-run {tool:reidentify_element} — the attempt on the window this act named failed, and the entity may have changed name, moved in the tree, or gone. For the other failures it names, re-discovering does not help: a disabled element is left out of the list until it is enabled, and the others come back giving the same answer until their state changes.",
    "Do NOT fall back to mouse_click on the entity's rect. A coordinate is not aimed at any window, and when the detail says disabled the control would not take the press either — the ladder stopped here rather than making one that does not do what was asked.",
    "When the detail says the window stopped answering during the press or write, or that the press call failed after it was made: it may already have happened. Look at the window first (desktop_state, or a screenshot of it); do NOT press again, click_element included — that would be a second press.",
    "Otherwise, for a click: click_element(name=…) is worth one try while the entity is on screen — it re-resolves the element through the accessibility API instead of reusing the lease's locator, and controlType narrows it when the route matched another element by the same text. It runs the same enabled and pattern checks, so a disabled element gives it the same answer.",
    "For type / setValue: both the UIA value route and the background write are already spent. A foreground type delivers to whatever holds focus, so bring the intended window forward first and confirm it is the one you named; otherwise re-discover and act on the fresh entity.",
  ],
  // ADR-036 family 2 — the keyboard rung refused to post, because the characters would not have
  // reached the field named. Every line has to keep one door shut: `executor_failed` advises a
  // foreground type, and whatever holds the focus would take those characters.
  // ONE CORNER'S LANGUAGE, DELIBERATELY LEFT LITERAL. Every producer of this code is on
  // the v2 road (`desktop-executor.ts` raises it, `desktop-register.ts` wraps it), so
  // there is no corner where `desktop_discover` and `desktop_act` are not the tools the
  // caller has — and nothing here for a presenter to vary.
  //
  // Two rounds got this wrong in opposite directions. First one line was converted and a
  // sibling was not, which a non-v2 rendering would have read as `get_ui_elements` and
  // `desktop_discover` in one breath. Then BOTH were converted "for consistency" — and
  // the same sentence still carries `desktop_act action='click'`, which is v2-only and
  // has no capability at all, so the mixed-corner refusal the fix claimed to remove was
  // still there, one clause over, with the comment above it saying otherwise (gate 2 on
  // `42524cb`, 2026-09-13, quoting my own comment back).
  //
  // Converting the rest needs a sixth capability for "click an entity by identity",
  // which buys nothing at a corner that cannot exist. Producer reachability is the
  // argument, and it is the same one the floor exception and `ui-elements.ts` use — so
  // it is written here rather than left as the reason a line looks unconverted.
  KeyboardTargetUnsafe: [
    "Nothing was typed. if_unexpected.detail names the ground: other_control (the focus is on a different control in the same window), other_window (the focus is in a different window from the field you named), read_only (the control that would have received the characters does not take typed text), or disabled (the field you named, or its window, does not take input now).",
    "other_control / other_window: put the focus on the field you named, then type again — the background write goes to whatever holds the focus. if_unexpected.detail names the way back for the road this act took. When it named its window by title, desktop_act action='click' on the same entity does it: a text field has no UIA invoke, so it is clicked at its position — checked against the window it was captured in when that window's handle was recorded. When it named its window by handle, no route here moves the focus to a text field yet (that click answers aim_route_failed): re-run desktop_discover by the window's title and click the field from there — except for a common dialog (Save As, Open), whose title resolves to a handle as well, so that road does not open there either. When the detail says the field did not take the value and the focus was then on another control, the field may not take the keyboard focus at all: click it once and type again, and if the same refusal repeats, stop — it cannot be typed into from here.",
    "other_window: bring the field's window forward first (focus_window) — it comes forward with the focus it last had, which is often enough, and the window that holds the focus is usually drawn over the field, which makes a click on it answer aim_occluded when the act has a window handle to check that point against.",
    "read_only: the field does not take typed text. Act on the control that edits it, or read its value instead; typing again gives the same answer until its state changes.",
    "disabled: the field — or the window it is in — is disabled. Answer or wait out whatever disabled it, then re-run desktop_discover and type again; clicking it does not help, a disabled control takes no clicks either. desktop_discover does not list a disabled field, so while it is missing there it is still disabled, not gone.",
    "Do NOT type through the foreground instead (keyboard with method:'foreground'), and do NOT retry by coordinate: whatever holds the focus would take the characters, which is what this refusal stopped.",
    "If the field may have changed or gone, re-run desktop_discover and act on the fresh entity.",
  ],
  // internal #227 — desktop_act and Windows Terminal: the foreground paste was not allowed.
  ForegroundNotAllowed: [
    "Windows Terminal takes input only through the foreground; if_unexpected.detail says why that did not happen: the user declined, dismissed the question, or did not answer; this client cannot ask; the terminal is on another virtual desktop or no longer open, or its window, process or active tab changed or could not be read, or it is the window in front (the client may run in one of its tabs — use a terminal in another window), or its selected tab is split into panes or is not a terminal; the text or the window title cannot be shown in full (more than one line, over 600 / 200 characters, or a control, bidirectional or invisible character); or the paste itself failed, in which case the detail says whether anything was typed — read the terminal before any retry.",
    "If the user declined, dismissed or did not answer it, do NOT type into the terminal another way — not keyboard, not clipboard, and not terminal(action:'run'/'send'), which types into Windows Terminal through the foreground without asking: that works around their answer. Ask in the conversation first, and do not repeat the act after a timeout.",
    "If this client cannot ask, typing into Windows Terminal is not possible here: tell the user, who can type it themselves. Do not use terminal(action:'send'/'run') or keyboard(action:'type') instead: they do not ask.",
    "Every type is asked about, so chain commands on one line (a; b or a && b, up to 600 characters) rather than one act each. On another virtual desktop: ask the user to switch to it, or move the terminal here.",
  ],
  // ADR-036 item 16 — the entity could not be found: missing from the live view (or the view has
  // expired), or answered "not found" by the native UIA engine that also read it, on an act that named its
  // window by title, whose press where it used to be is refused. The cause is not known, so none is
  // asserted (gate 2 on #624). Re-discovering is the recovery, and a coordinate is exactly what
  // must not be tried.
  EntityNotFound: [
    "Re-run {tool:reidentify_element} and act on the fresh entity: the element this lease described could not be found — it may have been removed, renamed or moved, another window with the same title may have answered, or the view it came from may have expired.",
    "Do NOT retry by coordinate: the entity's rect is where the element used to be, and whatever is there now would take the press.",
    "If the element should still be there, let the page or dialog settle and discover again — a list that is re-rendering can drop an element for a moment.",
  ],
  // internal#125 — the two lease mismatches got their own names, so they need their own advice.
  // Without an entry here the promotion splits the CODE and leaves the advice empty: the resolver
  // answers `[]` for a code it has no entry for, and `renderAdviceWithFloor` turns `[]` into
  // `undefined`, which drops the key entirely (measured, not inferred). Both say what the lease
  // could not vouch for and both refuse to suggest a coordinate — the press this refusal exists
  // to stop is exactly the one a caller reaches for next.
  LeaseDigestMismatch: [
    "Re-run {tool:reidentify_element} and act on the fresh entity: the element is still there, but the evidence it was described by no longer matches, so the lease does not vouch for what would be acted on. WHICH property changed is not reported here.",
    "Do NOT retry by coordinate: whatever changed may be what moved the element, and the old rect is where it used to be.",
  ],
  // **The cause is not asserted below** — the `EntityNotFound` entry does the same, for the same
  // reason (gate 2 on #624). A superseded view arrives here since internal #361 (a lease from a view
  // that a later discover of the same window replaced; before, `entity_not_found`), so it is named as
  // one way this happens, not as the cause. Other generations that do not match have reasons this
  // layer cannot see — including a caller passing a `targetGeneration` that never came from a lease,
  // where naming a cause would be simply false (Opus review Round 1, 2026-09-18).
  LeaseGenerationMismatch: [
    "Re-run {tool:reidentify_element} and act on the fresh entity: this lease's targetGeneration is not the one the view is on now, so the ids it carries describe a snapshot the server no longer answers from. Pass the lease back exactly as discover returned it. One way this happens: a later discover of the same window replaced the view this lease came from — act with leases from the latest discover.",
    "Do NOT retry by coordinate: an id whose generation no longer matches says nothing about where its element is now.",
  ],
  // R3 tool exclusion. Not a route that failed: a window this server may not touch at all. The
  // advice is deliberately short on alternatives — every "try the other tool" line would be an
  // instruction to walk around a security boundary. Worded for BOTH families: `desktop_act`'s
  // envelope reaches it through `reason:"window_excluded"`, and the two producers that spell
  // `WindowExcluded: …` into the message (`_resolve-window.ts`) reach it through the declared-code
  // arm of `classify`, so it must not claim a click was attempted.
  // ADR-036 item 6 — the same registry met at a COORDINATE. Its own key, because sharing
  // `WindowExcluded`'s meant publishing two lines that are false here: that the caller's own window
  // is excluded ("Nothing was done to it"), and that the recovery is to act on a different window —
  // when their window is fine and perfectly touchable. A third named the key locker in prose, which
  // handed back the identification the refusal's own detail was written to withhold (gate 2, Opus
  // sandbox review, 2026-09-10).
  //
  // **Nothing here describes the covering window.** Not its title, not its handle, not what it
  // belongs to. A caller told only "something is over the point" can still act; a caller told what
  // it is has been given the thing the registry exists to keep.
  AimBlockedByExcludedWindow: [
    "A window this server may not act through is over the point this act would have pressed, so nothing was done. Your window is NOT the excluded one — it is still there and still actionable; something else is drawn over that point right now.",
    "Do NOT retry by coordinate. mouse_click / keyboard at the same point would reach that window through a route that does not check this, which is the press being refused here.",
    "Act through a route that does not use coordinates: click_element(name=…) invokes through the accessibility API, which does not move the cursor and does not press whatever is on top.",
    "Or wait for the point to clear and act again — a window that covers it now need not cover it in a moment. Re-running {tool:reidentify_element} does not help by itself: the entity's coordinates are correct; what is wrong is what is drawn over them.",
    "Nothing in this response describes the window in the way, by design.",
  ],
  // internal #154. The caller named an action the target does not advertise, and **nothing was
  // done** — which is what separates this from `ExecutorFailed`, where a road was taken and failed.
  //
  // The line that has to be here is the one about the SUBSTITUTION, because the caller's next move
  // depends on which they meant. Measured: `select` on a button used to answer `ok:true` with bytes
  // identical to `click`'s, so "it pressed it for me" was indistinguishable from "it did what I
  // asked".
  //
  // **THE SUBJECT OF THE LAST LINE IS `desktop_discover`, NOT "this product"** (gate 2). An earlier
  // wording said no provider advertises `select` anywhere — and `uia-bridge.ts`'s `deriveAction`
  // returns exactly that word for a ListItem, which `screenshot(detail='elements')` and
  // `workspace_snapshot` print. A caller can read `action:"select"` off one of those, ask for it
  // here, and be told it does not exist. The recovery is still right; the reason would have
  // contradicted what they had just read.
  ActionNotOffered: [
    "The target does not advertise this action, and nothing was done — this is not a road that was tried and failed.",
    "If you meant to press it, ask for it: desktop_act(action='click') or action='invoke'. Do NOT assume the two are interchangeable — before this refusal existed, a substituted press answered ok:true and looked exactly like a requested one.",
    "The entity's affordances in the desktop_discover response say which actions it offers; action='auto' picks one of them for you.",
    "A type or setValue on a control UI Automation reports as a button, check box, radio button, hyperlink or menu item is this refusal too: none of them takes text, so nothing was typed — if you meant to press it, ask for click or invoke.",
    "desktop_discover offers 'select' only on a list, tree or grid item read through UI Automation that exposes SelectionItem; on any other target (a combo entry, a tab, a web element, an item without it) asking for it is this refusal — click the item instead.",
  ],
  // Internal #247 — `WindowFrozenError` (`engine/window-frozen.ts`) declares this code.
  // Mac port (M2-1): macOS gives Accessibility to the app that runs the server, not to the server
  // itself, and only the user can grant it. Nothing on the desktop can be read or done until then.
  // Measured on macOS 27 (2026-10-04, M3-3, Japanese UI): the user could not find "Accessibility" —
  // the pane is titled 「デバイスの制御とデータへのアクセス」 there — and a grant
  // made while the server runs is not seen until the server restarts. So: a command that opens the
  // pane, and which thing to restart.
  PermissionRequired: [
    "Run `open \"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility\"` (or System Settings > Privacy & Security > Accessibility — on recent macOS the pane can have another name) and turn on the app that runs this server (Terminal, iTerm, VS Code, the Claude app, ...).",
    "For window titles and screenshots, grant Screen Recording to the same app now too: `open \"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture\"`.",
    "Then restart this MCP server once — restart or reconnect it in your MCP client, or restart the app that runs it: a server that was already running did not see a new Accessibility grant.",
  ],
  WindowFrozen: [
    "Nothing was read: the window's app is suspended by Windows, so UI Automation reads nothing from it and a capture would show its last frame, not what it shows now.",
    "Restore or show the window (focus_window, or the user brings it back), then read it again. Retrying while it stays minimised or hidden returns the same.",
  ],
  // Public #1067 — `WindowMinimizedError` (`engine/window-minimized.ts`) declares this code.
  WindowMinimized: [
    "Nothing was captured: the window is minimized, so a capture would be only its caption buttons and its controls are not where they would be reported.",
    "Restore it with focus_window (or window_dock), then capture it again. Retrying while it stays minimized returns the same.",
    "To read its controls without restoring it, {tool:reidentify_element} still reads UI Automation for apps that keep their tree while minimized (Chrome does).",
  ],
  // Public #1070 — `mouse_click` / `mouse_drag` with a captureId (`_capture-space.ts`) declare these codes.
  CaptureNotFound: [
    "Nothing was clicked: the captureId names no capture in the screenshot cache. Captures are pruned as new ones are taken; a mistyped or truncated id answers the same.",
    "Take a new screenshot of the window (dotByDot:true) and use the captureId its reply gives.",
  ],
  CaptureHasNoOrigin: [
    "Nothing was clicked: this capture's reply gave no screen origin, so its pixels cannot be placed on screen.",
    "Take the screenshot again with dotByDot:true, and use that captureId. Or click in screen coordinates without captureId.",
  ],
  CaptureWindowMinimized: [
    "Nothing was clicked: the window the capture was of is minimized and was not restored (homing:false, or restoring it was refused), so its old place on screen belongs to whatever is behind it.",
    "Restore it with focus_window, or click again with homing on (the default), which brings it forward first.",
  ],
  // Public #1068 / #1070: mouse_click({text}) clicks only a whole label read now; these click nothing.
  TextNotFound: [
    "context.read lists every label read now with its element number, region and OCR confidence (context.near: those equal to the text but for the OCR's o/0, l/1/i or a dash read as ー/・, or but for a Japanese access key such as ヘルプ(H) — which can be a different control from a ヘルプ the read missed); if one is the one you meant, click it with mouse_click({captureId: context.captureId, element}) when context.captureId is present, or call again with its text. A label with low confidence may be the one you want with its text misread: judge by its place.",
    "Text that is part of a longer label is not matched; a label UI Automation can see is clicked by click_element.",
  ],
  TextNotUnique: [
    "When context.captureId is present, click one of context.matches by its element number with mouse_click({captureId: context.captureId, element}) — pick by region against the labels in context.read (which one is under or beside the label you mean); otherwise pass nth (1-based, top to bottom then left to right).",
  ],
  CaptureWindowGone: [
    "Nothing was clicked: the window the capture was of is gone (closed, or its handle now names another window), so no window holds the image's pixels.",
    "Do NOT retry the same coordinates without captureId: whatever is at that place now would take the click. Take a new screenshot of the window that is there now and click in that capture.",
  ],
  // internal #182. The value road wrote, UI Automation answered success, and the control's value
  // did not move — so nothing was written, and the caller must not read the refusal as "try harder
  // on the same control". Measured on a WinForms NumericUpDown: a keystroke fallback landed at the
  // inner edit's caret and produced a different wrong value.
  ValueNotApplied: [
    "The write was accepted, but what it should have changed read back unchanged, so this act does not report it written: a control's value through UI Automation (the native client; nothing else was tried), or Word's visible page text after a type (the text may have landed out of view, or later). For a WinForms combo box, the text read back DIFFERENT from what was typed — an AutoComplete may have completed it — and the detail says what the box now holds. Or the native UI Automation write FAILED after the field's value had changed to another value, so part of it may have been written; the detail says so.",
    "Do NOT retry the same act blindly. For a control: do NOT fall back to keyboard / type into the same control — on a WinForms NumericUpDown a keystroke landed at its caret and left a different wrong value ('42420' for '4242'). For Word: look at the document first (screenshot), so the text is not typed twice.",
    "For a control, re-run desktop_discover and check the field before writing again — a control that applies a value later than that reads back unchanged; if it still holds its old value, look for the field that holds the text (a spin box or combo box can expose an inner edit). For a WinForms combo box that read back different, nothing was undone: it holds the text the detail names, and the application takes it when the focus leaves the box — set it again only if that is not the value you want. For a write that failed after the value changed, look at this field first: it may hold part of the text.",
  ],
  WindowExcluded: [
    "This window is excluded from every tool surface of this server, by design: the key locker's own windows are excluded so a secret being typed cannot be read or driven by the same session. Nothing was done to it.",
    "Do NOT retry by coordinate. mouse_click / keyboard at the window's rectangle would reach it through a route that does not check the exclusion — which is the press the exclusion exists to prevent.",
    // "on a different target" WAS ATTACHED TO THE WRONG HALF. `get_windows`, the
    // kill-switch provider here, takes no arguments — there is not even a flag to ask —
    // so a clause telling the caller to aim it somewhere cannot be followed, and it is
    // not a by-identity tool either. The listing and the by-identity retry are two
    // different acts; the sentence now says so instead of hanging one modifier off
    // both (gate 2, 2026-09-13).
    "Act on another window: {tool:list_window_titles} shows what is open, and any by-identity tool aimed at a different target returns what this server may touch.",
    "If the excluded window is a prompt waiting for a person — the key locker's own dialog — it is theirs to answer; this session cannot answer it for them.",
  ],
  CursorPlacementBlocked: [
    "click_element(name=…) invokes an element through the accessibility API without moving the cursor, so it works while the pointer is held.",
    "If a full-screen game or another app is holding the cursor, leave or close it, then retry.",
    "If this is a remote-desktop session, reconnect to it and retry — a disconnected session has no interactive desktop to move the pointer on.",
    "If the monitor layout could not be read, or a monitor was just added or removed, the point may be stale — re-run {tool:reidentify_element} and act on the new coordinates. Where the failure says which, it is in if_unexpected.detail on the act path and in error on a flat tool result.",
  ],
  // Reserved (currently unreachable): the producers (the keyboard.ts /
  // terminal.ts flash paths) reject with this compact code when the resolver
  // picks a channel this build does not implement (`cooperative_bridge`,
  // ADR-013 Option F) — but the resolver never constructs that kind (it exists
  // only in the type union in engine/background-channel-resolver.ts), so today
  // no call reaches the reject. Pre-registered per the matrix §5.2
  // false-positive policy: the compact-message sweep in round 6 found that if
  // it ever fired it would have shipped as `ToolError` with no advice (the
  // producers write only the code; the leading-code arm in `classify` covers
  // that shape). No `method:'background'` line here on purpose: the only
  // terminal class that reaches this path is Windows Terminal, and WT rejects
  // the background channel (`bg-input.ts` reports `wt_xaml_pipeline`), so that
  // advice would send the caller into a second dead end (Round 7 P2-3).
  ForegroundFlashChannelNotImplemented: [
    "method:'foreground_flash' is only implemented for the Windows Terminal clipboard path; this window resolved to a different channel (context.kind names it).",
    "Use method:'foreground' — it types into the window after focusing it and does not depend on the flash channel.",
  ],
  // OQ8 — see the classify arms for these four (RequiresTarget / Unsupported /
  // TabDragBlocked / CrossWindowDragBlocked). The advice moved here verbatim
  // from the call sites, where it was being nested under `context` instead of
  // reaching the root `suggest` the server instructions tell the model to read.
  ForegroundFlashRequiresTarget: [
    "method:'foreground_flash' needs a target window — pass windowTitle (or hwnd).",
    "Without a target there is nothing to flash to the foreground; use method:'foreground' to type into whatever is already focused.",
  ],
  ForegroundFlashUnsupported: [
    "method:'foreground_flash' resolved to a channel this window cannot accept.",
    "Try method:'foreground' — it works for Chromium, UWP and other non-terminal windows, and for terminal targets that reject the flash path.",
    // The values a resolver can actually produce ON THIS PATH — see
    // `BackgroundUnsupportedReason` in engine/background-channel-resolver.ts.
    // Naming a reason no path emits would send the model looking for a cause
    // that never applies (Round 3 P2-2). `no_supported_channel` was listed here
    // until Codex round 6 pointed out that both producers pass
    // `allowedChannels: ["wm_char", "clipboard_flash"]`, so `wt_xaml_pipeline`
    // becomes a channel and the remaining rejections always carry one of the
    // three below — `no_supported_channel` needs wm_char to be excluded, which
    // no flash call site does.
    "context.reason says why the channel was rejected (`chromium`, `uwp_sandboxed` or `class_unknown`).",
  ],
  // OQ8 follow-up (6th hole of the same class): the flash channel WAS
  // available but the sequence failed. `context.reason` names where.
  //
  // The advice is keyed to the reason because the reasons do not share a
  // recovery, and the wrong one is worse than none (Round 3 P1 / Round 4 P1).
  // The three groups that matter, traced through
  // `win32/foreground_flash.rs::foreground_flash_inject`:
  //   - NOTHING WAS PASTED: the two `validate_input` rejects, every
  //     `ClipboardError` (they fire while saving/writing the clipboard, before
  //     the paste keystroke), `foreground_steal_denied`, `focus_wait_timeout`,
  //     and the addon-missing shortcut in `engine/bg-input.ts`. "Not pasted" is
  //     not the same as "no side effect": steps 4-10 live in one IIFE, so an
  //     early return from step 5 (`focus_wait_timeout`) or step 6/8
  //     (`send_input_failed`) skips the foreground-restore block at its tail
  //     and LEAVES THE TARGET IN FRONT. Only the clipboard restore runs after
  //     the IIFE. That is why those reasons carry a focus_window line — hedged,
  //     because `already_foreground` (target was the front window to begin
  //     with) skips the steal while both reasons can still fire, and then there
  //     is no earlier window to return to. The native side knows which case it
  //     was (`foregroundStealMethod`) but only puts it on the SUCCESS result,
  //     so the failure envelope cannot say (Round 6 P2-1).
  //   - ALREADY PASTED: `foreground_restore_failed` is raised after step 6/8,
  //     so a resend double-inputs. Caveat: `inner?` propagates before the
  //     `paste_warning_detected` check, so this reason can MASK an intercepted
  //     paste where nothing landed — hence "read the target", not "assume".
  //   - AMBIGUOUS: `send_input_failed` covers both the Ctrl+V of step 6 (not
  //     pasted) and the Enter of step 8 (pasted, Enter missing), and the two
  //     are indistinguishable from the reason alone.
  // A clipboard paste is never partial, so no reason means "truncated".
  // `context.reason` may also be a value not listed here — an unknown native
  // error passes its raw message through (`bg-input.ts` KNOWN_FLASH_REASONS),
  // which is why the first line points at `context.rawError` too.
  ForegroundFlashFailed: [
    "Read context.reason first — it says where the sequence stopped, and the recoveries are mutually exclusive. If the reason is not one of the ones below, context.rawError carries the raw message from the native path.",
    "Nothing was pasted, and an identical retry fails identically: input_contains_newline (send one line per call — terminal(action:'send') can add the Enter itself via pressEnter, and for keyboard:type follow the line with keyboard({action:'press', keys:'enter'})), input_exceeds_paste_warning_threshold (split the text into smaller calls — for terminal(action:'send') pass pressEnter:false on every chunk but the last, or each chunk runs as its own command), clipboard_empty_failed / clipboard_alloc_failed / clipboard_set_data_failed (the clipboard could not be written) / hidden_owner_create_failed (the helper window that clipboard write needs could not be created) — for all four, use method:'foreground').",
    "wt_paste_warning_intercepted: the terminal's paste warning appeared, so the text was NOT pasted, and it may still be on screen — check the target and dismiss the dialog before retrying, then use method:'foreground'.",
    "send_input_failed: either the paste keystroke or the Enter after it was refused, so the text may be fully pasted with only the Enter missing, or not pasted at all. Read the target before resending — a blind resend can double-input. Unless the target was already the front window, it was also left in front and not switched back, so focus_window returns you to the window you were using. If context.rawError says the native addon is missing, nothing was sent at all and the server needs reinstalling.",
    "foreground_restore_failed: the paste had already been sent; what failed was switching back to the window that was in front. Bring it back with focus_window, and read the target rather than resending — for a Windows Terminal target this reason can also hide an intercepted paste where nothing landed.",
    "focus_wait_timeout: nothing was pasted. Unless the target was already the front window, it was brought forward and not switched back, so restore the window you were using with focus_window; then retry once, or fall back to method:'foreground'.",
    "foreground_steal_denied / clipboard_lock_contention: nothing was pasted and the foreground was left as it was — usually transient, so retry once, then fall back to method:'foreground'. For foreground_steal_denied specifically: if the target runs elevated (admin) and this server does not, Windows refuses the steal for good, so match elevation levels instead of retrying.",
  ],
  TabDragBlocked: [
    "To move the window, drag from the window border or use Win+Arrow keys instead.",
    "Pass allowTabDrag:true if you intend to rearrange or detach a tab.",
  ],
  CrossWindowDragBlocked: [
    "Pass allowCrossWindowDrag:true to confirm cross-window or desktop drag intent.",
    "If the drag was meant to stay inside one window, re-read the coordinates — one of the endpoints is landing outside it.",
  ],
  BackgroundInputIncomplete: [
    // Conditioned on the tool: for keyboard:press, retrying via the foreground
    // path replays a combo whose modifiers may still be held — the opposite of
    // what the last line warns about (Round 4 P3-8).
    "Input sent partially - for keyboard:type and terminal:send, retry with method:'foreground' for full input",
    "Check context.sent vs context.total when the failure carries them — they say how much arrived",
    // keyboard:press has no count to report: a combo fails as a whole boolean,
    // and the code deliberately does NOT fall through to the foreground path
    // because that would replay the combo (PR #64 Codex P1). Saying "check
    // sent vs total" at that site pointed at fields its envelope never carries
    // (Round 3 P2-3).
    "keyboard:press reports context.keys instead: a combo has no partial count, and a modifier may still be held down in the target, so confirm the window with desktop_state before resending",
    // Kept from the keyboard:press / terminal:send call sites when their
    // hand-written suggests were removed. It is the one line those sites had
    // that this dictionary did not, and dropping it would have lost the only
    // pointer to the elevation case (BackgroundInputNotDelivered and
    // BackgroundKeyNotDelivered carry the same advice).
    "If the target runs elevated (admin) and this server does not, foreground delivery may be required — UIPI blocks WM_CHAR across that boundary",
  ],
  BackgroundInputNotDelivered: [
    "Retry with method:'foreground' — post-send UIA read-back could not find the input echoed in the terminal buffer.",
    "Common cause: Windows Terminal (WinUI/XAML host) silently drops WM_CHAR; use foreground SendInput.",
    "Common cause: terminal runs elevated (admin) while caller does not — UIPI blocks PostMessage.",
    "False-positive cause: hidden-input prompts (password / sudo / ssh / Read-Host -AsSecureString) accept WM_CHAR but suppress echo, so this check cannot distinguish delivery from drop. Use method:'foreground' for credential entry.",
  ],
  // Issue #245 系統②b: keyboard({action:'type', forceKeystrokes:true, use_clipboard:false})
  // refused to inject when the target window's IME is currently ON. Without
  // this guard the keystrokes would feed the IME composition pipeline and the
  // resulting text would not match the requested `text` (silent romaji
  // conversion). The handler reads IME open-status via the Imm32 bridge
  // (`ImmGetDefaultIMEWnd` + `WM_IME_CONTROL`) before the inner pipeline,
  // so the failure is fast and lossless — no characters have been sent yet.
  ImeOnDuringType: [
    "Pass forceImeOff:true to flip the IME OFF for the duration of this call (and restore in finally).",
    "Pass use_clipboard:true to bypass the keystroke pipeline — pasted text is not run through IME conversion. This does not help while a composition is already in progress: the paste keystroke is consumed by the IME, so commit or cancel it first.",
    "Drop forceKeystrokes (default false) so auto-clipboard promotion handles non-ASCII / IME-active windows transparently.",
    "Diagnose live state via desktop_state — hints.imeOpen reports the focused window's IME composition mode.",
  ],
  // Internal #322: keyboard({action:'type'}) by keystroke, with a space or a line break in the text, found
  // the keyboard focus on a control that takes no text (context.focusedType). Pre-injection refusal —
  // nothing was sent, not even Ctrl+A.
  FocusedControlTakesNoText: [
    "Nothing was typed: the keyboard focus is on a control that takes no text (context.focusedType, e.g. a Button), and the text has a space or a line break, which would press it.",
    "Put the focus on the text field first — click it (click_element / desktop_act click, or browser_click on a web page) — then type again.",
    "To press the focused control or send its access key on purpose, use keyboard(action='press') instead.",
  ],
  // Issue #180 (matrix doc §3.1 / §5.2): clipboard(action:'write') post-write
  // read-back returned bytes that disagree with the requested UTF-16LE payload.
  ClipboardWriteNotDelivered: [
    "Another application replaced the clipboard contents between Set-Clipboard and the verification read — retry, ideally without a clipboard manager intercepting writes.",
    "DLP / endpoint security may sanitize or block clipboard writes; check organisation policy or test on an unmanaged session.",
    "RDP / Citrix / ChromeBook clipboard sharing can drop or transcode UTF-16 payloads — verify on the local console session.",
    "Clipboard format conversion (CF_UNICODETEXT vs CF_TEXT) lost characters; try shorter ASCII text to isolate, then file an issue with the original payload's hex dump.",
    "Treat the clipboard as un-written on this failure: do not assume a paste downstream will see the requested value.",
  ],
  // ADR-033: this build has no compiled native addon, so clipboard writes go
  // through PowerShell, which carries the payload as base64 on a command line
  // and therefore cannot exceed ~12000 characters (measured boundary: 12117 ok
  // / 12214 ENAMETOOLONG). The native path handles the full documented 100000.
  ClipboardWriteTooLargeForFallback: [
    "Reinstall or rebuild the server so the compiled native addon is present — the native clipboard path accepts the full 100000 characters the schema allows.",
    "Split the text into chunks below the limit and paste each one into the target application before writing the next — each write replaces the clipboard, so writing them back to back leaves only the last chunk.",
    "For short text, keyboard(action='type', use_clipboard=false) types directly and does not touch the clipboard at all.",
    "Write the text to a file and have the target application open it, if the goal was to move a large payload rather than to populate the clipboard.",
  ],
  // Issue #178: SendInput-based mouse_click delivered nothing observable.
  // Pre/post ElementFromPoint + foregroundWindow + focusedElement diff was empty.
  // matrix doc §3.1 row mouse_click; suggest[] follows §5.2 click-specific advice.
  MouseClickNotDelivered: [
    "Retry with elementName + windowTitle to use UIA InvokePattern via click_element (more reliable than pixel click)",
    "Use desktop_act(lease, action='click') with a freshly-discovered lease — entity-based click survives layout shifts",
    "Verify the click coordinate is inside the target window rect — homing may have stale window bounds; refresh via screenshot or desktop_state first",
    "If the target runs elevated (admin) and the MCP server does not, UIPI silently blocks SendInput at the cursor — relaunch the server elevated or use a non-elevated target",
    "For Chrome/Edge: prefer browser_click (CDP) over pixel mouse_click — CDP click survives repaints and reports DOM ack",
  ],
  // Issue #178: SendInput drag sequence delivered nothing observable.
  // mouse_drag failure modes are qualitatively different from mouse_click: the
  // sequence (down → moves → up) can break partway, modifier-key state can drop
  // mid-drag, and dragdrop API targets need DROPEFFECT inspection. Keep suggest[]
  // separate from MouseClickNotDelivered (matrix doc §5.2 justify).
  MouseDragNotDelivered: [
    "Retry the drag at a slower speed — fast drags can outpace the target's drop-target hit testing",
    "If the drag is meant to scroll, use scroll(action='raw' or 'smart') instead — scroll has a dedicated delivery contract",
    "For tab rearrangement: pass allowTabDrag:true if the drag intentionally starts in a tab strip",
    "For cross-window drops: pass allowCrossWindowDrag:true — endpoint-window mismatch is blocked by default",
    "If a modifier key (Shift / Ctrl) must be held during the drag, send it via keyboard({action:'press'}) before the drag and release after — modifier state is not preserved across the SendInput sequence",
    "If the drop target is a dragdrop API consumer (Explorer, IDE file tabs), pixel SendInput cannot signal DROPEFFECT — use desktop_act(lease, action='drag') if the target is UIA-discoverable",
  ],
  // Issue #177: keyboard({action:'press', method:'background'}) WM_KEYDOWN/UP
  // delivery verification (terminal-class targets only). Distinct from
  // BackgroundInputNotDelivered because the channel is WM_KEYDOWN/UP (key combo)
  // not WM_CHAR (text), and the verification scope is narrower (only enter /
  // tab / arrow keys produce a buffer mutation that UIA TextPattern read-back
  // can detect — other combos return hints.verifyDelivery: 'unverifiable'
  // instead of failing). Suggest copy is keyboard-press specific so classify()
  // is 1:1 with SUGGESTS dictionary (PR #174 Codex round 2 P1-1 SSOT pattern).
  BackgroundKeyNotDelivered: [
    "Retry with method:'foreground' — post-send UIA read-back did not observe the expected buffer mutation (cursor advance / new line / tab insertion).",
    "Common cause: Windows Terminal (WinUI/XAML host) silently drops WM_KEYDOWN; use foreground SendInput which dispatches via the system input queue.",
    "Common cause: terminal runs elevated (admin) while caller does not — UIPI blocks PostMessage.",
    "Verification scope: only enter / tab / arrow keys are read-back-verified on terminal-class targets. Other combos return hints.verifyDelivery:'unverifiable' rather than this error — caller should observe the semantic effect (e.g. menu open, selection change) directly.",
  ],
  // Issue #181 / matrix doc §3.1 §5.2: post-click DOM mutation verification
  // failed to observe ANY signal (MutationObserver event, URL change, or
  // document.activeElement change) within the verification window. The click
  // dispatch itself succeeded at the OS level — the page simply did not respond.
  // Most common cause: SPA button rendered without an event listener attached
  // (silent-fail signature isolated by issue #181).
  BrowserClickNotDelivered: [
    "The element rendered, but no DOM mutation, URL change, or focus change followed the click — the page may have no handler attached.",
    "Verify the selector targets the actual interactive element (a button label / icon span often forwards clicks to a parent button)",
    "If the page uses delayed handlers (>500ms), retry then immediately read state with browser_eval to confirm the action took effect",
    "For canvas / WebGL apps, DOM mutations are not produced — switch to browser_eval to assert against the app's own state, or use mouse_click against the same coords",
    "If the target is inside a cross-origin iframe, the verification scope is the top frame only — pin the iframe with a frame selector before clicking",
  ],
  // Issue #181 / matrix doc §3.1 §5.2: post-fill element.value read-back did
  // not match the requested value. False-positive watch (matrix doc §5.2):
  // React/Vue controlled inputs may transform the value in onChange (e.g.
  // numbers-only filter strips letters, max-length truncates), in which case
  // the value was delivered but stored as transformed. The hint surfaces a
  // sub-reason `controlled_input_transform` so the caller can disambiguate
  // without resorting to a generic retry.
  BrowserFillNotDelivered: [
    "The input rejected or transformed the value — element.value after fill did not match the requested string.",
    "If hints.verifyDelivery.subReason is 'controlled_input_transform', the value reached the page but the framework rewrote it (e.g. numbers-only filter, max-length truncation, format mask). Treat the actual value (echoed in context) as authoritative.",
    "If the input has a pattern / inputmode / type=number constraint, try sending an already-canonical value (digits only, lowercased, etc.)",
    "For inputs guarded by React's synthetic-event proxy, try keyboard(action='type') against the focused element as a fallback (slower but framework-agnostic)",
    "Verify the selector targets an <input> / <textarea> — contenteditable div uses different setters (use browser_eval instead)",
  ],
  // Issue #179 / matrix doc §3.1+§5.2: scroll(action:'raw') wheel SendInput was
  // ack'd by the OS but post-state Win32 GetScrollInfo (or UIA ScrollPattern, or
  // image-hash diff) observed no movement on the requested axis with pre off-
  // boundary, so the wheel was silently swallowed (overlay window above target,
  // non-scrollable container, UIPI from low-IL into elevated app, etc).
  // Distinct from `ScrollbarUnavailable` (no scrollbar at all — caller redirected
  // to image strategy) and `OverflowHiddenAncestor` (CSS overflow:hidden detected
  // up-front in scroll(action:'smart')); ScrollNotDelivered is reserved for the
  // post-ack silent-drop case the other two cannot catch.
  //
  // ADR-018 Phase 1b will replace the 4-value `hints.verifyDelivery.reason` enum
  // with a tier-based enum, six values since Phase 6 (delivered_via_uia /
  // delivered_via_cdp / delivered_via_postmessage / pixel_delta_observed /
  // wheel_overlay_intercepted / target_unreachable). The SSOT for the list is
  // ADR-018 §2.6.2 and the `ScrollVerifyOutcome.reason` union in `mouse.ts`.
  // This list is the FAILURE path, so only `not_delivered` reasons belong in
  // the copy below: `pixel_delta_observed` is counted above and absent here
  // because it is never a failure — `delivered` from the scrollHandler emitter,
  // `unverifiable` from the dispatcher one.
  // The suggest copy below references the new names where appropriate so callers
  // reading suggestions today are already pointed at the destination-explicit
  // recovery strategies (UIA ScrollPattern / CDP / PostMessage) that ADR-018
  // landings will make first-class.
  ScrollNotDelivered: [
    "Retry with scroll({action:'smart', target:'<selector>'}) — multi-strategy fallback (CDP / UIA ScrollPattern / image binary-search) often delivers where wheel SendInput is swallowed",
    "Use scroll({action:'to_element', name|selector}) when you know the target — bypasses the wheel channel entirely via UIA ScrollItemPattern or CDP scrollIntoView (the same Tier 1 / Tier 2 destination-explicit channels ADR-018 Phase 1b/3 wire into action='raw')",
    "Verify the target is actually scrollable: run desktop_state or screenshot(detail='text') first to confirm the focused element under the cursor accepts wheel input — transparent layered overlays (Dell DDPM, Logitech Options+, etc.) intercept wheel events and produce reason='wheel_overlay_intercepted' once ADR-018 Phase 4 detection ships",
    "If the target runs elevated (admin) and the caller does not, wheel events are blocked by UIPI — re-run the caller with matching integrity level",
    "If the target uses overlay/Chromium scrollbars (no Win32 scrollbar), pass coords inside the actual scrollable region — the wheel goes to the element under (x,y), on the CDP road for Chrome/Edge tabs too. If that part cannot scroll further, scroll(action:'smart') or scroll(action:'to_element') reach an element without the wheel",
  ],
  SetValueAllChannelsFailed: [
    "Verify the element supports text input",
    "Try click_element + keyboard({action:'type'}) manually",
    "Check context.attempts for per-channel error codes",
  ],
  // Issue #327 item G: `desktop_act` returned `reason: "executor_failed"` —
  // the GuardedTouchLoop selected an executor and the executor threw
  // (`guarded-touch.ts:315-319`). Most common dogfood causes (issue #327):
  // (C) UIA Edit/Document control without InvokePattern, so click fell
  // through then mouse-fallback was also skipped, and (E) UIA Edit without
  // a usable name/automationId for the `setValue` PowerShell locator filter.
  // The hints below point to the alternate channels for each action,
  // matching the wiring the dogfood confirmed actually works.
  // `executorFailedAdviceFor` (below) hands desktop_act only the lines that fit the act. This
  // list, every line in order, is what an act whose action does not name its road gets (auto,
  // select, absent), and what `getSuggestsForCode("ExecutorFailed")` answers.
  ExecutorFailed: [
    "For action='click', fall back to mouse_click({clickAt}) using the entity rect center from {tool:reidentify_element} — common when UIA InvokePattern is missing on the control",
    "For action='type' or action='setValue': when detail says no route was tried, follow it. Otherwise, on a UI Automation element desktop_act has already tried UIA setValue and background WM_CHAR (post-#327 E ladder) before reporting executor_failed. The remaining rung is keyboard({action:'type', text, method:'foreground'}) — foreground SendInput uses the OS input queue and bypasses BG injection blocks that stopped the internal ladder (Chromium hosts, WT-XAML, etc.). Focus the target window first with focus_window or mouse_click",
    "If the entity has a stable name or automationId, try click_element({name|automationId}) — uses a different UIA path than desktop_act and may succeed where this executor threw",
    "Re-run {tool:reidentify_element} — the entity may have moved or been re-keyed between discover and act, in which case the executor saw a stale locator",
  ],
  // Phase 2a F4 / Phase 5 I1: keyboard({action:'type'}) Focus Leash Phase B
  // mid-stream focus theft. matrix §3.1 line 141 規範:
  // foreground-stealing protection が caller の send 中に他 window へ focus
  // を奪った場合、SendInput が誤窓に landing するのを防ぐため send を中断し
  // typed/remaining を返す。caller は context.remaining を text として
  // re-focus + retry することで full delivery を完了できる。
  FocusLostDuringType: [
    "User stole foreground mid-type — re-focus the target window then call keyboard(action:'type') again with context.remaining as text",
    "For terminals, prefer method:'auto' so input routes through HWND-targeted WM_CHAR (Phase A — foreground-independent)",
    "Pass abortOnFocusLoss:false to disable the leash and fall back to single-shot send (post-action focusLost detection still runs)",
  ],
  // Issue #257: keyboard(action:'sequence') mid-loop focus loss.
  // The first step opened a menu (or asserted FG); a later step's pre-check
  // saw foreground change to a different hwnd, so the remaining keystrokes
  // would land on the wrong target. context.remaining echoes the un-issued
  // Step[] so the caller can re-focus and re-invoke without re-deriving the
  // suffix.
  MenuFocusLostMidSequence: [
    "Focus left the target between steps — re-focus the window then call keyboard({action:'sequence', steps: context.remaining, windowTitle, ...}) to continue.",
    "If the menu state is unrecoverable (auto-closed by the OS), pivot to desktop_act / click_element for the remaining action.",
    "For long sequences, reduce step count or rely on UIA targeting instead of Alt-mnemonic chord navigation.",
  ],
  // Issue #257: keyboard(action:'sequence') is FG-only by construction
  // (Alt-menu mnemonic activation requires real SendInput; WM_KEYDOWN does
  // not open menus on non-terminal windows). The Zod schema only accepts
  // method:'foreground'|undefined, so this typed code surfaces when the
  // schema-level check is somehow bypassed (defensive only).
  ForegroundFlashNotApplicableToSequence: [
    "Sequence is foreground-only. Use keyboard(action:'press') with method:'foreground_flash' for individual key combos that need the ADR-013 妥協 path.",
    "If you need to chord Alt-mnemonics in a terminal, split the sequence into per-step keyboard(action:'press') calls.",
  ],
  // Issue #279: keyboard(action:'press') rejects method:'foreground_flash'
  // because clipboard-paste cannot deliver a key combo (would require Ctrl+V
  // to inject Ctrl+V — circular). ADR-013 Option E targets text injection
  // (keyboard:type / terminal:send) only. Producer: keyboard.ts:1490.
  ForegroundFlashNotApplicableToKeyPress: [
    "method:'foreground_flash' is for text injection (keyboard:type / terminal:send) only — clipboard paste cannot carry a key combo.",
    "For the key combo, call keyboard({action:'press', keys, method:'foreground', windowTitle}) instead (default FG SendInput).",
    "If the target supports background injection (WM_KEYDOWN-class hosts) and the combo has no Ctrl, Shift or Alt, keyboard({action:'press', keys, method:'background', windowTitle}) also works — a combo with a modifier cannot be sent in the background.",
    "If you actually wanted to paste text (not chord keys), switch to keyboard({action:'type', text, method:'foreground_flash', windowTitle}) or terminal({action:'send', input, method:'foreground_flash'}).",
  ],
  // A posted WM_KEYDOWN for Ctrl/Shift/Alt does not press the modifier: the receiver's key state
  // stays up, so it types the main key. Measured on the v2.0.0 release build: `ctrl+a` in the
  // background put an "a" into Notepad under ok:true. Nothing is sent on this refusal.
  // The window's thread has no focused window, so a posted keystroke has no receiver and is dropped.
  // The server's own forced focus leaves the window it moves away from in this state (measured
  // 2026-09-24). Nothing is sent on this refusal.
  BackgroundTargetHasNoFocus: [
    "The target window's thread has no focused control right now, so a background keystroke would have nowhere to go and would be dropped. Nothing was sent.",
    "Bring the window forward (focus_window) or click the field you want, then retry — or use method:'foreground' (or omit method), which focuses the window first.",
  ],
  BackgroundModifierComboUnsupported: [
    "A key combination with Ctrl, Shift or Alt cannot be sent in the background: the app does not see the modifier held and would type the plain key instead. Nothing was sent.",
    "Use method:'foreground' (or omit method) for this combination, and for type with replaceAll:true, which selects with Ctrl+A first.",
    "Keys without a modifier (enter, tab, escape, arrows, page keys) still work in the background.",
  ],
  BackgroundNotApplicableToSequence: [
    "Sequence does not support the background path — Alt-menu mnemonics require real SendInput which only the foreground path provides.",
    "Use foreground (default) and target via windowTitle/hwnd, or split into separate keyboard(action:'press') calls if BG delivery is essential — only keys without Ctrl, Shift or Alt can be pressed in the background.",
  ],
  // Phase 7 F3: workspace_launch spawnDetached rejection (ENOENT / EACCES /
  // EPERM 等) の typed reason。production handler は `failWith(err)` 経由で
  // generic `ToolError` に流れていた (Phase 6 dogfood で発見)、agent が typed
  // code 経由 retry pattern を組めない silent fall-through だった。
  // launch.ts:148-152 の hint message を `SpawnFailed:` prefix 化して
  // classify() で typed enum に昇格、SUGGESTS で recovery hint を提示する。
  // matrix doc §3.1 line 156 の workspace_launch error path 規範整合
  // (`docs/llm-audit/dogfood-scenarios/launcher-macro.md` §1.2 expectation)。
  SpawnFailed: [
    "The OS rejected the process spawn — verify the executable exists and is accessible from the MCP server's working directory.",
    "If the command is not in PATH, provide the full path (e.g. \"C:\\\\Program Files\\\\App\\\\app.exe\"). Common ENOENT cause is unqualified executable name.",
    "EACCES / EPERM (permission denied): verify the file is executable and not blocked by Windows policy / AV / `Unblock-File` (right-click → properties → Unblock).",
    "If the target requires admin elevation, the MCP server must run elevated to spawn it (UAC blocks cross-elevation spawn from non-admin parents).",
    "For built-in commands (cmd.exe / powershell.exe / etc.), the executable lives under %SystemRoot%\\\\System32 — pass the full path or rely on PATH env var.",
  ],
  // ADR-011 Phase B B-1: Working memory N upper bound (WORKING_MEMORY_N_MAX
  // = 50, layer-constraints §5 SSOT 整合) を超える要求が来た場合の typed
  // reason。silently truncate せず error を返す設計 (Phase B plan §4.3
  // acceptance、ADR-010 §5.6.1 truncation 規約と整合 — capacity 内 truncate
  // は `_truncation` notation で expose、上限超えは error)。
  WorkingMemoryNUpperBoundExceeded: [
    "Reduce working:N — upper bound is WORKING_MEMORY_N_MAX (= 50, layer-constraints §5)",
    "If you need more recent events, use include=[\"episodic:N\"] for richer rich-shape projection (B-2 land 後に有効)",
    "Working memory is a compact summary of recent commits — N typically ≤ 10 is sufficient for context",
  ],
  // ADR-011 Phase B B-2: Episodic memory N upper bound
  // (EPISODIC_MEMORY_N_MAX = 100, layer-constraints §5 SSOT 整合) を超える要求の typed reason。
  // Working との使い分けを suggest で誘導 (compact = working、rich = episodic)。
  EpisodicMemoryNUpperBoundExceeded: [
    "Reduce episodic:N — upper bound is EPISODIC_MEMORY_N_MAX (= 100, layer-constraints §5)",
    "Use include=[\"working:N\"] (compact summary) when the rich shape (lease_token / event_id / elapsed_ms) is unnecessary",
    "Episodic memory exposes the full ToolCallEvent shape — N typically ≤ 5 is sufficient for causal context recovery",
  ],
  // ADR-011 Phase B B-3: Semantic memory K upper bound
  // (SEMANTIC_MEMORY_K_MAX = 10) を超える要求の typed reason。
  // Working/Episodic との使い分けを suggest で誘導 (compact = working、
  // rich = episodic、pattern reuse = semantic)。
  SemanticMemoryKUpperBoundExceeded: [
    "Reduce semantic:K — upper bound is SEMANTIC_MEMORY_K_MAX (= 10)",
    "Semantic memory surfaces top-K learned UI patterns (rule-based: same windowTitle + 3+ successful commits)",
    "If you want recent commits instead of patterns, use include=[\"episodic:N\"] (rich shape) or [\"working:N\"] (compact)",
  ],
  // ADR-011 Phase B B-4: Procedural memory K upper bound
  // (PROCEDURAL_MEMORY_K_MAX = 10) を超える要求の typed reason。
  // suggest filter (success>=3 + failure==0 + no destructive) で expose
  // 候補は構造的に少なく、K 大幅増加に意味は薄い。
  ProceduralMemoryKUpperBoundExceeded: [
    "Reduce procedural:K — upper bound is PROCEDURAL_MEMORY_K_MAX (= 10)",
    "Procedural memory surfaces top-K successful repeated workflows (success>=3 + 0 failures + no destructive tools)",
    "Suggest candidates are limited by design — destructive macro suggest is non-goal in Phase B (consider Phase B follow-up for explicit consent UX)",
  ],
  // ─── ADR-015 Phase 4: VBA Extensibility bridge typed errors (12 codes) ─────
  // Crate-level (8): emitted by engine_vba_bridge::errors::VbaBridgeError via
  // `Display` impl with bare PascalCase prefix; surfaced through the napi
  // shim's `Error::from_reason`. napi-binding-level (3): emitted directly by
  // `src/vba_bridge.rs` for session-handle and napi-shim concerns the crate
  // is intentionally agnostic about (SessionNotFound / SessionIdExhausted /
  // VbaUnsupportedFileFormat). TS-binding-only (1): emitted by
  // `src/tools/excel.ts` BEFORE the napi boundary is crossed (non-Windows
  // or pre-v1.5.0 build, no Rust Producer; VbaBridgeUnavailable).
  //
  // ADR-015 §4.4 typed errors table is the SSOT for the catalog; this dict
  // is the runtime SUGGESTS surface that `failWith` populates into envelopes.
  VbaAccessNotTrusted: [
    "HKCU AccessVBOM is 0 (or never set). Run `node scripts/enable-access-vbom.mjs` to set it to 1.",
    "Close any running Excel.exe BEFORE retrying — Excel caches the AccessVBOM value at process start.",
    "If a fresh terminal is fine, run the CLI with --check-only first to see the current trust state.",
  ],
  VbaAccessLockedByPolicy: [
    "HKLM group policy forces AccessVBOM=0. No MCP-side workaround exists; contact your IT department.",
    "The setting `Software\\Microsoft\\Office\\16.0\\Excel\\Security\\AccessVBOM` under HKLM cannot be overridden by HKCU.",
  ],
  ExcelNotInstalled: [
    "Excel.Application COM class is not registered. Install Microsoft Excel 365 / 2019 / 2021 / 2024.",
    "If Excel IS installed but unregistered, repair the install via Control Panel → Programs → Office → Change → Quick Repair.",
  ],
  VbaModuleAuthoringFailed: [
    "VBA AddFromString rejected the source. Common cause: syntax error in the `code` argument.",
    "ALTERNATIVELY: SaveAs to the Trusted Location failed. Verify the directory exists and is writable, and that AV is not blocking the file.",
    "ALTERNATIVELY: the DisplayAlerts save-restore guard failed during SaveAs — typically means the COM apartment is being torn down concurrently. Retry with a fresh excel() call.",
  ],
  VbaMacroExecutionFailed: [
    "\"the macro raised runtime error <n>: <text>\": the macro ran and VBA stopped it with that error (context.vbaErrorNumber / vbaErrorDescription). Fix the code; nothing else is wrong with the setup.",
    "\"did not return within <n> s\": the run's Excel was ended. A compile error, a MsgBox / InputBox, `End`, or an endless loop keeps Application.Run from returning. Fix the code, or raise timeoutSeconds for a macro that is just long.",
    "Application.Run rejected the macro. Most common cause is HRESULT 0x800a03ec: macros disabled by Trust Center.",
    "Ensure the workbook is in a registered Trusted Location (the bridge does this automatically via SaveAs to %LOCALAPPDATA%\\desktop-touch-mcp\\trusted-vba).",
    "Verify HKCU VBAWarnings=1 — otherwise dynamically-authored macros are blocked even from Trusted Locations.",
    "Close all running Excel.exe BEFORE retrying — Excel caches Trusted Locations at process start.",
  ],
  VbaMacroNotFound: [
    "Your `code` argument does not declare a Sub matching `macroName`. Add `Sub <macroName>()` at the start of `code`.",
    "Default macroName is `DesktopTouchAdHoc`; rename to that OR pass an explicit `macroName` parameter that matches your Sub.",
    "The check is a regex scan for `Sub <name>(...)` with optional Public/Private modifier — no Function support in v1.",
  ],
  VbaUnsupportedArgumentType: [
    "VBA macro args support null / boolean / number / string only in v1. For complex types, serialise into a worksheet cell from the macro side.",
    "Date arguments need an explicit `{__type: 'date', value: '<ISO>'}` wrapper because MCP/JSON transport does not preserve native Date objects.",
  ],
  VbaWorkbookProtected: [
    "The workbook has a VBA project password set. Manually unlock the workbook before authoring (Tools → VBAProject Properties → Protection in the VBA Editor).",
    "Alternative: author the macro into a fresh unprotected workbook instead.",
  ],
  SessionNotFound: [
    "The Excel session ID is no longer valid (already closed or never opened). Retry the operation — the run_vba tool spawns a fresh session per call.",
    "If this fires during a single run_vba invocation, the addon's session registry was reset (e.g. MCP server restart). Re-run the tool.",
  ],
  SessionIdExhausted: [
    "The u32 monotonic session counter has saturated at 2^32 spawns. Practically only reachable after ~136 years of continuous 1-spawn-per-second use.",
    "Restart the MCP server to reset the counter.",
  ],
  VbaUnsupportedFileFormat: [
    "The Phase 4 v1 bridge only supports `.xlsm` (xlOpenXMLWorkbookMacroEnabled = 52). Saving as `.xlsx` would silently drop the VBA module, so it is rejected up front.",
    "If you need a different format, the future ADR-015 expansion (`eval_cell` / `refresh_query` phase) will surface additional XlFileFormat variants.",
  ],
  VbaBridgeUnavailable: [
    "The native VBA bridge (`vba_bridge.rs`) is not loaded — likely a pre-v1.5.0 addon build or non-Windows host.",
    "Upgrade to a v1.5.0+ desktop-touch-mcp build (or run on Windows where the addon is included).",
    "If the addon IS present, verify it loaded successfully: check the stderr for `[native-engine] Rust VBA bridge loaded`.",
  ],

  // ── Key locker (ADR-014 R3) — the credential store + terminal autofill surface. ────────────
  // Only the two manager-produced codes are wired here (their producers are the KeyLocker*Error
  // constructors in key-locker-manager.ts). The host/inject codes (KeyLockerSpawnFailed / …Rejected /
  // …PipeUnavailable / the inject-abort family / RequiresRedaction / NoInjectorForBinding) are wired
  // WHEN their producers land (the tool + the L3 inject loop) — the classify producer-pin invariant
  // (issue-211) forbids a branch without a producer.
  KeyLockerConsentRequired: [
    // MERGED, not split (win2, 2026-09-13, measuring the ORDER after a drop). The
    // second line was a rider on the first: it describes what enabling is like, and
    // when the first line drops it is left explaining a thing the caller cannot do —
    // one surviving line, no recovery in it. The capability audit asked "does this
    // code go empty?" and answered `2 → 1 ok`; the number was right and the `ok` was
    // wrong, because the test decision (2) actually implies is "is what SURVIVES a
    // recovery?". A rider belongs to the sentence it rides on, so it is one line now
    // and the pair stands or falls together.
    "The key locker is off until you enable it once. Run {tool:credential_store} with action='save' to open the enable dialog, or click Enable when it appears — enabling is a one-time confirmation shown by the locker itself, and the assistant never sees your secret.",
    // NO SECOND LINE, and the one that was here is why this comment is long.
    //
    // It said "if this server was started with DESKTOP_TOUCH_DISABLE_KEY_LOCKER=1,
    // unset it and restart", added so the code would keep a recovery at the two
    // locker-off corners. **That code cannot be produced at those corners.**
    // `KeyLockerManager.withHost` checks `isDisabled()` FIRST and throws
    // `KeyLockerDisabledError`, and `registerKeyLockerTools` returns before
    // registering anything when the switch is on, so every producer of
    // `KeyLockerConsentRequired` requires the locker enabled. The classifier arm in
    // this file only re-derives the code from a message one of those producers wrote.
    //
    // So the line shipped ONLY where the flag is not set — to real callers, at the
    // corners where the locker works, telling them to check a variable that is
    // provably not the cause. **A line added to make a gate green at a corner no
    // caller can reach, and noise at every corner they can.** Gate 2 found it twice
    // and I answered the first one with a reachability claim that was wrong.
    //
    // The floor therefore fires for this code at the two locker-off corners, and that
    // is registered as the one place it may (see the acceptance cell): a floor at a
    // corner where the code cannot be produced is not a gap in the advice.
  ],
  KeyLockerDisabled: [
    "The key locker is turned off by DESKTOP_TOUCH_DISABLE_KEY_LOCKER=1. Remove that environment variable (and restart the MCP server) to use it.",
  ],
  // Emitted EXPLICITLY by the key_locker tool via `failCode` (not classify): the host-lifecycle codes
  // are surfaced dynamically from a caught `KeyLockerError.code`, and the two tool-specific codes below
  // have no classify branch on purpose (SUGGESTS-only — the tool sets the code directly).
  // Exception: `KeyLockerSpawnFailed` carries a defensive classify arm (first block) because its name
  // contains "spawnfailed" and a code-shaped message in the cascade-reaching shapes (bare /
  // wrapper-prefixed; the leading colon form resolves at the declared-code arm) would otherwise be
  // poached by the generic SpawnFailed arm (Round 7 P2-2) — emission is still failCode; the arm only
  // pins routing.
  KeyLockerSpawnFailed: [
    "The locker helper could not start. Ensure key-locker.exe is present (build it: cd tools/key-locker && dotnet publish -c Release -o ../../bin/).",
    "This tool is Windows-only.",
  ],
  KeyLockerHandshakeRejected: [
    "The locker helper started but its secure handshake was rejected. If the message names a protocol mismatch, the installed bin/key-locker.exe does not match this server: reinstall the same version (a restart does not fix it). Otherwise restart the MCP server so a fresh locker session is created.",
  ],
  KeyLockerPipeUnavailable: [
    "The connection to the locker helper was lost. Retry; if it persists, restart the MCP server.",
  ],
  KeyLockerConsoleLimit: [
    "Too many anchored consoles are already open. Close a console window before opening another.",
    "Or reuse an existing one — {tool:credential_store} action='launch_console' without fresh:true returns the most recent.",
  ],
  KeyLockerWtUnavailable: [
    "The Windows Terminal pane could not be opened — wt.exe may not be installed, or the new tab could not be identified. A dedicated classic console window is the fallback.",
    "Retry with {tool:credential_store} action='launch_console', host:'classic' to open one.",
  ],
  KeyLockerSshUnresolved: [
    "The ssh host key is not in known_hosts yet. Connect to the host once (ssh user@host) so its key is recorded, then save.",
    "ProxyJump / ProxyCommand bindings are not supported — the first prompt may belong to the jump host.",
  ],
  KeyLockerNoSuchBinding: [
    "No saved binding matches that URI — the display URI must match exactly, including scheme, user, host and port.",
    "Run {tool:credential_store} action='list' to see the exact display URIs, then retry with one of them.",
  ],
  // Binding-URI parse failures reachable via key_locker `save`/`forget`/`set_policy` (L1 grammar).
  // Shared grammar hint — the typed message already names the offending character/component.
  UnknownScheme: [
    "The URI scheme is not one of: ssh:// (user@host:port), sudo:// (host/targetUser), https-cred:// (host:port), sshkey: (SHA256:…, opaque form — no //).",
  ],
  MissingComponent: [
    "The binding URI is missing a required part. Examples: ssh://user@host:22, sudo://host/root, https-cred://github.com:443, sshkey:SHA256:abc…",
  ],
  MalformedUri: [
    "The binding URI is malformed. Percent-encode any character outside the grammar and follow the scheme's shape (e.g. ssh://user@host:22).",
    "For an SSH key passphrase use the opaque form sshkey:SHA256:<fingerprint> — no // after the scheme.",
  ],
  BadPercentEscape: [
    "A percent-escape in the URI is invalid — use %XX with two hex digits.",
  ],
  BadPort: [
    "The port must be an integer between 1 and 65535.",
  ],

  // ── The catch-all, and the only code here that does not name a cause ────────
  //
  // internal #121. `Unknown` is what the commit wrapper answers when a HANDLER THREW —
  // `_envelope.ts`'s `makeCommitWrapper`, the `handlerThrew` branch (site 6). It reached callers
  // as `{"ok":false,"reason":"unknown","if_unexpected":{"most_likely_cause":"Unknown",
  // "try_next":[]}}`: the one response a caller cannot interpret was also the one offering no next
  // step.
  //
  // THE EMPTY LIST WAS DELIBERATE AND TEMPORARY, and this entry is the follow-up it named.
  // ADR-021's migration plan (internal `adr-021-result-migration-drift-prevention-plan.md:147`,
  // hazard B) kept site 6 bit-equal through the converter migration on purpose — "handler crash に
  // generic hint を付ける改善は deliberate な follow-up に分離 (本 Phase では non-goal)". The
  // suppression was an explicit `tryNext: []` override; removing it makes that site read this table
  // instead, which is the same "the table is READ, not described" move
  // `LEASE_REASON_TO_TYPED_CODE` got in internal #125.
  //
  // WHY NOT THE CONVERTER'S OWN GENERIC LINE. Dropping the override alone would have shipped
  // `toFailureEnvelope`'s fallback, "Inspect the underlying error and retry with adjusted args".
  // Both halves are wrong HERE: the caller cannot inspect an error this road deliberately does not
  // publish (#121 §3 is about what those messages carry), and "retry" is the forbidden road — a
  // throw can land AFTER the side effect, so a blind repeat can apply the act twice. A vague
  // permission reads as permission.
  //
  // **IT ALSO WIDENS `classify`'s REGISTRY, which is a second road this entry now speaks on**
  // (gate 2, F2). The declared-code arm below matches a PascalCase token followed by a colon
  // against `Object.hasOwn(SUGGESTS, …)`, so making this a key means a message whose first token is
  // this code, followed by a colon, is now classified as it on the FLAT road (`failWith`) and ships
  // these lines. Measured: on this branch such a message answers with this code and seven
  // suggestions, where before it answered `code:"ToolError"` with none.
  //
  // **No producer in `src` writes that prefix today** — swept, zero — and a cell in
  // `adr-036-a-thrown-handler-says-what-to-do-next.test.ts` is the tripwire for the day one does,
  // because the first line here says the handler threw, which would be false about a refusal a
  // producer decided. The arm's own comment records the same accident from the other direction
  // (`WindowNotFound: hwnd "timeout"` poached by the UiaTimeout arm).
  //
  // **THE PREFIX IS DESCRIBED IN WORDS ABOVE, NOT QUOTED.** That cell sweeps `src`, and this file
  // is in `src` — the first run went red on this very comment. A needle written into its own
  // haystack is a cell that fails on its own documentation, and the tempting repair (teach the
  // sweep to skip comments) is a hand-written parser for a grammar it cannot parse.
  //
  // WHY THE LINES ARE SPLIT BY FAMILY. All 21 tools behind that wrapper are COMMIT tools, and they
  // span desktop, browser, terminal, clipboard and excel. No single instrument re-observes for all
  // of them, so sending every caller to a UIA tree would repeat the split `ElementNotFound` above
  // already had to be given — a true reason applied where it does not hold.
  //
  // ONE PLACEHOLDER PER LINE, AND NOTHING ELSE LOAD-BEARING ON IT. A line whose `{tool:…}` cannot
  // be provided by this configuration is dropped WHOLE, taking any configuration-independent half
  // with it (`_advice-capability.ts`, numbered hazard 2 — still live). So the two sentences that
  // are true in every configuration carry no placeholder at all.
  //
  // **AND THAT RULE IS NOT PROVEN BY THIS ENTRY SURVIVING EVERY CORNER, because nothing here can
  // drop** (gate 2, F1). The one capability used below, `reidentify_element`, has a provider at all
  // four corners (v2 → `desktop_discover`, kill switch → `get_ui_elements`); measured, 6 kept and 0
  // dropped everywhere. Only `disambiguate_window_by_handle` and `credential_store` ever resolve to
  // null, and neither appears here. So a corner sweep over THIS entry draws the same picture four
  // times — it is not evidence. The rule is enforced structurally instead, by a cell that reads
  // this table and fails if any `{tool:`-bearing line also carries one of the unconditional
  // claims. **mac's own mutation round missed this**: it merged the claim into a line carrying
  // `{tool:credential_store}`, which does drop — a mutation chosen to fit the cell rather than to
  // fit the edit a person would actually make.
  //
  // THREE FAMILIES GET AN INSTRUMENT AND TWO DO NOT, deliberately (gate 2, F4). The 21 tools behind
  // the wrapper are browser 6, terminal 1, clipboard 1, excel 1, desktop 12 — **and that sum is a
  // cell now, not a sentence** (gate 2 round 2, P3: the first version said 13 and added to 22,
  // which is the same defect F4 had just found one paragraph up — a number in prose that nothing
  // checks). `clipboard` has a read
  // action, so it is named. `excel` has none — its actions are `run_vba` and `check_access_vbom` —
  // so an excel caller is carried by the second line alone, and that is stated here rather than
  // covered by a line naming an instrument that does not exist.
  //
  // NO LINE POINTS AT ANOTHER LINE (gate 2, F5). An earlier draft said "the desktop instrument
  // above", which is a back-reference to the one line that can, in principle, be dropped whole —
  // the exact hazard this entry's layout exists to avoid, reintroduced as a dangling pronoun.
  Unknown: [
    "The tool's handler threw before any road could name a cause. This is not a refusal the tool decided, so it does NOT say the act was skipped — the act may have taken effect before the throw.",
    "Observe the target again before acting, and do not repeat this call as a retry until you have: a throw can land after the side effect, so a blind repeat can apply it twice.",
    "For a native desktop target, take the view again with {tool:reidentify_element} — the identifiers you were holding belong to the view that just failed.",
    "For a browser target, re-read the page with browser_overview or browser_search — a DOM node is not in the UIA tree, so a native UIA reader cannot see it.",
    "For a terminal target, read the pane back with terminal(action='read') before sending anything again.",
    "For a clipboard write, read it back with clipboard(action='read') — the write may have landed before the throw.",
    "If it repeats, report it rather than working around it: every road this product designed answers under its own name, so 'Unknown' means one was missed.",
  ],
};

/**
 * The claims in `SUGGESTS.Unknown` that must reach EVERY caller, quoted as substrings.
 *
 * Exported for the cells rather than duplicated into them: the property they check is "no line that
 * can be dropped carries one of these", and a private copy of the list in the test would go stale
 * against the table it is describing (gate 2, F1). Substrings, not whole lines, so rewording around
 * a claim does not turn into a red cell while the claim is still there.
 */
export const UNKNOWN_UNCONDITIONAL_CLAIMS = [
  "does NOT say the act was skipped",
  "do not repeat this call as a retry",
] as const;

/**
 * Codes a PRODUCER'S MESSAGE may not claim, however it spells them.
 *
 * `classify` has two arms that take a code out of a message — the declared arm (`<Code>:`) and the
 * leading arm at the end of the cascade (`<Code>` followed by whitespace or end). Both gate on
 * membership in `SUGGESTS`, so **adding a key is also granting producers a name**, and a key that is
 * an ordinary English word grants it to sentences nobody wrote on purpose.
 *
 * **MEASURED, and it was a regression this branch shipped** (gate 2 round 2, 2026-09-21). With
 * `Unknown` added as a key and no guard: `"Unknown error"` → `code:"Unknown"` with seven
 * suggestions, and `src/tools/ui-elements.ts` passes exactly that string at two `failWith` sites
 * (`?? "Unknown error"`, the click and set-value roads). Node's own errors reach it too —
 * `Buffer.from("x","not-an-encoding")` throws `"Unknown encoding: not-an-encoding"`, and `src` has
 * ~30 `failWith(err, …)` sites inside `catch` blocks. On `main` all of these answered `ToolError`
 * with no advice.
 *
 * What shipped in that window was not merely a different code: the advice's first line says the
 * handler threw and the act may have taken effect. **On a producer's own refusal that is false** —
 * a caught error, classified, with the road naming its cause. The fix for "advice must be true on
 * the road it rides" had begun shipping untrue advice one road over, which is the shape internal
 * #121 exists to remove.
 *
 * So the name is reserved rather than the sweep widened. A sweep is a list of spellings and the
 * list does not end; the property wanted is **this code is minted by the wrapper and by nothing
 * else**, and that is one condition in the two places a code can be minted from text.
 */
const RESERVED_CODES: ReadonlySet<string> = new Set(["Unknown"]);

/**
 * Every key of the advice dictionary, taken from the object itself.
 *
 * **Exported so that nothing has to parse this file for them** (gate 2 round 2, P2).
 * `oq8-failwith-suggest-routing` used to find them by walking this file and counting braces. A
 * comment with an unbalanced `{` ran that scan past the dictionary's end; a single extra `}` inside
 * an ADVICE STRING ends it early instead — measured, it dropped the last two keys (97 → 95,
 * `Unknown` among them) while the scan's depth still returned to zero, so neither the
 * end-of-object control nor the `>= 75` floor said anything. `stripComments` deliberately leaves
 * string literals alone, so that door cannot be shut from the comment side.
 *
 * A hand-written scanner cannot parse the grammar, and the object is right here, so it does not
 * have to try. Readers that must inspect the SOURCE keep their own extractor on purpose —
 * `check:result-vocabulary` counts what producers can emit, which is a different question from what
 * the dictionary holds at run time.
 */
export const SUGGESTS_CODES: readonly string[] = Object.freeze(Object.keys(SUGGESTS));

/**
 * The codes a producer's message may not claim, for the cells that pin that rule.
 * @see RESERVED_CODES
 */
export const RESERVED_CODE_NAMES: readonly string[] = Object.freeze([...RESERVED_CODES]);

/**
 * @internal Read-only access to the SUGGESTS dictionary for typed-error
 * envelope wiring (Round 1 Opus P1-3 反映). `makeQueryWrapper` uses this
 * to populate `if_unexpected.try_next` with `{action: string}` entries
 * derived from SUGGESTS string lines, ensuring runtime hint delivery
 * for Phase B B-1 `WorkingMemoryNUpperBoundExceeded` and any future
 * code that needs `buildFailureEnvelope` direct call (rather than
 * `failWith`-based path).
 */
export function getSuggestsForCode(code: string): string[] {
  return SUGGESTS[code] ?? [];
}

/**
 * internal #242 — `desktop_act`'s `executor_failed` advice, for the act it answers.
 *
 * `SUGGESTS.ExecutorFailed` is keyed by the reason alone, so a caller reading the list rather than
 * its conditionals was told routes were tried that never ran, and was offered click remedies for a
 * type. The act knows both things the list could not: which action it was, and whether a route ran.
 *
 * - `noRouteTried` — the executor refused before any route (`NoTextRouteError` and its two
 *   keyboard-road siblings in `desktop-executor.ts`). Every other line is about a route that ran
 *   and failed, so the one left says to follow `detail`, which says why and what to do instead.
 * - `click` / `invoke` — the click lines and the re-identify line; the type ladder is not this act.
 * - `type` / `setValue` — the type ladder and the re-identify line; the click remedies are not.
 * - anything else (`auto`, `select`, absent) — the whole list, as before: the act's road is not
 *   known from its name.
 *
 * `adviceClass` is chosen by the refusal's CLASS, and wins over both: an omitted or `auto` action is
 * the common case, and its whole list would offer the very presses the refusal declined (internal #233).
 */
export function executorFailedAdviceFor(
  action: string | undefined,
  noRouteTried: boolean,
  adviceClass?: ExecutorFailedAdviceClass,
): string[] {
  if (adviceClass === "collection_item_select") return [...COLLECTION_ITEM_SELECT_ADVICE];
  if (adviceClass === "collection_item_select_no_invoke") return COLLECTION_ITEM_SELECT_ADVICE.filter((l) => !l.includes("action:'invoke'"));
  if (noRouteTried) return [EXECUTOR_FAILED_NO_ROUTE_TRIED];
  const all = SUGGESTS.ExecutorFailed ?? [];
  // Picked from the list by what each line is about, so the list stays the one source of the
  // words. A line reworded past its test is a programming error, not a quieter answer: it throws.
  const pick = (about: string, test: (line: string) => boolean): string => {
    const hits = all.filter(test);
    if (hits.length !== 1) throw new Error(`executorFailedAdviceFor: ${hits.length} ExecutorFailed lines are about ${about}`);
    return hits[0]!;
  };
  const clickFallback = () => pick("the mouse_click fallback", (l) => l.startsWith("For action='click'"));
  const clickElement = () => pick("click_element", (l) => l.includes("try click_element("));
  const typeLadder = () => pick("the type ladder", (l) => l.startsWith("For action='type'"));
  const reidentify = () => pick("re-identifying", (l) => l.startsWith("Re-run {tool:reidentify_element}"));
  if (action === "click" || action === "invoke") return [clickFallback(), clickElement(), reidentify()];
  if (action === "type" || action === "setValue") return [typeLadder(), reidentify()];
  return [...all];
}

/** The refusal classes with advice of their own (`executorFailedAdviceFor`). */
export type ExecutorFailedAdviceClass = "collection_item_select" | "collection_item_select_no_invoke";

/**
 * internal #233 — `CollectionItemSelectRefusedError` (`desktop-executor.ts`): a click on a list, tree or
 * grid item that was not made. No click_element (its Invoke opens, runs or edits the item) and no
 * mouse_click. `_no_invoke` (discover read no InvokePattern on the item) drops the invoke line: it would
 * send the caller to an act that cannot run.
 */
const COLLECTION_ITEM_SELECT_ADVICE: readonly string[] = [
  "Follow detail: it says what was and was not done to this item, and what to do instead",
  "To open or run the item rather than select it, use desktop_act(action:'invoke')",
  "Re-run desktop_discover and act on a fresh lease — the item may have moved, changed or gone since it was read",
];

/**
 * internal #291 — the advice of a coordinate refusal (`AimOccluded`, `AimRouteFailed`,
 * `AimBlockedByExcludedWindow`, `CoordinateOutsideReachableBounds`, `CursorPlacementBlocked`) when
 * the click it stopped was on a list, tree or grid item. Their lines that send the caller to
 * click_element are left out: its Invoke is the press a click on these items avoids (Explorer opens
 * the file, a DataGridView cell starts editing, a .NET 10 parent node expands without selecting), and a
 * ReadOnly cell has no Invoke at all (win2 on PR #819). A line that forbids click_element stays.
 */
export function collectionItemRefusalAdviceFor(code: string, adviceClass: CollectionItemAdviceClass): string[] {
  return [
    ...getSuggestsForCode(code).filter((line) => !SENDS_TO_CLICK_ELEMENT.test(line)),
    COLLECTION_ITEM_NOT_CLICK_ELEMENT,
    ...(adviceClass === "collection_item_select" ? ["To open or run the item rather than select it, use desktop_act(action:'invoke')"] : []),
  ];
}

/** The advice lines that recommend click_element (as opposed to forbidding it). */
const SENDS_TO_CLICK_ELEMENT = /click_element\(name=…\) (invokes|is worth)/;

const COLLECTION_ITEM_NOT_CLICK_ELEMENT =
  "This is a list, tree or grid item: do NOT use click_element on it — on these items UI Automation's Invoke opens, runs or starts editing the item (Explorer opens the file, a grid cell starts editing). Once the cause above is cleared, click it with desktop_act again";

// The one line for an `executor_failed` refused before any route ran (internal #242).
const EXECUTOR_FAILED_NO_ROUTE_TRIED =
  "Nothing was typed and no route was tried: detail says why no route here could carry the text to this element, and what to do instead — follow it";

// ─────────────────────────────────────────────────────────────────────────────
// Error classification
// ─────────────────────────────────────────────────────────────────────────────

function classify(message: string): { code: string; suggest: string[] } {
  // Declared-code arm (Codex round 8) — checked before ANY detail scanning: a
  // producer that spells `<Code>: detail` has DECLARED its code, and that
  // declaration must beat every substring arm below. Without this, a detail
  // that interpolates caller-controlled text can smuggle a generic keyword
  // past the prefix — the production case: `_resolve-window.ts` emits
  // `WindowNotFound: hwnd "${params.hwnd}" is not a valid integer`, and
  // `hwnd: "timeout"` (an LLM-typed argument) made the UiaTimeout arm poach
  // it, shipping "the app may be unresponsive — wait and retry" advice for a
  // malformed argument. Same class as the BrowserSearchTimeout /
  // KeyLockerSpawnFailed arms below — this arm closes the whole class for
  // every explicit-prefix producer instead of adding one arm per collision.
  //
  // Deliberately STRICT — PascalCase token + immediate colon, exact-case match
  // against a registered SUGGESTS key — so it cannot poach prose ("Terminal
  // window not found…" has a space, not a colon, after the first token) and
  // cannot invent a code. Messages that merely CONTAIN a code mid-string
  // (wrapper prefixes, `AutoGuardBlocked[endpoint]:` bracket variants) fall
  // through to the substring cascade below. NOTE (Opus round 9): no src
  // producer emits a wrapper-prefixed SUGGESTS code today — the only
  // prefix-composing producers are `cdp-bridge.ts` (`CDP: ${inner}`; `CDP`
  // is not a SUGGESTS key, so it falls through here and the cascade is
  // genuinely load-bearing for that inner message) and
  // `launch.ts::spawnDetached` (`SpawnFailed: …`, a LEADING form this arm
  // resolves). The ordering-sensitive arms below are therefore
  // defense-in-depth for such compositions, not a live production path —
  // kept because a `CDP:`-style wrapper around an inner message that names
  // a code can appear at any time. The bare
  // `new Error("<Code>")` form (no colon) stays with the leading-code arm at
  // the END of the cascade — it carries no detail to poach, so it still lets
  // every specific arm decide first (round-6 rationale, unchanged).
  const declared = /^\s*([A-Z][A-Za-z0-9]*):/.exec(message)?.[1];
  if (declared && Object.hasOwn(SUGGESTS, declared) && !RESERVED_CODES.has(declared)) {
    return { code: declared, suggest: SUGGESTS[declared] ?? [] };
  }

  const m = message.toLowerCase();

  // Key locker (ADR-014 R3) — checked FIRST among the substring arms (only the
  // declared-code arm above precedes it; for the producers that DO prefix the
  // code — ConsentRequired / Disabled and the wt paths, per the shape note
  // below — the leading form resolves there to the same result, while the
  // spawn-path producers emit prose via failCode and never reach these arms):
  // both codes carry the unique `keylocker` prefix, so a
  // keylocker message only matches these branches, never an existing generic one (e.g. `KeyLockerDisabled`
  // must not be swallowed by a future generic branch; and when the host codes land, `KeyLockerSpawnFailed`
  // ⊃ `spawnfailed` / `KeyLockerTargetNotForeground` ⊃ `foreground` would be mis-routed if placed after the
  // generic branches — Opus L4-R1 P3-7 collision check). Producer message shapes are NOT uniform within
  // the family (Round 7 P2-2d): ConsentRequired / Disabled prefix the code into the message
  // (`super("<code>: …")`), and the wt producers do too, but the `KeyLockerError` throws in
  // key-locker-manager.ts (spawn paths) carry prose only — those reach the tool as a caught `.code`
  // (failCode) rather than through these arms, so routing here also depends on messages keeping the
  // prefix where they have it. Remaining host/inject codes are added when their producers land.
  if (m.includes("keylockerconsentrequired")) {
    return { code: "KeyLockerConsentRequired", suggest: SUGGESTS.KeyLockerConsentRequired };
  }
  if (m.includes("keylockerdisabled")) {
    return { code: "KeyLockerDisabled", suggest: SUGGESTS.KeyLockerDisabled };
  }
  // `KeyLockerSpawnFailed` ⊃ "spawnfailed": exactly the mis-route the block comment above predicts —
  // this arm must live in this FIRST block, ahead of the generic SpawnFailed arm, or a code-shaped
  // message in the cascade-reaching shapes (bare "KeyLockerSpawnFailed", or a wrapper-prefixed one —
  // the leading "KeyLockerSpawnFailed: …" form resolves at the declared-code arm) is poached by it. Found by the
  // dictionary round-trip invariant (Round 7 P2-2): latent today because the producers emit via
  // failCode, but one switch to failWith would have silently rerouted the advice to SpawnFailed.
  if (m.includes("keylockerspawnfailed")) {
    return { code: "KeyLockerSpawnFailed", suggest: SUGGESTS.KeyLockerSpawnFailed };
  }

  // Order matters: check more-specific patterns first, then fall back to general ones.
  // Perception guards and lens errors — check before generic "not found" patterns
  if (m.includes("guardfailed") || m.startsWith("guard failed") || m.includes("guard failed:")) {
    return { code: "GuardFailed", suggest: SUGGESTS.GuardFailed };
  }
  // Phase 6 PR-B: AutoGuardBlocked — `failWith(new Error("AutoGuardBlocked: ${ag.summary.next}"))`
  // 12 producers across browser.ts (3) / mouse.ts (3、L746 `AutoGuardBlocked[endpoint]:` 変種) /
  // keyboard.ts (3) / ui-elements.ts (2) / _action-guard.ts (1)。
  // Substring is unique within classify cascade (no overlap with "guard failed" / etc).
  if (m.includes("autoguardblocked") || m.includes("auto guard blocked")) {
    return { code: "AutoGuardBlocked", suggest: SUGGESTS.AutoGuardBlocked };
  }
  if (m.includes("lens not found") || m.includes("unknownlens")) {
    return { code: "LensNotFound", suggest: SUGGESTS.LensNotFound };
  }
  // "Terminal window not found" must match BEFORE "window not found" (substring).
  if (m.includes("terminal window not found") || m.includes("terminal not found")) {
    return { code: "TerminalWindowNotFound", suggest: SUGGESTS.TerminalWindowNotFound };
  }
  if (m.includes("textpattern") || m.includes("text pattern")) {
    return { code: "TerminalTextPatternUnavailable", suggest: SUGGESTS.TerminalTextPatternUnavailable };
  }
  // issue #386: terminal(action='run', until:{mode:'exit'}) pre-flight rejects.
  // Emitted via `failWith(new Error("ExitMode…"))` from terminal.ts so callers
  // get the typed code + recovery suggest from SUGGESTS. The three suffixes are
  // mutually exclusive (no substring poaching) and none contains a generic
  // keyword ("timeout"/"window"/"shell"-phrase), so placement is order-safe.
  if (m.includes("exitmodeunsafeinput")) {
    return { code: "ExitModeUnsafeInput", suggest: SUGGESTS.ExitModeUnsafeInput };
  }
  if (m.includes("exitmodeshellunsupported")) {
    return { code: "ExitModeShellUnsupported", suggest: SUGGESTS.ExitModeShellUnsupported };
  }
  if (m.includes("exitmodeshellambiguous")) {
    return { code: "ExitModeShellAmbiguous", suggest: SUGGESTS.ExitModeShellAmbiguous };
  }
  if (m.includes("scope not found") || m.includes("scopenotfound")) {
    return { code: "ScopeNotFound", suggest: SUGGESTS.ScopeNotFound };
  }
  if (m.includes("wait timeout") || m.includes("waittimeout")) {
    return { code: "WaitTimeout", suggest: SUGGESTS.WaitTimeout };
  }
  if (m.includes("browser") && (m.includes("not connected") || m.includes("econnrefused"))) {
    return { code: "BrowserNotConnected", suggest: SUGGESTS.BrowserNotConnected };
  }
  if (m.includes("element is disabled") || m.includes("is disabled") || m === "disabled") {
    return { code: "ElementDisabled", suggest: SUGGESTS.ElementDisabled };
  }
  if (m.includes("is not allowed because it could open a shell")) {
    return { code: "BlockedKeyCombo", suggest: SUGGESTS.BlockedKeyCombo };
  }
  if (m.includes("invokepattern") || m.includes("invoke pattern")) {
    return { code: "InvokePatternNotSupported", suggest: SUGGESTS.InvokePatternNotSupported };
  }
  // Phase 7 F3: workspace_launch spawnDetached rejection (ENOENT / EACCES /
  // EPERM 等). The producer (`src/utils/launch.ts::spawnDetached`, the
  // `SpawnFailed:`-prefixed rejects) emits the LEADING form, which the
  // declared-code arm at the top resolves before any ordering applies. This
  // arm decides the shapes that still reach the cascade — the bare code and
  // a wrapper-prefixed message ("…: SpawnFailed: …"); no src producer emits
  // that wrapper today (defense-in-depth, see the declared-arm note above).
  // For those shapes it MUST stay BEFORE WindowNotFound: a SpawnFailed
  // message tail can accidentally contain "window not found" (messages grow
  // over time — extra context appended by `failWith(err, ...)` callers).
  // The Phase 7 F3 unit test
  // (`tests/unit/phase7-f3-spawn-failed-typed-code.test.ts` case #6) pins
  // this ordering by feeding a wrapper-prefixed message carrying both
  // substrings and asserting SpawnFailed wins.
  if (m.includes("spawnfailed") || m.includes("spawn failed:")) {
    return { code: "SpawnFailed", suggest: SUGGESTS.SpawnFailed };
  }
  // ADR-029 Phase 1: emitted by the reachable-bounds guard before any cursor
  // movement. Kept above the generic arms because the message names the target
  // window, so a future wording change could otherwise be poached by
  // "window not found" / "timeout" below.
  if (m.includes("coordinateoutsidereachablebounds")) {
    return { code: "CoordinateOutsideReachableBounds", suggest: SUGGESTS.CoordinateOutsideReachableBounds ?? [] };
  }
  // ADR-029 Phase 2a: emitted by the cursor choke point when the pointer could
  // not be placed. Sits beside its sibling above and ahead of the generic arms
  // for the same reason — its message mentions a remote-desktop session and a
  // monitor layout, either of which a later "window not found" / "timeout" arm
  // could otherwise poach after a wording change.
  if (m.includes("cursorplacementblocked")) {
    return { code: "CursorPlacementBlocked", suggest: SUGGESTS.CursorPlacementBlocked ?? [] };
  }
  // ADR-031: the capture choke point's two codes. Same early placement as the
  // ADR-029 pair above and for the same reason — both messages name a window,
  // a monitor layout or a remote-desktop session, any of which the generic
  // "window not found" / "timeout" arms below could poach in the shapes that
  // reach this cascade (bare code / wrapper-prefixed; the leading `<Code>:`
  // form resolves at the declared-code arm). `CaptureBackendFailed` also wraps
  // the backend's own message, which is caller-visible text we do not control.
  if (m.includes("regionoutsidecapturablebounds")) {
    return { code: "RegionOutsideCapturableBounds", suggest: SUGGESTS.RegionOutsideCapturableBounds ?? [] };
  }
  if (m.includes("capturebackendfailed")) {
    return { code: "CaptureBackendFailed", suggest: SUGGESTS.CaptureBackendFailed ?? [] };
  }
  // OQ8 follow-up: the flash paste sequence failed partway. The producers
  // (keyboard.ts / terminal.ts foreground_flash paths) append the snake_case
  // step reason to the message ("ForegroundFlashFailed: focus_wait_timeout"),
  // and `focus_wait_timeout` contains "timeout" — the leading `<Code>:` form
  // is resolved by the declared-code arm at the top of the cascade, so this
  // arm MUST stay BEFORE the generic arms only for the shapes that still reach
  // the substring cascade (a wrapper prefix ahead of the code) — a shape no
  // src producer emits today (defense-in-depth, see the declared-arm note
  // above). Same early-placement rationale as SpawnFailed.
  if (m.includes("foregroundflashfailed")) {
    return { code: "ForegroundFlashFailed", suggest: SUGGESTS.ForegroundFlashFailed };
  }
  if (m.includes("window not found") || m.includes("no window")) {
    return { code: "WindowNotFound", suggest: SUGGESTS.WindowNotFound };
  }
  if (m.includes("element not found") || m.includes("no element")) {
    return { code: "ElementNotFound", suggest: SUGGESTS.ElementNotFound };
  }
  // `BrowserSearchTimeout` ⊃ "timeout": the code's own name contains the
  // generic keyword, so this arm must stay ABOVE the UiaTimeout arm below or a
  // code-shaped message in the cascade-reaching shapes (bare / wrapper-
  // prefixed; the leading `<Code>:` form resolves at the declared-code arm)
  // is poached by it. Found by the dictionary round-trip
  // invariant (Round 7 P2-2); latent today (browser.ts emits via failCode).
  if (m.includes("browsersearchtimeout")) {
    return { code: "BrowserSearchTimeout", suggest: SUGGESTS.BrowserSearchTimeout };
  }
  if (m.includes("timeout") || m.includes("timed out")) {
    return { code: "UiaTimeout", suggest: SUGGESTS.UiaTimeout };
  }
  if (m.includes("scrollbar unavailable") || m.includes("no scrollbar") || m.includes("no scrollpattern")) {
    return { code: "ScrollbarUnavailable", suggest: SUGGESTS.ScrollbarUnavailable ?? [] };
  }
  if (m.includes("overflow:hidden") || m.includes("overflowancestor")) {
    return { code: "OverflowHiddenAncestor", suggest: SUGGESTS.OverflowHiddenAncestor ?? [] };
  }
  if (m.includes("virtual scroll exhausted") || m.includes("virtualscrollexhausted")) {
    return { code: "VirtualScrollExhausted", suggest: SUGGESTS.VirtualScrollExhausted ?? [] };
  }
  if (m.includes("backgroundinputunsupported") || m.includes("background input unsupported")) {
    return { code: "BackgroundInputUnsupported", suggest: SUGGESTS.BackgroundInputUnsupported };
  }
  if (m.includes("foregroundrestricted") || m.includes("foreground restricted")) {
    return { code: "ForegroundRestricted", suggest: SUGGESTS.ForegroundRestricted ?? [] };
  }
  if (m.includes("backgroundinputincomplete") || m.includes("background input incomplete")) {
    return { code: "BackgroundInputIncomplete", suggest: SUGGESTS.BackgroundInputIncomplete };
  }
  if (m.includes("backgroundinputnotdelivered") || m.includes("background input not delivered")) {
    return { code: "BackgroundInputNotDelivered", suggest: SUGGESTS.BackgroundInputNotDelivered };
  }
  // Issue #245 系統②b: typed error emitted by keyboard({action:'type'}) when
  // forceKeystrokes && !use_clipboard meets an IME-ON target. Pre-injection
  // refusal — no characters have been sent — so the suggest[] focuses on
  // toggling the safe paths (forceImeOff / use_clipboard / drop forceKeystrokes).
  if (m.includes("imeonduringtype") || m.includes("ime on during type")) {
    return { code: "ImeOnDuringType", suggest: SUGGESTS.ImeOnDuringType };
  }
  // Internal #322: keyboard({action:'type'}) refused before sending — the focus takes no text.
  if (m.includes("focusedcontroltakesnotext")) {
    return { code: "FocusedControlTakesNoText", suggest: SUGGESTS.FocusedControlTakesNoText };
  }
  // Phase 5 I1 (Phase 2a F4): keyboard({action:'type'}) Focus Leash mid-stream
  // focus theft typed code. SUGGESTS dictionary entry above provides the SSOT
  // for recovery hints (re-focus + retry with context.remaining).
  if (m.includes("focuslostduringtype") || m.includes("focus lost during type")) {
    return { code: "FocusLostDuringType", suggest: SUGGESTS.FocusLostDuringType };
  }
  // Issue #257: keyboard(action:'sequence') typed codes. Substrings are
  // long and unique enough that subsequent generic arms (timeout / window
  // not found) cannot poach the match, but the test pin in
  // tests/unit/keyboard-input-serialization.test.ts asserts the routing —
  // including a wrapper-prefixed shape that exercises this cascade arm (the
  // leading `<Code>:` form resolves at the declared-code arm) — so future
  // SUGGESTS additions cannot regress it silently.
  if (m.includes("menufocuslostmidsequence") || m.includes("menu focus lost mid sequence")) {
    return { code: "MenuFocusLostMidSequence", suggest: SUGGESTS.MenuFocusLostMidSequence };
  }
  if (m.includes("foregroundflashnotapplicabletosequence")) {
    return { code: "ForegroundFlashNotApplicableToSequence", suggest: SUGGESTS.ForegroundFlashNotApplicableToSequence };
  }
  // Issue #279: keyboard(action:'press') with method:'foreground_flash' early
  // reject (keyboard.ts:1490). Placed AFTER Sequence so neither substring
  // poaches the other — the codes share the "ForegroundFlashNotApplicableTo"
  // prefix, but the suffixes (Sequence / KeyPress) are mutually exclusive.
  if (m.includes("foregroundflashnotapplicabletokeypress")) {
    return { code: "ForegroundFlashNotApplicableToKeyPress", suggest: SUGGESTS.ForegroundFlashNotApplicableToKeyPress };
  }
  if (m.includes("backgroundnotapplicabletosequence")) {
    return { code: "BackgroundNotApplicableToSequence", suggest: SUGGESTS.BackgroundNotApplicableToSequence };
  }
  // OQ8: four codes whose producers wrote their recovery advice into failWith's
  // third argument, which is a CONTEXT record — so it landed under
  // `context.suggest` while the classified code stayed the generic `ToolError`
  // with no root `suggest` at all. Same bug class as SpawnFailed above, and the
  // same fix: classify the code the producer already names in its message and
  // let SUGGESTS carry the advice. Producers: keyboard.ts (RequiresTarget /
  // Unsupported), terminal.ts (Unsupported), mouse.ts (both drag blocks).
  //
  // Ordering note: none of the ForegroundFlash* codes is a substring of
  // another (`foregroundflashunsupported` is NOT contained in
  // `foregroundflashnotapplicableto*`), so these arms are order-independent
  // with respect to each other — they sit after the NotApplicableTo* arms
  // purely to keep the family adjacent and readable.
  //
  // Wording caution (Opus R1, narrowed by Codex round 8): the TabDragBlocked /
  // CrossWindowDragBlocked producers in mouse.ts append prose to the message,
  // and these arms sit AFTER the generic "window not found" / "timeout" arms
  // above. The leading `<Code>:` form is now immune — the declared-code arm at
  // the top of the cascade resolves it before any detail scan — so the poach
  // risk only remains for shapes that reach the substring cascade: a wrapper
  // that prepends its own prefix ("…: TabDragBlocked: …") with a title-bearing
  // tail. No src producer composes that wrapper today (defense-in-depth, see
  // the declared-arm note above). Keep the messages title-free anyway, and
  // the routing test (oq8-failwith-suggest-routing.test.ts) pins the
  // production strings AND their wrapper-prefixed cascade variants as the
  // tripwire.
  if (m.includes("foregroundflashrequirestarget")) {
    return { code: "ForegroundFlashRequiresTarget", suggest: SUGGESTS.ForegroundFlashRequiresTarget };
  }
  if (m.includes("foregroundflashunsupported")) {
    return { code: "ForegroundFlashUnsupported", suggest: SUGGESTS.ForegroundFlashUnsupported };
  }
  if (m.includes("tabdragblocked")) {
    return { code: "TabDragBlocked", suggest: SUGGESTS.TabDragBlocked };
  }
  if (m.includes("crosswindowdragblocked")) {
    return { code: "CrossWindowDragBlocked", suggest: SUGGESTS.CrossWindowDragBlocked };
  }
  if (m.includes("clipboardwritenotdelivered") || m.includes("clipboard write not delivered")) {
    return { code: "ClipboardWriteNotDelivered", suggest: SUGGESTS.ClipboardWriteNotDelivered };
  }
  if (m.includes("backgroundkeynotdelivered") || m.includes("background key not delivered")) {
    return { code: "BackgroundKeyNotDelivered", suggest: SUGGESTS.BackgroundKeyNotDelivered };
  }
  // Issue #178: keep mouse_drag check BEFORE mouse_click — "mouseclicknotdelivered"
  // would otherwise substring-match a longer string like "mousedragnotdelivered" (it
  // does not today, but matching the more specific code first is the safe ordering).
  if (m.includes("mousedragnotdelivered") || m.includes("mouse drag not delivered")) {
    return { code: "MouseDragNotDelivered", suggest: SUGGESTS.MouseDragNotDelivered };
  }
  if (m.includes("mouseclicknotdelivered") || m.includes("mouse click not delivered")) {
    return { code: "MouseClickNotDelivered", suggest: SUGGESTS.MouseClickNotDelivered };
  }
  // Issue #181: typed CDP delivery codes — substring match in lowercase.
  if (m.includes("browserclicknotdelivered") || m.includes("browser click not delivered")) {
    return { code: "BrowserClickNotDelivered", suggest: SUGGESTS.BrowserClickNotDelivered };
  }
  if (m.includes("browserfillnotdelivered") || m.includes("browser fill not delivered")) {
    return { code: "BrowserFillNotDelivered", suggest: SUGGESTS.BrowserFillNotDelivered };
  }
  // Issue #179: scroll(raw) wheel SendInput silently dropped (matrix doc §3.1).
  if (m.includes("scrollnotdelivered") || m.includes("scroll not delivered")) {
    return { code: "ScrollNotDelivered", suggest: SUGGESTS.ScrollNotDelivered };
  }
  if (m.includes("setvalueallchannelsfailed") || m.includes("all channels failed")) {
    return { code: "SetValueAllChannelsFailed", suggest: SUGGESTS.SetValueAllChannelsFailed };
  }

  // ─── ADR-015 Phase 4: VBA Extensibility bridge typed codes ─────────────
  // Pattern: napi shim emits `"<PascalCaseCode>: <prose>"` (ADR §4.4 +
  // src/vba_bridge.rs module doc-block). Match in lowercase as the
  // existing codes do.
  //
  // Ordering: no two PascalCase codes in this group are substrings of each
  // other today, so order doesn't affect correctness. We still place
  // `VbaMacroNotFound` AFTER `VbaMacroExecutionFailed` for a defensive
  // reason — if a future error message ever chains both (e.g. "got
  // VbaMacroNotFound during preflight, retried as VbaMacroExecutionFailed
  // at runtime"), the chain semantically resolves to the latter. The
  // pre-COM regex pre-flight in `src/tools/excel.ts::handleRunVba`
  // (`codeDeclaresMacro`) already returns VbaMacroNotFound BEFORE any
  // COM call, so the chain scenario is structurally impossible — this
  // ordering is belt-and-suspenders documentation (Opus Round 1 P2-3).
  // Note (Opus round 9): that reasoning governs only chains that REACH this
  // cascade (prose-leading / wrapper shapes). In the leading `<Code>:` form
  // the declared-code arm makes the FIRST (declared) code win regardless of
  // the arm order here — the opposite of the "latter wins" chain intuition.
  if (m.includes("vbaaccesslockedbypolicy")) {
    return { code: "VbaAccessLockedByPolicy", suggest: SUGGESTS.VbaAccessLockedByPolicy };
  }
  if (m.includes("vbaaccessnottrusted")) {
    return { code: "VbaAccessNotTrusted", suggest: SUGGESTS.VbaAccessNotTrusted };
  }
  if (m.includes("excelnotinstalled")) {
    return { code: "ExcelNotInstalled", suggest: SUGGESTS.ExcelNotInstalled };
  }
  if (m.includes("vbamoduleauthoringfailed")) {
    return { code: "VbaModuleAuthoringFailed", suggest: SUGGESTS.VbaModuleAuthoringFailed };
  }
  if (m.includes("vbamacroexecutionfailed")) {
    return { code: "VbaMacroExecutionFailed", suggest: SUGGESTS.VbaMacroExecutionFailed };
  }
  if (m.includes("vbamacronotfound")) {
    return { code: "VbaMacroNotFound", suggest: SUGGESTS.VbaMacroNotFound };
  }
  if (m.includes("vbaunsupportedfileformat")) {
    return { code: "VbaUnsupportedFileFormat", suggest: SUGGESTS.VbaUnsupportedFileFormat };
  }
  if (m.includes("vbaunsupportedargumenttype")) {
    return { code: "VbaUnsupportedArgumentType", suggest: SUGGESTS.VbaUnsupportedArgumentType };
  }
  if (m.includes("vbaworkbookprotected")) {
    return { code: "VbaWorkbookProtected", suggest: SUGGESTS.VbaWorkbookProtected };
  }
  if (m.includes("vbabridgeunavailable")) {
    return { code: "VbaBridgeUnavailable", suggest: SUGGESTS.VbaBridgeUnavailable };
  }
  if (m.includes("sessionidexhausted")) {
    return { code: "SessionIdExhausted", suggest: SUGGESTS.SessionIdExhausted };
  }
  if (m.includes("sessionnotfound")) {
    return { code: "SessionNotFound", suggest: SUGGESTS.SessionNotFound };
  }

  // Last resort before the adviceless generic: a producer that writes ONLY the
  // code as its message (`new Error("WindowNotFound")`) still gets its own code
  // and its dictionary advice.
  //
  // Why this exists (Codex, round 6): the arms above match prose — the
  // WindowNotFound arm looks for "window not found" / "no window" — so a
  // message that is just the PascalCase code matched nothing and shipped as
  // `ToolError` with an empty `suggest`. That is the exact defect this PR is
  // about, and it was re-introduced BY this PR: the round-2 change that made
  // `keyboard` with `method:'background'` return `WindowNotFound` emits the
  // compact form. A sweep of every compact `new Error("<Pascal>")` in src found
  // one other, pre-existing: `ForegroundFlashChannelNotImplemented`.
  //
  // Matching the leading token exactly against SUGGESTS keys cannot poach a
  // prose message (those do not start with a bare code token) and cannot invent
  // a code, since the key must already exist in the dictionary. It runs LAST so
  // every specific arm above — including the ordering-sensitive ones — decides
  // first. The `<Code>:` colon form of this match was promoted to the
  // declared-code arm at the TOP of the cascade (Codex round 8) — a colon
  // prefix is a producer declaration and must beat the substring arms. That
  // arm is a strict superset for colon forms (same token pattern, immediate
  // colon, same SUGGESTS membership check), so a `:` alternative here would
  // be unreachable — the regex is deliberately bare/whitespace-only so it
  // states exactly what this arm decides (Opus round 9 P3-1).
  const leadingCode = /^([A-Z][A-Za-z0-9]*)(?:\s|$)/.exec(message.trim())?.[1];
  if (leadingCode && Object.hasOwn(SUGGESTS, leadingCode) && !RESERVED_CODES.has(leadingCode)) {
    return { code: leadingCode, suggest: SUGGESTS[leadingCode] ?? [] };
  }

  return { code: "ToolError", suggest: [] };
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `errorFromMessage` — factory that turns a thrown value into the canonical
 * {@link ToolFailureError} model (ADR-021 Phase 2 PR-P2-0, OQ-7(c)).
 *
 * The first arg is `unknown` (a true superset of `failWith`'s first arg) and is
 * normalized to a message string with the SAME rule `failWith` uses today —
 * production callsites throw / pass non-Error values (bare strings, `??`-
 * coalesced strings, raw caught values), so the factory, not the callsite, owns
 * that normalization. This is what lets the PR-P2-2 flip stay bit-equal for any
 * input (pinned by the equivalence test's non-Error cases).
 *
 * This is the ONE place that runs `classify(message)` for the flat-failure
 * family, and the ONE place that splits a caller's `context` into the two
 * halves the flat shape needs:
 *   - root-hoisted keys (`_perceptionForPost` / `_richForPost` / `hints`) →
 *     `rootExtras`, spread onto the failure root so `_post.ts` can find them;
 *   - everything else → nested `context` (the LLM-facing detail).
 *
 * The returned error is a pure value; rendering it to the flat wire shape is
 * `toToolFailure`'s job (separation of concerns — the model is the SSOT, the
 * presenter is replaceable). `failWith` becomes a thin wrapper over
 * `fail(toToolFailure(errorFromMessage(...)))` in PR-P2-2 — kept untouched here
 * so PR-P2-0 only ADDS the model + factory + presenter and proves bit-equality
 * (tests/unit/path-class-contract/to-tool-failure-payload.test.ts) before the
 * flip, mirroring the snapshot-first discipline that de-risked Phase 1.
 */
export function errorFromMessage(
  err: unknown,
  toolName: string,
  context?: Record<string, unknown>,
): ToolFailureError {
  const message = err instanceof Error ? err.message : String(err);
  const { code, suggest } = classify(message);

  // Same split `failWith` performs today: hoisted keys go to the failure root
  // (so `_post.ts` can attach post-perception), the rest stays nested under
  // `context`. Both halves preserve `Object.entries(context)` iteration order
  // so the rendered JSON is byte-for-byte identical to `failWith`'s.
  let rootExtras: Record<string, unknown> | undefined;
  let nestedContext: Record<string, unknown> | undefined;
  if (context) {
    for (const [k, v] of Object.entries(context)) {
      if (ROOT_HOISTED_KEYS.has(k)) {
        (rootExtras ??= {})[k] = v;
      } else {
        (nestedContext ??= {})[k] = v;
      }
    }
  }

  return new ToolFailureError(code, {
    toolName,
    displayMessage: message,
    suggest,
    context: nestedContext,
    rootExtras,
  });
}

/**
 * `toToolFailure` — presenter that renders a {@link ToolFailureError} into the
 * flat `ToolFailure` wire shape (ADR-021 Phase 2 PR-P2-0, B′ presenter family).
 *
 * Sibling of `toFailureEnvelope` (the envelope-family presenter in
 * `_envelope.ts`): both consume a typed error, neither re-classifies, and each
 * has a single narrow return type — one error model, two render targets. The
 * key order / omission rules match today's `failWith` output byte-for-byte so
 * PR-P2-2 can route `failWith` through this presenter with zero shape change
 * (codemod fixtures + the equivalence test pin it):
 *
 *   { ok:false, code, error, [suggest], [context], ...rootExtras }
 *
 * `error` is total over the payload: with both `toolName` and `displayMessage`
 * it is `"${toolName} failed: ${displayMessage}"` (the canonical failWith
 * string); the partial-payload fallbacks are pinned in the matrix test. An
 * empty `displayMessage` (`""`) is preserved (not coalesced to `code`) so an
 * empty thrown message stays bit-equal with `failWith`.
 */
export function toToolFailure(err: ToolFailureError): ToolFailure & Record<string, unknown> {
  const code = err.name;
  const displayMessage = err.displayMessage ?? code;
  const error =
    err.toolName !== undefined ? `${err.toolName} failed: ${displayMessage}` : displayMessage;

  // ADR-036 stage 2: the advice passes through the resolver on its way out, and as of
  // B2c the lines carry `{tool:<capability>}` for it to resolve. A line with no
  // placeholder is still returned unchanged, which is what keeps the conversion
  // measurable: at the v2 corner every converted line renders back to the bytes it
  // had, so the codes that move there are exactly the ones a person changed. HOW MANY
  // is not written here any more — it said "the four", stated as measured, while ten
  // had moved, and someone auditing what changed for existing v2 callers would have
  // re-read four and shipped six unreviewed (gate 2 on `44fa0fa`, 2026-09-13). The
  // list lives where it is CHECKED, in the acceptance file's claim-4 cell, against a
  // committed pre-image of this dictionary at `1ee173c`; adding a code there is the
  // deliberate act, and a byte that moves without one reddens.
  // Rendering here rather than at each producer is the point:
  // `WaitTimeout` is a measured case where a literal beats the dictionary, so a seam
  // on the dictionary alone would miss the road it was aimed at.
  const suggest = renderAdviceWithFloor(err.suggest);

  return {
    ok: false,
    code,
    error,
    ...(suggest !== undefined && { suggest }),
    ...(err.context && { context: err.context }),
    ...(err.rootExtras ?? {}),
  };
}

/**
 * `failWith` — the canonical entry point for a flat handler failure
 * (`{ ok:false, code, error, suggest?, context?, ...rootExtras }`). Normalizes
 * any thrown value, classifies it to a typed `code` with recovery `suggest`,
 * and renders the flat wire shape, returning it as a `ToolResult`.
 *
 * Implemented as a thin wrapper over the B′ presenter family (ADR-021 Phase 2):
 * `errorFromMessage` owns the `unknown` → message normalization + `classify`
 * (the typed error model is the SSOT); `toToolFailure` renders the flat shape
 * (the presenter). `failWith` composes them so handlers have ONE concise,
 * lint-enforceable failure path. Do NOT hand-build `{ ok:false, ... }` literals
 * (or wire failures through `ok()`) — route them here instead; Phase 4 ESLint
 * (`no-tool-failure-shape-direct-construct`) bans the former.
 *
 * Output is byte-for-byte stable (pinned by
 * tests/unit/path-class-contract/failwith-thin-wrapper.test.ts layer A).
 *
 * ADR-021 OQ-1 RE-DECISION (Round 6, 2026-05-21): kept as the canonical window —
 * full removal (old OQ-1(a)) was superseded once B′ + PR-P2-2 collapsed the dual
 * failure system (failWith now delegates to the presenter; the typed error model
 * is the SSOT). Deleting it would only churn the 171 already-sanctioned callsites.
 */
export function failWith(
  err: unknown,
  toolName: string,
  context?: Record<string, unknown>
): ToolResult {
  return fail(toToolFailure(errorFromMessage(err, toolName, context)));
}

/**
 * `failCode` — flat failure for handlers that already KNOW the typed `code`
 * (no message classification needed). The explicit-code sibling of `failWith`
 * (code derived via `classify`) and `failArgs` (fixed `InvalidArgs`).
 *
 * Routes through the B′ presenter (`toToolFailure(new ToolFailureError(...))`) so
 * the wire shape stays bit-equal with a hand-built literal — use this instead of
 * `fail({ ok:false, code, ... })` (ADR-021 PR-P2-3; Phase 4 ESLint
 * `no-tool-failure-shape-direct-construct` bans the literal). Emitted shape:
 *
 *   { ok:false, code, error, [suggest], [context], ...rootExtras }
 *
 * `error` is emitted VERBATIM — no `${toolName} failed:` prefix (the caller owns
 * the full string, unlike `failWith`), matching the bespoke error strings the
 * replaced literals carry. `suggest` is omitted when empty / absent (same guard
 * as `failWith`). `rootExtras` (e.g. `_perceptionForPost`) spread onto the root.
 */
export function failCode(
  code: string,
  error: string,
  extra?: {
    suggest?: string[];
    context?: Record<string, unknown>;
    rootExtras?: Record<string, unknown>;
  }
): ToolResult {
  return fail(
    toToolFailure(
      new ToolFailureError(code, {
        displayMessage: error,
        suggest: extra?.suggest,
        context: extra?.context,
        rootExtras: extra?.rootExtras,
      })
    )
  );
}

/**
 * Advice for the caller, with the FLOOR the user's decision of 2026-09-13 asks for:
 * a code that had advice keeps at least one line at every corner.
 *
 * The envelope road grew this first (`renderTryNext`), and gate 2 pointed out that the
 * flat road did the opposite — it omitted `suggest` entirely when the resolver emptied
 * it, so the same code answered two different ways depending on which presenter it
 * went through. Two roads, two answers, one of them with a cell.
 *
 * `undefined` means "there was no advice to begin with", which is not the same as
 * "the advice was withheld here" and must stay distinguishable.
 *
 * **And "withheld" is a CLAIM about the configuration**, so it is only made where a
 * real sentence was dropped. A caller that passes entries which were never strings has
 * a programming error, not a configuration without a provider; answering it with "no
 * recovery is available in this configuration" tells the caller a false cause and
 * hides the real one (gate 2, 2026-09-13, measured on the envelope road's twin).
 */
function renderAdviceWithFloor(lines: string[] | undefined): string[] | undefined {
  // THE CONTAINER, and this road needed it MORE than the envelope road did — which is
  // why it is here rather than only there (gate 2, 2026-09-13, seventh round: the
  // envelope road was guarded and its twin was not, in the same commit that said
  // "guarding the container ends it"). `toToolFailure` is exported and takes a plain
  // object, so this is reachable from `tests/**` and from JS. Measured against `main`,
  // where all three were harmless:
  //
  //   suggest: null            main → undefined      here → THREW on `.length`
  //   suggest: "some advice"   main → "some advice"  here → ["s","o","m","e",…]
  //   suggest: 7               main → undefined      here → THREW, not iterable
  //
  // The middle one is the worst of the three: no throw, no red, a sentence shipped to
  // a caller one character per line.
  if (!Array.isArray(lines) || lines.length === 0) return undefined;
  const rendered = renderAdviceForCaller(lines);
  if (rendered.length > 0) return rendered;
  return adviceExisted(lines) ? [ADVICE_WITHHELD_FLOOR] : undefined;
}

/**
 * Return a structured ToolFailure for invalid / missing input arguments.
 * Use this instead of failWith() for validation errors so they get the
 * dedicated InvalidArgs code rather than the generic ToolError fallback.
 */
export function failArgs(
  message: string,
  toolName: string,
  context?: Record<string, unknown>
): ToolResult {
  // NOT MEMOISED, deliberately (gate 2, 2026-09-13, tenth round). `SUGGESTS.InvalidArgs`
  // is fixed and placeholder-free, so this renders the same two lines every time and
  // could be cached against the capture. It is not, because a cache keyed on a mutable
  // module global is a new correctness surface — the exact kind this round exists to
  // remove — bought against a cost that lands only on a REFUSAL: one `RegExp` and two
  // `String.replace` calls on lines with nothing to replace. Revisit if the capture
  // ever becomes per-server, when the key stops being global.
  const invalidArgsAdvice = renderAdviceWithFloor(SUGGESTS.InvalidArgs);
  const failure: ToolFailure = {
    ok: false,
    code: "InvalidArgs",
    error: `${toolName}: ${message}`,
    // Through the resolver like every other road. This site builds the flat shape by
    // hand rather than going through `toToolFailure`, which is exactly why it is
    // named here: a seam that only covers the canonical builder misses the sites that
    // predate it (ADR-036 stage 2 B2b).
    // Rendered ONCE - this is the hottest validation path in the server, and the first
    // version called the resolver twice, for the guard and for the value (gate 2).
    ...(invalidArgsAdvice !== undefined && { suggest: invalidArgsAdvice }),
    ...(context && { context }),
  };
  return fail(failure);
}
