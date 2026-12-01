import { createServer, type Server as HttpServer } from "node:http";
import {
  landingAdvice,
  LANDING_ADVICE_SERVER_INSTRUCTIONS,
} from "./engine/landing-advice.js";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { CATALOG_TOOL_REGISTRARS } from "./tools/catalog-registrars.js";
import { getWindowsHandler, getWindowsSchema } from "./tools/window.js";
import {
  getUiElementsHandler,
  getUiElementsSchema,
  setElementValueHandler,
  setElementValueSchema,
} from "./tools/ui-elements.js";
import { withRichNarration, UIA_WRITE_NARRATION } from "./tools/_narration.js";
import { autoDockFromEnv } from "./tools/dock.js";
import { registerPerceptionResources } from "./tools/perception-resources.js";
import { registerScreenshotResources } from "./tools/screenshot-resources.js";
import { captureAdviceConfiguration } from "./tools/_advice-capability.js";
import { keyLockerDisabled } from "./engine/key-locker/key-locker-switch.js";
import { registerKeyLockerTools } from "./tools/key-locker-tool.js";
import { registerKeyLockerWiring } from "./tools/key-locker-wiring.js";
import { logAutoGuardStartup } from "./tools/_action-guard.js";
import {
  stopNativeRuntime,
  startPerceptionDormancyWatcher,
  wakePerceptionRuntime,
} from "./engine/perception/registry.js";
import {
  getLastRpcReceivedAtMs,
  getInflightCount,
} from "./engine/process-health.js";
import { disposeSharedDirtyRectBroker } from "./engine/dxgi-broker.js";
import {
  recordRpcReceived,
  setInflightCount,
  setShutdownPending,
  clearShutdownPending,
} from "./engine/process-health.js";
import { startTray, stopTray, type TrayOptions } from "./utils/tray.js";
import { checkFailsafe } from "./utils/failsafe.js";
import { wrapHandlerArg, getActiveToolCallIds } from "./utils/failsafe-wrap.js";
import { createFailsafeWatcherTick } from "./utils/failsafe-watcher.js";
import { showBalloonTip } from "./utils/balloon.js";
import {
  logDiagnostic,
  normalizeThrown,
  wrapHandlerArgWithTiming,
} from "./engine/diagnostic-log.js";
import { wrapHandlerArgWithCallId, logTopologySnapshot } from "./tools/_resolve-log.js";
import { wrapHandlerArgWithStructuredContent } from "./utils/structured-content-wrap.js";
import { startCpuWatchdog } from "./engine/diagnostic-watchdog.js";
import { SERVER_VERSION } from "./version.js";
import { resolveV2Activation } from "./tools/desktop-activation.js";
import { uiPatternStore } from "./store/ui-pattern-store.js";
import { macroOutcomeStore } from "./store/macro-outcome-store.js";
import { runWithAskContext, type AskContext, type AskAnswer } from "./tools/_ask-user.js";
import { isBrokenStreamError, silenceConsole, armExitDeadline, watchBrokenStream } from "./utils/broken-stream.js";

// Resolve assets/icons directory (works both in dev: dist/ and release: dist/)
const __dirname = dirname(fileURLToPath(import.meta.url));
const icoDir = join(__dirname, "..", "assets", "icons");
const icoOk = existsSync(join(icoDir, "tray_ok.ico")) ? join(icoDir, "tray_ok.ico") : undefined;

// ─── Anti-Fukuwarai v2 feature flag ──────────────────────────────────────────
// v0.17+: default-on. Kill switch: DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1.
// Priority: DISABLE=1 > default(ON).
// Exact-match semantics: only the literal string "1" counts; "true"/"yes"/"0"/" " are unset.
// See docs/anti-fukuwarai-v2-activation-policy.md for the full env matrix.
const { enabled: _v2Enabled, disabledByFlag: _v2Disabled } =
  resolveV2Activation(process.env);

if (_v2Enabled) {
  console.error("[desktop-touch] v2 tools: enabled (default-on)");
} else {
  console.error("[desktop-touch] v2 tools: disabled (DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1)");
}

// Pre-load the v2 module at startup so registerDesktopTools() is synchronous inside
// createMcpServer(). Dynamic import keeps zero side-effects on flag-OFF path.
// Top-level await is valid in ES modules (NodeNext, Node 20+).
const _desktopV2 = _v2Enabled
  ? await import("./tools/desktop-register.js").catch((err) => {
      // Registration failure must not crash the server.
      console.error("[desktop-touch] Failed to load desktop v2 module:", err);
      return null;
    })
  : null;

// ─── MCP server factory ───────────────────────────────────────────────────────
// Returns a fully-configured McpServer with all tools registered.
// Called once for STDIO mode, and once per HTTP request for stateless HTTP mode.
/**
 * internal #227 — every tool call runs with a way to ask the user (MCP elicitation), or with
 * `null` when this transport cannot carry a request to the client. The handler is the LAST
 * argument; a tool without an input schema is called with `extra` alone, so the arguments are
 * passed through as they come and `extra` is the last of them.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function wrapHandlerArgWithAsk(toolArgs: any[], s: McpServer, canAsk: boolean): any[] {
  const last = toolArgs.length - 1;
  const handler = toolArgs[last];
  if (typeof handler !== "function") return toolArgs;
  const wrapped = (...handlerArgs: unknown[]) => {
    const extra = handlerArgs[handlerArgs.length - 1] as
      | { requestId?: string | number; signal?: AbortSignal }
      | undefined;
    const ctx: AskContext | null = canAsk
      ? {
          ask: async (form, timeoutMs) => {
            let answer;
            try {
              answer = await s.server.elicitInput(
              // The form is built in `_ask-user.ts` to the SDK's primitive-field schema.
              { mode: "form", ...form } as Parameters<typeof s.server.elicitInput>[0],
              {
                timeout: timeoutMs,
                // A tool call the client cancels takes its question with it: an Accept that
                // arrives afterwards must not act for a turn that is over (gate 2 on #764).
                ...(extra?.signal && { signal: extra.signal }),
                ...(extra?.requestId !== undefined && { relatedRequestId: extra.requestId }),
              },
              );
            } catch (err) {
              // An abort rejects with the client's own reason, whatever its words: said as a cancel by
              // the signal, not guessed from the text (gate 2 on #764).
              if (extra?.signal?.aborted) throw new Error("The tool call was cancelled while the question was up", { cause: err });
              throw err;
            }
            if (extra?.signal?.aborted) throw new Error("The tool call was cancelled while the question was up");
            return answer as AskAnswer;
          },
          cancelled: () => extra?.signal?.aborted === true,
        }
      : null;
    return runWithAskContext(ctx, () => handler(...handlerArgs));
  };
  return [...toolArgs.slice(0, last), wrapped];
}

function createMcpServer(opts: { canAsk: boolean }): McpServer {
  const s = new McpServer(
    { name: "desktop-touch", version: SERVER_VERSION },
    {
      instructions: [
        "# desktop-touch-mcp",
        "",
        "## Standard workflow",
        "1. desktop_state — orient: focused window/element, modal, attention signal",
        "2. desktop_discover — find actionable entities (returns lease)",
        "3. desktop_act(lease, action) — act on entity (returns attention)",
        "4. desktop_state — confirm",
        "",
        "## Clicking — priority order",
        "1. browser_click(selector) — Chrome/Edge (CDP, stable across repaints)",
        "2. desktop_act(lease, action='click') — native/dialog/visual (entity-based; use after desktop_discover)",
        "3. click_element(name or automationId) — native UIA fallback if desktop_act ok=false (not for a list, tree or grid item, whose Invoke opens, runs or edits it)",
        "4. mouse_click(windowTitle, text) — a label read by OCR, for windows UIA cannot see into; mouse_click(captureId, element) — a numbered element of a screenshot(detail='som') reply; mouse_click(x, y, captureId? | origin?+scale?) — pixel last resort, captureId / origin+scale from dotByDot screenshots only",
        "",
        "## When desktop_act returns ok:false",
        "Read reason and follow the recovery path:",
        "  lease_expired / lease_generation_mismatch / lease_digest_mismatch / entity_not_found → re-call desktop_discover; entity_not_found is also the answer when the element this act named is found gone at the act — UIA cannot find it, with evidence that it left and not only that a lookup missed it — or when desktop_discover handed it back from an earlier read and its label is no longer where it was; nothing was pressed or typed;",
        "  modal_blocking → response.blockingElement (when present) names the blocker. role:'dialog' means a separate dialog window has disabled the target's window: blockingElement.hwnd is that dialog — re-call desktop_discover with target.hwnd=blockingElement.hwnd, answer it there, then retry (name is its title, which may be empty or shared, so neither click_element(name) nor focus_window(title=name) reaches it). Any other role: a window the desktop_discover snapshot holds, where the OS could not say whether it blocks this entity — with blockingElement.hwnd, re-call desktop_discover with target.hwnd=blockingElement.hwnd and answer it there; without it, dismiss via click_element(name=blockingElement.name). Then re-call desktop_discover on the original target and act on the new lease — this refusal came from that snapshot, so the same lease is refused again. With no blockingElement and response.detail naming a dialog in a browser page, the element is behind that dialog and nothing was clicked; detail lists what the dialog offers: answer it with one of those (desktop_discover lists them) or Escape, then re-call desktop_discover;",
        "  entity_outside_viewport → the element moved off screen: scroll it back via scroll(action='to_element'/'raw'), or re-call desktop_discover if its window moved or closed;",
        "  origin_window_not_visible → the window the element came from is minimised or hidden: focus_window(windowTitle) to restore it, then re-call desktop_discover;",
        "  coordinate_outside_reachable_bounds → the point is not on any connected monitor: the coordinates are stale (window moved or closed) — re-call desktop_discover and retry. On builds without the native input module, mouse input reaches the primary monitor only; move the window there first. click_element (UIA invoke) never moves the cursor (not on a list, tree or grid item, whose Invoke opens, runs or edits it);",
        "  cursor_placement_blocked → the coordinate is fine but the pointer could not be placed there, so nothing was clicked: click_element (UIA invoke) acts without moving the cursor and works meanwhile (not on a list, tree or grid item, whose Invoke opens, runs or edits it). Otherwise leave or close the app holding the cursor (common in full-screen games), reconnect the remote-desktop session if it is disconnected, or — if a monitor was just added or removed — re-call desktop_discover for fresh coordinates;",
        "  aim_window_gone → the window this act was aimed at no longer exists, so nothing was clicked: re-call desktop_discover to see what is there now. Do NOT retry by coordinate — the entity's rect is where that window used to be, and whatever occupies it now would take the click;",
        "  aim_identity_changed → the window this act was aimed at has gone and its handle now names a DIFFERENT window — usually another process, sometimes another window of the same program; nothing was done. This is a refusal, not a failure — the action would have reached a stranger. Re-call desktop_discover for the replacement window and take a fresh lease; do NOT retry with the same handle, and do NOT retry by coordinate;",
        "  aim_occluded → the coordinates are right, but another window drawn over that point would take the press; nothing was done. Windows' own hit test decides this and does not count an overlay that lets presses through there; a build whose native addon cannot ask Windows judges from the window list, where any window on top counts unless it has both WS_EX_TRANSPARENT and WS_EX_LAYERED. Bring the intended window forward (focus_window), or act with click_element, which does not use coordinates (not on a list, tree or grid item, whose Invoke opens, runs or edits it). Re-calling desktop_discover by itself changes nothing — the entity's rect is correct;",
        "  aim_point_outside_window → the window this act named is still open, but the coordinates taken from it can no longer be followed; nothing was clicked. A window that moved WITHOUT resizing is followed automatically — the point is carried by the same offset — when the coordinates were measured in the same read that measured the window; a move large enough to put the point off the window is usually answered earlier, as entity_outside_viewport, though that check passes uia / cdp / terminal entities without looking and never corrects anything itself. Among the reasons: the window was minimised; it changed SIZE (a resize can lay the contents out differently, so it is refused even where the point still falls inside the window); it MOVED WHILE IT WAS BEING READ, in which case that snapshot's coordinates were measured against more than one position and no single correction describes them; the coordinates came from a lane whose measurement moment cannot be established (a stored visual snapshot may have been captured while the window was elsewhere); Or they were captured in a window OTHER than the one this act named — a menu, dialog or dropdown has an origin of its own and does not move with the window that owns it, so it is followed only while it is still what sits under the point. Discover again once it has settled. Re-call desktop_discover. Do NOT retry by coordinate — the refused point is exactly the entity's rect centre;",
        "  aim_route_failed → the route to the window this act named by handle failed (UIA for a click; UIA setValue and the background write for type/setValue) — or, on a window named by title, the native UIA engine reported disabled the element this act was for and its window does not take input — and the act was NOT finished as a coordinate press. if_unexpected.detail names the failure when this server recognises it — not found, no pattern for this action, disabled, read-only, the window did not answer, the classic client busy or unavailable, or a browser element covered in the page; in these nothing was clicked or typed. When it says the window stopped answering during the press or write, or that the press call failed after it was made, it may already have taken effect: look at the window before anything else, and do NOT press again, click_element included. When it says not found or names none: re-call desktop_discover, or try click_element(name=…) which re-resolves the element (not on a list, tree or grid item, whose Invoke opens, runs or edits it). For the others, trying the same element again gives the same answer until its state changes — unless the route matched another element by the same text, which click_element(name=…, controlType=…) narrows (not on a list, tree or grid item). Do NOT press the entity's rect — a coordinate is aimed at no window. When it says a browser element is covered in the page, it names what covers it and what that offers: deal with that first, as a person would (one of its controls, or close it), then re-call desktop_discover — the element itself is fine, and a coordinate press would land on the cover;",
        "  keyboard_target_unsafe → the background write would not have reached the field this act named — the focus is on a different control or in a different window, the receiving control does not take typed text, or the field — or its window — is disabled — so nothing was typed. For disabled, answer or wait out whatever disabled it, then re-call desktop_discover — it does not list a disabled field, so missing there means still disabled; clicking it does not help. For read_only on the field you named, that field does not take text — typing again will not change it; name the field that does. Otherwise put the focus on the field you named, then type again — if_unexpected.detail names the ground and the way back for the road this act took: on a window named by title, desktop_act(action='click') on the same entity does it; on a window named by handle no route here focuses a text field yet, so re-call desktop_discover by the window's title and click it from there (a common dialog's title resolves to a handle as well, so that road does not open there). For other_window, bring the field's window forward first (focus_window) — it comes forward with the focus it last had, and the window holding the focus is usually over the field, which makes a click answer aim_occluded; do NOT type through the foreground instead, whatever holds the focus would take the characters. " +
          landingAdvice(LANDING_ADVICE_SERVER_INSTRUCTIONS),
        "  foreground_not_allowed → a type into Windows Terminal needs the foreground, and it was not allowed — the user declined, dismissed or did not answer the question, this client cannot ask, the terminal is the window in front, split into panes, not a terminal tab, on another virtual desktop, closed, or changed or unreadable while the user answered, the text or title cannot be shown in full, or the paste itself failed; if_unexpected.detail says which, and whether anything was typed. Do NOT type into the terminal another way after a no; ask in the conversation first;",
        "  aim_blocked_by_excluded_window → a window this server may not act through is over the point, so nothing was done; the window this act named is NOT the excluded one and is still actionable. Use click_element, which does not use coordinates (not on a list, tree or grid item, whose Invoke opens, runs or edits it), or retry once the point is clear — do NOT retry by coordinate, and note that nothing in the response describes the window in the way;",
        "  action_not_offered → the target does not offer the action this act named, and NOTHING WAS DONE — no road was taken, so this is not a failed executor. Ask for the action you mean: desktop_act(action='click') presses it (a list, tree or grid item read through UI Automation, it selects), and action='invoke' invokes it. The entity's affordances in the desktop_discover response say which actions it offers, and action='auto' picks one of them. 'select' is offered only by a list, tree or grid item read through UI Automation that exposes SelectionItem (its affordances list it), so a select on any other target is this refusal — click the item you want instead. A type or setValue on a control UI Automation reports as a button, check box, radio button, hyperlink or menu item is this refusal too: none of them takes text, and nothing was typed;",
        "  value_not_applied → the write did not leave the value asked for: a type or setValue through the native UI Automation client to a control that is not a text field (not Edit or Document) whose value read back unchanged for a moment after the write (nothing else was tried), or a type into Word's body after which the visible page text read back unchanged (it may have landed out of view), or a type or setValue whose native UI Automation write failed after the field's value had changed to another value (part of it may have been written; nothing else was tried). Do not retry it or type into the same control another way (on a WinForms NumericUpDown a keystroke landed at its caret); look at the field or document, or re-call desktop_discover, before writing again;",
        "  window_excluded → this window is excluded from every tool surface of this server (the key locker's own windows are, so a secret being typed cannot be driven by the same session); nothing was clicked and nothing here can click it. Act on another window;",
        "  executor_failed → when if_unexpected.detail begins 'Nothing was typed' or 'Nothing was pressed', nothing was typed or pressed: do what detail says. When detail says the act may have taken effect or the item may be selected, look at the window first and do not press it again (click_element included). Otherwise the road this act took failed: for a click or invoke fall back to click_element / mouse_click / browser_click; for a type or setValue, focus the field and use keyboard(action='type', method='foreground') — on a Windows Terminal textbox use terminal(action='send') instead, but never after foreground_not_allowed. if_unexpected.try_next carries the lines for this act;",
        "  unknown → the tool's handler threw before any road could name a cause. This is NOT a refusal the tool decided, so it does not say the act was skipped — it may have taken effect before the throw. Observe the target again before acting and do not repeat the call as a retry until you have; if_unexpected.try_next names the instrument for the kind of target. If it repeats it is a defect worth reporting, because every other road here answers under its own name;",
        "",
        "## Observation — priority order",
        "1. desktop_state — cheapest; focused element, modal, attention",
        "2. desktop_discover — actionable entities + lease (when action target needed)",
        "3. terminal(action='read', windowTitle='PowerShell') — terminal output text; prefer over screenshot",
        "4. screenshot(detail='text') — actionable elements with coords (visual fallback)",
        "5. screenshot(dotByDot=true) — pixel-accurate image when text mode returns 0 elements",
        "6. screenshot(detail='image', confirmImage=true) — visual inspection only",
        "",
        "## Attention signal (auto-perception)",
        "desktop_state and desktop_act responses always include attention. Read it after each action:",
        "  ok               — safe to act",
        "  changed          — state updated; verify before next action",
        "  dirty            — evidence pending; call desktop_state to refresh",
        "  settling         — UI in motion; wait then call desktop_state",
        "  stale            — evidence may be old; call desktop_state",
        "  guard_failed     — unsafe; read suggestedAction in response",
        "  identity_changed — window was replaced; re-discover with desktop_discover",
        "",
        "## Terminal workflow",
        "Preferred: terminal(action='run', input='cmd', until={mode:'pattern', pattern:'$ '}) — send + wait + read in one call.",
        "Manual: terminal(action='send') → wait_until(terminal_output_contains, pattern='$ ') → terminal(action='read', sinceMarker).",
        "Do not screenshot the terminal — terminal(action='read') is cheaper and structured.",
        "",
        "## Waiting for state changes",
        "Use wait_until instead of sleep+screenshot loops:",
        "  window_appears    — wait for a dialog or new app window",
        "  terminal_output_contains — wait for CLI command completion",
        "  element_matches   — wait for browser DOM readiness after navigation",
        "  focus_changes     — wait for focus to shift after an action",
        "On WaitTimeout, read the suggest[] array in the error response for recovery steps.",
        "",
        "## Failure recovery",
        "- WindowNotFound → call desktop_discover to list available titles, then retry focus_window",
        "- WaitTimeout → read suggest[] in the error; increase timeoutMs or verify target exists",
        "- keyboard(action='press') or keyboard(action='type') wrong window → call focus_window(windowTitle) first",
        "- scroll(action='capture') sizeReduced=true → reduce maxScrolls or add grayscale=true",
        "- RegionOutsideCapturableBounds → the screenshot region cannot be captured as given. Read the message: it says whether the region is on no monitor at all (stale coordinates — re-run desktop_discover or take a fresh screenshot), or overlaps a monitor but runs past the capturable area (coordinates are current; shrink the region, or use screenshot(windowTitle=…)), or whether this server captures the primary monitor only. In that last case the message also says WHY: an env override typically still leaves screenshot(windowTitle=…) working on every monitor, while a missing capture module usually breaks that route too — move the window onto the primary monitor or reinstall the server. Do not infer it from the cause, though: per-window capture and region capture are separate parts of the module and a build can have one without the other, so the message states outright whether screenshot(windowTitle=…) is available — follow what it says",
        "- CaptureBackendFailed → Windows returned no pixels for that capture (locked screen, UAC prompt, disconnected remote session, displays being rearranged). Try screenshot(windowTitle=…) — it reads through a different path — or retry once after the screen settles",
        "- MCP error -32602: Input validation error: Invalid arguments for tool … → the arguments did not match the tool's schema, so the request was refused before the tool ran and nothing was done. This answer is plain text marked isError, not the JSON envelope: it has no ok, code or suggest, and include and the other envelope options do not change it. The text says what did not match; correct the arguments and call again",
        "",
        "## Multi-monitor capture",
        "screenshot(region=…) and screenshot(displayId=…) take absolute desktop coordinates, and a monitor placed left of or above the primary one has negative ones — pass them as reported by screenshot(detail='meta'), do not clamp them to 0. screenshot() without a region is the PRIMARY monitor only; ask for a display or a region to capture any other.",
        "",
        "## Scroll capture",
        "scroll(action='capture') stitches full-page images. sizeReduced=true means the image was downscaled (pixel coords ≠ screen) — use for reading only, not mouse_click. overlapMode='mixed-with-failures' means some frame seams have duplicate rows.",
        "",
        "## Auto-dock CLI window (optional)",
        "Set env vars in your MCP client config to auto-dock Claude CLI on startup (uses window_dock(action='dock') internally):",
        "  DESKTOP_TOUCH_DOCK_TITLE='@parent'  — auto-detect the hosting terminal (recommended)",
        "  DESKTOP_TOUCH_DOCK_CORNER=bottom-right  DESKTOP_TOUCH_DOCK_WIDTH=480  DESKTOP_TOUCH_DOCK_HEIGHT=360",
        "",
        "## Emergency stop (Failsafe)",
        "Park the mouse in the top-left corner of the PRIMARY monitor (within 10px of 0,0) for 500ms to trigger the emergency stop. If a tool call is in flight the server exits; when idle, tool calls fail with FailsafeError until the cursor leaves the corner.",
      ].join("\n"),
    }
  );

  // Inject failsafe pre-check into every tool handler.
  //
  // Both s.tool() and s.registerTool() take the handler as the LAST argument
  // (s.tool: (name, [desc], [schema], handler); s.registerTool: (name, config, handler)).
  // Wrapping that last arg gives every public tool — including Phase 2/3
  // dispatchers (keyboard / clipboard / window_dock / scroll / terminal /
  // browser_eval) registered via registerTool — the same emergency-stop gate
  // as the legacy s.tool() registrations. (Codex PR #40 P1)
  // Wrap order: failsafe pre-check first, then slow-tool timing. Outer wrappers
  // run first, so wrapping with timing after failsafe means timing observes
  // total elapsed time including the failsafe check (negligible for normal
  // operation; informative when failsafe itself stalls).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const _originalTool = s.tool.bind(s) as (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (s as any).tool = function (...toolArgs: any[]) {
    return _originalTool(
      // Public #1068: outermost, so structuredContent mirrors the final reply.
      ...wrapHandlerArgWithStructuredContent(wrapHandlerArgWithAsk(
        wrapHandlerArgWithCallId(
          wrapHandlerArgWithTiming(wrapHandlerArg(toolArgs, checkFailsafe)),
        ),
        s,
        opts.canAsk,
      )),
    );
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const _originalRegisterTool = s.registerTool.bind(s) as (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (s as any).registerTool = function (...toolArgs: any[]) {
    return _originalRegisterTool(
      // Public #1068: outermost, so structuredContent mirrors the final reply.
      ...wrapHandlerArgWithStructuredContent(wrapHandlerArgWithAsk(
        wrapHandlerArgWithCallId(
          wrapHandlerArgWithTiming(wrapHandlerArg(toolArgs, checkFailsafe)),
        ),
        s,
        opts.canAsk,
      )),
    );
  };

  // The stub-catalog surface, in three steps the stub catalog's generator repeats in this order
  // (`tests/unit/stub-catalog-is-the-live-tools-list.test.ts` checks the order here): the shared
  // list (`tools/catalog-registrars.ts`, internal #252), the advice configuration, the key locker.
  // The capture stays a statement of its own in this function — the one place it may be made
  // (`the-presenter-resolves-advice-for-this-server.test.ts`).
  for (const register of CATALOG_TOOL_REGISTRARS) register(s);
  // ADR-014 R3 — the key locker management tool (self-gates on the kill switch, so a disabled
  // locker registers nothing).
  // ADR-036 stage 2 B2b: take the configuration HERE, where registration reads the
  // switches, so the presenter answers about the surface this server actually
  // published. Reading ambient env at call time instead would let a flag changed after
  // startup make the advice name tools that were never registered — this ADR's own
  // defect, through the door the "the flag IS the surface" argument does not watch.
  captureAdviceConfiguration({
    // `_desktopV2 !== null`, not the flag: what registration BRANCHED on is the
    // surface the caller sees, and the two can only be told apart here (gate 2,
    // 2026-09-13, on the first version of this line, which captured `process.env`).
    v2: _desktopV2 !== null,
    // The same predicate `registerKeyLockerTools` reads, at the same moment.
    credentialStore: !keyLockerDisabled(),
  });
  registerKeyLockerTools(s);
  // ADR-014 R3 L3-4 W-4 — the live autofill wiring (S-A dispatch hook + reconcile/idle timers). No-op when
  // kill-switched; returns a teardown the shutdown path clears (timers + event-bus + hooks).
  disposeKeyLockerWiring = registerKeyLockerWiring();

  // Screenshot by-ref resource (always-on: the screenshot tool returns
  // resource_link refs by default, so this read handler must be available).
  registerScreenshotResources(s);

  // Perception resources (opt-in: DESKTOP_TOUCH_PERCEPTION_RESOURCES=1)
  if (process.env.DESKTOP_TOUCH_PERCEPTION_RESOURCES === "1") {
    registerPerceptionResources(s);
  }

  // Anti-Fukuwarai v2: desktop_discover / desktop_act (default-on; kill switch DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1)
  // _desktopV2 is pre-loaded at module init time (top-level await below) so registration
  // is synchronous here — no race window between createMcpServer() and tool availability.
  if (_desktopV2) {
    _desktopV2.registerDesktopTools(s);
  } else {
    // Phase 4 kill-switch V1 fallback (Codex PR #41 round 6 P1×2):
    // when v2 is disabled, re-publish the V1 tools whose capability is
    // ONLY available through the dispatcher path so the operator does not
    // lose function coverage by flipping the kill switch.
    //   - get_windows: enumerate visible windows in z-order. NOT their handles:
    //     the response projects zOrder / title / region / isActive / isMinimized /
    //     isMaximized / isOnCurrentDesktop and drops the hwnd it read
    //     (`window.ts:54-62`), while v2's window meta carries one
    //     (`desktop-register.ts:361`). The earlier wording here said it enumerates
    //     HWNDs and that no other tool exposes hwnd listing; both halves are wrong,
    //     and it is corrected rather than left standing because
    //     `_advice-capability.ts` now encodes the measured reading — there is no
    //     kill-switch provider for naming one window by handle (gate 2, 2026-09-13)
    //   - get_ui_elements: raw UIA tree (screenshot(detail='text') is the
    //     screenshot-time alternative but does not return the unfiltered tree)
    //   - set_element_value: UIA ValuePattern (keyboard(action='type') is
    //     keyboard-driven and does not work for programmatic value set)
    // The other Phase 4 privatizations have non-v2 replacements (desktop_state
    // include* flags / screenshot dispatcher / wait_until) and stay private.
    s.tool(
      "get_windows",
      "[V1 fallback — registered only when DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1] List all visible windows with titles, screen positions, Z-order, active state, and virtual desktop membership. zOrder=0 is frontmost; isActive=true is the keyboard-focused window; isOnCurrentDesktop=false means the window is on another virtual desktop. Use before screenshot to determine whether a specific window needs capturing.",
      getWindowsSchema,
      getWindowsHandler
    );
    s.tool(
      "get_ui_elements",
      "[V1 fallback — registered only when DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1] Inspect the raw UIA element tree of a window — returns names, control types, automationIds, bounding rects, and interaction patterns. When a window is resolved, the read is scoped to its handle so a same-titled sibling cannot answer instead; a deep tree can then come back with truncated:true, meaning the walk ran out of time and the tree is a prefix rather than the window. Prefer screenshot(detail='text') for normal automation; this fallback is here so kill-switch deployments retain access to the unfiltered tree.",
      getUiElementsSchema,
      getUiElementsHandler
    );
    s.tool(
      "set_element_value",
      "[V1 fallback — registered only when DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1] Set the value of a text field or combo box via UIA ValuePattern. The server auto-guards using windowTitle and returns post.perception.status. More reliable than keyboard(action='type') for programmatic form input.",
      setElementValueSchema,
      withRichNarration("set_element_value", setElementValueHandler, UIA_WRITE_NARRATION)
    );
  }

  return s;
}

// ─── Failsafe background monitor (backup for long-running operations) ─────────
// Primary check: per-tool call via the wrapper above.
// Backup: catches cases where a tool is mid-execution (e.g. long PowerShell call).
// ADR-030 Phase 1 (plan §3.3 W5): the tick body lives in
// `utils/failsafe-watcher.ts` (unit-testable factory). The exit gate is the
// ACTIVE tool-call IDS (failsafe-wrap) — NOT `inflightIds`, which counts
// refused calls too (shutdown-grace semantics; see the factory's header).
// `inflightIds` / `shutdownPending` are read lazily via closures — they are
// declared below and only dereferenced when the tick runs.
const failsafeTimer = setInterval(
  createFailsafeWatcherTick({
    checkFailsafe: () => checkFailsafe("watcher"),
    getActiveToolCallIds,
    getTransportInflight: () => inflightIds.size,
    getShutdownPending: () => shutdownPending,
    notify: showBalloonTip,
    logDiagnostic,
    stopTray,
    exit: (code) => process.exit(code),
  }),
  500,
);
failsafeTimer.unref(); // don't keep process alive for this alone

// ─── Graceful shutdown ────────────────────────────────────────────────────────
let httpServerRef: HttpServer | null = null;
let shuttingDown = false;

// Deferred-shutdown state (issue #68): when stdin EOF or stdout EPIPE arrives mid-flight,
// wait for in-flight JSON-RPC responses to drain before exiting so long-running tool calls
// (terminal/wait_until) can deliver their results instead of returning "Connection closed".
// Ids are stored with their original type — JSON-RPC 2.0 allows both string and number ids,
// and a spec-compliant client can legitimately send id=1 and id="1" concurrently. Collapsing
// them into the same string key (e.g. via String()) would undercount and cause early shutdown
// on the first response. JS Set's SameValueZero semantics (1 !== "1") keeps them distinct.
const inflightIds = new Set<string | number>();
let shutdownPending = false;
let shutdownTimer: NodeJS.Timeout | null = null;
/** Teardown for the ADR-014 R3 live wiring (timers + event-bus + dispatch hook + host dispose), set at
 *  registration. Returns a promise the shutdown path AWAITS so the detached key-locker.exe is killed before
 *  process.exit (Codex W-4b). */
let disposeKeyLockerWiring: (() => Promise<void>) | null = null;
const SHUTDOWN_GRACE_MS = 60_000;
/** Public #859: `shutdown()` exits by this deadline even when its awaits never continue. Above the
 *  key locker's slowest legitimate dispose (an in-flight start, 15 s, plus the 0.5 s shutdown race), so
 *  the deadline does not cut a dispose that would have finished and orphan key-locker.exe. */
const SHUTDOWN_HARD_DEADLINE_MS = 20_000;

function shutdown(exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  // Public #859: the `.finally` below is a promise continuation, and a loop of uncaught exceptions on
  // `nextTick` starves every microtask. A timer still fires, so the process ends in bounded time.
  const deadline = armExitDeadline(
    (code) => {
      logDiagnostic({
        kind: "exit",
        trigger: "shutdown deadline",
        exitCode: code,
        inflight: inflightIds.size,
        shutdownPending,
      });
      process.exit(code);
    },
    exitCode,
    SHUTDOWN_HARD_DEADLINE_MS,
  );
  clearShutdownPending();
  if (shutdownTimer) {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
  }
  console.error("[desktop-touch] Shutting down...");
  // ADR-014 R3 L3-4 W-4: the teardown clears the wiring's timers + event-bus + dispatch hook SYNCHRONOUSLY now
  // and returns the host-dispose PROMISE, which we AWAIT in the flush Promise.all below so the detached
  // key-locker.exe is killed before process.exit (Codex W-4b :127).
  const keyLockerWiringTeardown = disposeKeyLockerWiring?.() ?? Promise.resolve();
  disposeKeyLockerWiring = null;
  stopNativeRuntime();
  // ADR-019 Stage 5 sub-plan §6 R2 + ADR-020 SR-4 PR-SR4-2 — release the
  // shared DXGI duplication broker so the GPU session does not leak past
  // process exit. Matches the test-only path in
  // `desktop-register.ts:_resetFacadeForTest`.
  disposeSharedDirtyRectBroker();
  stopTray();
  httpServerRef?.close();
  // ADR-011 Phase B B-3/B-4 follow-up: pending memory store flush を確実に
  // 完了させてから exit。env off / pending なし時は即時 resolve、env on で
  // pending あれば disk write 完了後 exit (data loss 防止)。
  // best-effort: error も resolve、即時 exit を遅延させない。
  // 並列 flush で B-3 / B-4 両 store を 1 度に flush。
  // Issue #365 review R1 P1-1: exitCode は uncaught 経路から 1 を渡す。
  // Promise.all 経由で flush を待つため、uncaught でも store data loss しない。
  Promise.all([
    uiPatternStore.flushImmediateForShutdown(),
    macroOutcomeStore.flushImmediateForShutdown(),
    keyLockerWiringTeardown, // ADR-014 R3 W-4: await the locker host dispose (shutdown frame + kill) before exit
  ])
    .catch(() => {})
    .finally(() => {
      clearTimeout(deadline);
      // In-flight requests clean up their own server/transport instances via res.on("close").
      process.exit(exitCode);
    });
}

// Issue #68: defer shutdown until in-flight tool calls drain. Used by stdin EOF /
// stdout EPIPE only; explicit signals (SIGINT/SIGTERM/disconnect) still shutdown immediately.
function requestShutdown(reason: string): void {
  if (shuttingDown || shutdownPending) return;
  if (inflightIds.size === 0) {
    console.error(`[desktop-touch] ${reason} — shutting down.`);
    logDiagnostic({
      kind: "exit",
      trigger: reason,
      exitCode: 0,
      inflight: 0,
      shutdownPending: false,
    });
    shutdown();
    return;
  }
  shutdownPending = true;
  setShutdownPending(SHUTDOWN_GRACE_MS);
  console.error(
    `[desktop-touch] ${reason} — deferring shutdown for ${inflightIds.size} in-flight request(s) (grace ${SHUTDOWN_GRACE_MS}ms).`
  );
  // Note: do NOT unref() the timer. We want the safety timeout to keep the
  // event loop alive so that — even if every other handle disappears — we still
  // hit the explicit "forcing shutdown" path (with stopNativeRuntime/stopTray)
  // instead of a silent natural exit that leaves tray icons / native runtime behind.
  shutdownTimer = setTimeout(() => {
    console.error(
      `[desktop-touch] in-flight requests still pending after ${SHUTDOWN_GRACE_MS}ms — forcing shutdown.`
    );
    logDiagnostic({
      kind: "exit",
      trigger: `${reason} (grace expired)`,
      exitCode: 0,
      inflight: inflightIds.size,
      shutdownPending: true,
    });
    shutdown();
  }, SHUTDOWN_GRACE_MS);
}

function maybeFinishShutdown(): void {
  if (shutdownPending && !shuttingDown && inflightIds.size === 0) {
    // Defer one tick so the response just written via transport.send has a
    // chance to flush from Node's writable-stream buffer to the OS pipe before
    // process.exit() drops the buffer.
    setImmediate(() => {
      if (shuttingDown) return;
      console.error("[desktop-touch] in-flight requests drained — shutting down.");
      logDiagnostic({
        kind: "exit",
        trigger: "inflight drained after grace",
        exitCode: 0,
        inflight: 0,
        shutdownPending: true,
      });
      shutdown();
    });
  }
}

function shutdownFromSignal(trigger: string): void {
  if (!shuttingDown) {
    logDiagnostic({
      kind: "exit",
      trigger,
      exitCode: 0,
      inflight: inflightIds.size,
      shutdownPending,
    });
  }
  shutdown();
}

process.on("SIGINT", () => shutdownFromSignal("SIGINT"));
process.on("SIGTERM", () => shutdownFromSignal("SIGTERM"));
process.on("disconnect", () => shutdownFromSignal("disconnect"));

// Issue #365: uncaught exceptions and unhandled promise rejections terminate
// the Node process with no Application Event Log crash entry (treated as a
// normal exit). Without these handlers the only signal was a stderr warning
// nobody captured. Log + shutdown(1) so post-hoc grep can identify the trigger
// AND so Phase B B-3/B-4 store flush (uiPatternStore / macroOutcomeStore) is
// not skipped — calling shutdown() routes through the existing Promise.all
// flush gate before process.exit. (Review R1 P1-1.)
/** Public #859: set by the first uncaught error and never cleared; the server is shutting down. */
let handledUncaught = false;

function handleUncaught(
  type: "uncaughtException" | "unhandledRejection",
  err: Error,
): void {
  // Public #859: once. A broken stderr turned every report below into the next uncaught exception,
  // about 2,500 records a second for as long as the process lived. A guard reset at the end would not
  // help: the loop re-enters on a later tick. After the first, shutdown is already on its way.
  if (handledUncaught) return;
  handledUncaught = true;
  if (isBrokenStreamError(err)) silenceConsole();
  // Codex R1 P2-1: preserve Node's default crash visibility on stderr in case
  // the diagnostic log is disabled / unwritable / the user only has stderr
  // capture configured. Best-effort; the try/catch cannot catch a failed write to
  // a pipe (that error arrives later, on a tick), which is why the line above and
  // the stderr listener below exist.
  try {
    console.error(`[desktop-touch] ${type}:`, err.stack ?? err.message ?? String(err));
  } catch {
    // ignore
  }
  // shutdown() guards re-entry internally via the `shuttingDown` flag, so we
  // can safely call it from here even if a previous handler already invoked it.
  logDiagnostic({
    kind: "uncaught",
    type,
    name: err.name,
    msg: err.message,
    stack: err.stack,
  });
  logDiagnostic({
    kind: "exit",
    trigger: type,
    exitCode: 1,
    inflight: inflightIds.size,
    shutdownPending,
  });
  shutdown(1);
}

// Public #859: stderr's reader is gone (the client closed, or the launcher above us was killed). Without
// a listener the stream error becomes an uncaught exception, and reporting it writes to stderr again.
// Stop writing to it (watchBrokenStream silences the console) and shut down the way a broken stdout
// does: through requestShutdown, which still waits for in-flight calls. A client can close stderr
// and stdin while it reads stdout for answers (codex on #863), so a broken stderr alone is no reason
// to drop them.
watchBrokenStream(process.stderr, (err) => {
  requestShutdown(`stderr broken pipe (${err.code ?? "error"}) — parent exited`);
});

process.on("uncaughtException", (value: unknown) => {
  handleUncaught("uncaughtException", normalizeThrown(value));
});
process.on("unhandledRejection", (reason: unknown) => {
  handleUncaught("unhandledRejection", normalizeThrown(reason));
});

// Start the passive self-CPU watchdog. Returns null when disabled via env;
// the assignment keeps the handle so test harnesses can stop it. Handle is
// otherwise unused — the watchdog's setInterval is unref'd so it does not
// keep the event loop alive.
// Review R1 P2-4: skip when --help is requested so the help path doesn't
// allocate a setInterval / create the logs directory for a one-shot CLI use.
const _helpRequested =
  process.argv.includes("--help") || process.argv.includes("-h");
const _cpuWatchdog = _helpRequested ? null : startCpuWatchdog();
void _cpuWatchdog;

// Issue #365 Phase 3: start the perception idle-dormancy watcher. Once started,
// it checks every 10s whether `lastRpc` has aged past
// DESKTOP_TOUCH_PERCEPTION_IDLE_MS (default 60_000) with no in-flight work; if
// so, the WinEvent sidecar + 50ms drain timer + reconciler are stopped to free
// CPU while the LLM is silent. The wake path in `transport.onmessage` above
// calls `wakePerceptionRuntime()` on the next incoming RPC.
const _dormancyWatcher = _helpRequested
  ? null
  : startPerceptionDormancyWatcher(getLastRpcReceivedAtMs, getInflightCount);
void _dormancyWatcher;

// ─── Parse CLI flags ──────────────────────────────────────────────────────────
const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  // CLI usage on stdout — process.exit(0) below, so MCP JSON-RPC never starts.
  // eslint-disable-next-line no-console
  console.log(`desktop-touch-mcp v${SERVER_VERSION}

Usage: desktop-touch-mcp [options]

Options:
  --http          Use Streamable HTTP transport (default: stdio)
  --port <port>   HTTP port (default: 23847, requires --http)
  -h, --help      Show this help message

HTTP endpoint: http://127.0.0.1:<port>/mcp
Health check:  http://127.0.0.1:<port>/health`);
  process.exit(0);
}

const useHttp = args.includes("--http");
const portIndex = args.indexOf("--port");
const httpPort = portIndex !== -1 && args[portIndex + 1] ? parseInt(args[portIndex + 1], 10) : 23847;
const httpUrl = useHttp ? `http://127.0.0.1:${httpPort}/mcp` : undefined;

// ─── Log auto-guard startup status ───────────────────────────────────────────
logAutoGuardStartup();

// ─── ADR-035 Phase C-0: one-shot process-topology snapshot ───────────────────
// Measurement only (diagnostic log, no behaviour): what `GetConsoleWindow()`
// returns here, whether this process owns its own console host, and the launch
// chain above it. Placed after the `--help` exit above so a one-shot CLI use
// does not pay for a process snapshot, and before the transport connects so it
// precedes every tool call in the log.
logTopologySnapshot();

// ─── ADR-011 Phase B B-3/B-4 follow-up: load memory stores from disk ─────────
// env `DESKTOP_TOUCH_MEMORY_PERSIST=1` 時のみ disk から復元、disabled / file
// 不在 / corruption 時は no-op (initial 状態で起動)。await で server.connect
// 前に確実に load 完了させ、初回 query で stale empty store が返らないように。
// 並列 await で B-3 (semantic) / B-4 (procedural) 両 store を 1 度に load。
await Promise.all([
  uiPatternStore.loadFromDisk(),
  macroOutcomeStore.loadFromDisk(),
]);

// ─── Start tray icon ─────────────────────────────────────────────────────────
const trayOptions: TrayOptions = {
  httpUrl,
  icoPath: icoOk,
  version: SERVER_VERSION,
  onExitRequested: shutdown,
};
startTray(trayOptions);

// ─── Connect MCP transport ───────────────────────────────────────────────────
if (useHttp) {
  // Stateless mode: each HTTP request gets its own McpServer + Transport instance.
  // This is required by the MCP SDK — server.connect() can only be called once per
  // McpServer instance, so we must create fresh instances per request.
  const httpServer = createServer(async (req, res) => {
    // DNS rebinding protection
    const host = req.headers.host ?? "";
    if (!host.startsWith("127.0.0.1:") && !host.startsWith("localhost:")
        && host !== "127.0.0.1" && host !== "localhost") {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    // CORS — only echo Origin for localhost requests. The DNS rebinding check
    // above bounds Host to localhost; the Origin check here bounds the
    // BROWSER side: a malicious cross-origin tab can still reach the server
    // via the user's loopback, but without a matching Allow-Origin the
    // browser will not expose the response to JS — preventing a tab on
    // evil.com from exfiltrating the MCP surface.
    const origin = req.headers.origin;
    if (typeof origin === "string" && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, mcp-session-id, MCP-Protocol-Version");
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.url?.startsWith("/mcp")) {
      // Review R1 P2-1: HTTP path also needs to update lastRpc + wake the
      // perception runtime, otherwise dormancy will keep the sidecar asleep
      // forever for HTTP clients (lastRpc never advances). Stamp the activity
      // before handleRequest dispatches to the MCP server. Method is unknown
      // at this layer (handleRequest parses the body), so we use a generic
      // label.
      recordRpcReceived("http");
      wakePerceptionRuntime();
      // internal #227: JSON-response mode has no stream to carry a question to the client.
      const reqServer = createMcpServer({ canAsk: false });
      // Stateless mode (`sessionIdGenerator: undefined`):
      // per-request McpServer 構造 (上の comment 参照) と SDK の stateful 設計
      // (sessionIdGenerator が UUID 発行する mode) は両立不能 — stateful mode は
      // persistent McpServer を要求するが、本 server は request ごとに
      // createMcpServer/connect する per-request 構造。
      //
      // ADR-011 A-2 land (PR #158) で session_id source を `extra.sessionId` から
      // ALS 経由で取得する wrapper wire は完成済、ただし本 production HTTP 経路は
      // 現状 dormant (全 client が共有 "default" session に fallback、
      // benchmark `benches/a2_http_multisession_isolation.mjs` で実証)。
      //
      // 真の per-session causal isolation を有効化するには (a) HTTP server を
      // persistent McpServer + session middleware に再設計、または (b) MCP SDK
      // の stateless + session_id 同居 mode を待つ — どちらも別 ADR / 別 PR で扱う。
      // 本 server は backward compat 維持で stateless 固定。
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      // Clean up when the HTTP response closes.
      res.on("close", () => {
        transport.close().catch(() => {});
        reqServer.close().catch(() => {});
      });
      try {
        await reqServer.connect(transport);
        await transport.handleRequest(req, res);
      } catch (err) {
        console.error("[desktop-touch] handleRequest error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      }
    } else if (req.url === "/health" || req.url === "/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", name: "desktop-touch-mcp", version: SERVER_VERSION }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  httpServerRef = httpServer;
  httpServer.listen(httpPort, "127.0.0.1", () => {
    console.error(`[desktop-touch] MCP server running (http) on ${httpUrl}`);
  });
} else {
  const server = createMcpServer({ canAsk: true });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Issue #68: track in-flight JSON-RPC requests at the transport layer so that
  // stdin EOF / stdout EPIPE can defer shutdown until responses drain. We wrap
  // transport.onmessage (assigned by server.connect) and transport.send to ++/--
  // a shared id set. Notifications (no id) and responses received from peer
  // (we never act as MCP client here) are ignored.
  // Variadic rest-spread so SDK options/extra args (relatedRequestId, resumptionToken,
  // MessageExtraInfo, etc.) pass through transparently — the StdioServerTransport class
  // currently has 1-arg signatures, but the Transport interface and Protocol callers
  // pass options. Cast through `Function` so we don't fight the narrower class types.
  const origOnmessage = transport.onmessage as
    | ((msg: unknown, ...rest: unknown[]) => void)
    | undefined;
  const origSend = transport.send.bind(transport) as (
    msg: unknown,
    ...rest: unknown[]
  ) => Promise<void>;

  transport.onmessage = ((msg: unknown, ...rest: unknown[]) => {
    const m = msg as { id?: string | number; method?: string };
    const isRequest = !!m && m.id !== undefined && typeof m.method === "string";
    const id = isRequest ? (m.id as string | number) : undefined;
    if (isRequest) {
      recordRpcReceived(m.method as string);
      // Issue #365 Phase 3: wake the perception runtime if it is sleeping
      // due to idle dormancy. No-op when already awake; cheap (one boolean
      // check) on the hot path of every RPC.
      wakePerceptionRuntime();
    }
    if (id !== undefined) {
      inflightIds.add(id);
      setInflightCount(inflightIds.size);
    }
    try {
      origOnmessage?.(msg, ...rest);
    } catch (err) {
      if (id !== undefined) {
        inflightIds.delete(id);
        setInflightCount(inflightIds.size);
        maybeFinishShutdown();
      }
      throw err;
    }
  }) as typeof transport.onmessage;

  transport.send = (async (msg: unknown, ...rest: unknown[]) => {
    try {
      return await origSend(msg, ...rest);
    } finally {
      const m = msg as { id?: string | number; method?: string };
      if (m && m.id !== undefined && m.method === undefined) {
        inflightIds.delete(m.id);
        setInflightCount(inflightIds.size);
        maybeFinishShutdown();
      }
    }
  }) as typeof transport.send;

  // Detect parent process exit: stdin EOF when the client's write-end closes.
  // The MCP SDK only listens for 'data' and 'error', not 'end'.
  process.stdin.on("end", () => {
    requestShutdown("stdin closed — parent exited");
  });

  // Fallback: catch broken-pipe when writing responses after parent exits.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
      requestShutdown("stdout broken pipe — parent exited");
    }
  });

  console.error("[desktop-touch] MCP server running (stdio)");
}

// Auto-dock CLI window if DESKTOP_TOUCH_DOCK_TITLE is set (opt-in).
// Detached so a missing window or poll timeout doesn't delay server readiness.
void autoDockFromEnv().catch((err) => {
  console.error("[desktop-touch] auto-dock error:", err);
});

