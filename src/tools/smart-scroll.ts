import { z } from "zod";
import { mouse } from "../engine/nutjs.js";
import {
  evaluateInTab,
  getScrollAncestorsCdp,
  setScrollPositionCdp,
  clearCoverBandCdp,
  findHiddenScrollersCdp,
  scrollVirtualListCdp,
  resolveTabId,
} from "../engine/cdp-bridge.js";
import {
  getScrollAncestors,
  scrollByPercent,
  scrollElementIntoView,
} from "../engine/uia-bridge.js";
import { readScrollInfo, enumWindowsInZOrder } from "../engine/win32.js";
import { offDesktopFailure } from "./_off-desktop.js";
import { bringForward } from "./_bring-forward.js";
import { blockedByDialogFailure } from "./_blocked-by-dialog.js";
import { logResolve, logDispatchSink } from "./_resolve-log.js";
import {
  dHashFromRaw,
  hammingDistance,
  extractStripRaw,
  detectScrollThumbFromStrip,
} from "../engine/image.js";
import { captureWindowRawAndHash, getCachedRaw } from "../engine/layer-buffer.js";
import { getCdpPort } from "../utils/desktop-config.js";
import { ok } from "./_types.js";
import { jsLiteral } from "../utils/js-literal.js";
import type { ToolResult } from "./_types.js";
import { failWith, failArgs, failCode, getSuggestsForCode } from "./_errors.js";
import { coercedBooleanWithDefault } from "./_coerce.js";
import { WHEEL_DELTA_PER_NOTCH } from "./_input-pipeline.js";

const _defaultPort = getCdpPort();

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/** Wheel notches that move roughly one viewport on a typical page. */
const SCROLL_TICKS_PER_PAGE = 6;
const HASH_MOVE_THRESHOLD = 5; // Hamming distance below which we consider scroll a no-op

// ─────────────────────────────────────────────────────────────────────────────
// Schema
// ─────────────────────────────────────────────────────────────────────────────

export const smartScrollSchema = {
  target: z.string().min(1).describe(
    "CSS selector (Chrome/Edge) or partial UIA name (native apps). " +
    "For CDP path, must be a valid CSS selector (starts with #, ., tag, or [ ). " +
    "For UIA path, a partial name match against element Name property."
  ),
  windowTitle: z.string().optional().describe(
    "Partial window title. Required for UIA and image paths. For CDP path, optional."
  ),
  tabId: z.string().optional().describe("CDP tab ID (Chrome path only). Omit for first page tab."),
  port: z.coerce.number().int().min(1).max(65535).default(_defaultPort).describe(
    `CDP port (default ${_defaultPort})`
  ),
  strategy: z.enum(["auto", "cdp", "uia", "image"]).default("auto").describe(
    "auto (default): try CDP → UIA → image in order. cdp: Chrome/Edge only. uia: native Windows UIA. image: image + Win32 binary-search."
  ),
  direction: z.enum(["into-view", "up", "down", "left", "right"]).default("into-view").describe(
    "Scroll direction. into-view: scroll until target element is visible (default). Other values scroll unconditionally."
  ),
  inline: z.enum(["start", "center", "end", "nearest"]).default("center").describe(
    "Vertical alignment after scroll (CDP path). Default: center."
  ),
  maxDepth: z.number().int().min(1).max(10).default(3).describe(
    "Max number of ancestor scroll containers to walk. Default 3."
  ),
  retryCount: z.number().int().min(1).max(4).default(3).describe(
    "Max scroll attempts (image path binary-search). Default 3, cap 4."
  ),
  verifyWithHash: coercedBooleanWithDefault(false).describe(
    "Verify scroll effectiveness via perceptual hash comparison. Automatically enabled for image path."
  ),
  virtualIndex: z.number().int().min(0).optional().describe(
    "Target row index in a virtualised list (0-based). Enables direct TanStack/data-index seeking."
  ),
  virtualTotal: z.number().int().min(1).optional().describe(
    "Total row count in a virtualised list. Required when virtualIndex is set."
  ),
  expandHidden: coercedBooleanWithDefault(false).describe(
    "Scroll even when an overflow:hidden box, or a page locked by html/body overflow:hidden (an open dialog does this), would have to move to show the target (refused by default: a person cannot scroll it). The page's CSS is not changed."
  ),
  hint: z.enum(["above", "below", "left", "right"]).optional().describe(
    "Scroll direction hint for binary-search (image path). Seeds lo/hi bounds to reduce attempts."
  ),
};

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function isSelectorLike(target: string): boolean {
  return /^[#.[a-zA-Z]/.test(target.trim());
}

/**
 * internal #433 — the scroll offsets of every box that holds the target (its composed ancestors, across shadow roots
 * and slots), followed by the window's. `scrolled` compares a read before the scrolls with one after them: the CDP road
 * used to answer scrolled:true whatever moved, and win2 measured it saying so when nothing on the page had moved (a
 * target in an overflow:clip box, position:fixed outside the window, a transform). Null when the target is not found or
 * the read fails.
 */
const isRootTarget = (t: string) => t === "body" || t === "html";

async function readHolderOffsets(target: string, tab: string, port: number): Promise<number[] | null> {
  return (await readHolderState(target, tab, port))?.offsets ?? null;
}

/**
 * internal #437 — the same read, with which of those offsets a person could not move: an axis of a box set to
 * overflow:hidden, and the window's when html's or body's overflow locks it. `names[i]` names the box of offsets[2i],
 * offsets[2i+1] ('window' for the last pair).
 */
async function readHolderState(target: string, tab: string, port: number): Promise<{ offsets: number[]; locked: boolean[]; names: string[] } | null> {
  const expr = `
(function() {
  const sel = ${jsLiteral(target)};
  const isRoot = sel === 'body' || sel === 'html';
  const el = isRoot ? (document.scrollingElement || document.documentElement) : document.querySelector(sel);
  if (!el) return null;
  // Read through the prototypes' own getters, and the walk capped: a form whose control is named parentNode,
  // assignedSlot or scrollTop shadows the form's own, and a walk by the page's properties could loop forever (as the
  // ancestor walk did, /code-review on #1020).
  const get = function(proto, name) { return Object.getOwnPropertyDescriptor(proto, name).get; };
  const pn = get(Node.prototype, 'parentNode'), slot = get(Element.prototype, 'assignedSlot');
  const host = get(ShadowRoot.prototype, 'host');
  const top = get(Element.prototype, 'scrollTop'), left = get(Element.prototype, 'scrollLeft');
  const tag = get(Element.prototype, 'tagName'), idOf = get(Element.prototype, 'id');
  const offsets = [], locked = [], names = [];
  const html = document.documentElement, body = document.body;
  const vis = function(cs) { return cs.overflowX === 'visible' && cs.overflowY === 'visible'; };
  const hs = getComputedStyle(html), bs = body ? getComputedStyle(body) : hs;
  const win = vis(hs) ? bs : hs, lock = function(v) { return v === 'hidden' || v === 'clip'; };
  for (let n = el, steps = 0; n && steps < 10000; steps++) {
    if (n instanceof Element) {
      const cs = getComputedStyle(n);
      offsets.push(top.call(n), left.call(n));
      // html and body hand their overflow to the window (read below), except body as its own scroll box.
      const own = n !== html && (n !== body || (!vis(hs) && !vis(bs) && document.scrollingElement !== body));
      locked.push(own && cs.overflowY === 'hidden', own && cs.overflowX === 'hidden');
      const id = idOf.call(n);
      names.push(n === body ? 'body' : n === html ? 'html' : tag.call(n).toLowerCase() + (id ? '#' + id : ''));
      n = slot.call(n) || pn.call(n);
    } else if (n instanceof ShadowRoot) {
      n = host.call(n);
    } else {
      n = null;
    }
  }
  offsets.push(window.scrollY, window.scrollX);
  locked.push(lock(win.overflowY), lock(win.overflowX));
  names.push('window');
  return { offsets: offsets, locked: locked, names: names };
})()`;
  try {
    const r = await evaluateInTab(expr, tab, port) as { offsets: unknown[]; locked: unknown[]; names: unknown[] } | null;
    if (!r || !Array.isArray(r.offsets) || !r.offsets.every((v) => typeof v === "number")) return null;
    if (!Array.isArray(r.locked) || r.locked.length !== r.offsets.length || !Array.isArray(r.names)) return null;
    return r as { offsets: number[]; locked: boolean[]; names: string[] };
  } catch {
    return null;
  }
}

/** Put every box that holds the target, and the window, back where `offsets` says (a read of readHolderState). */
async function putHoldersBack(target: string, offsets: number[], tab: string, port: number): Promise<boolean> {
  const expr = `
(function() {
  const sel = ${jsLiteral(target)}, want = ${jsLiteral(offsets)};
  const el = document.querySelector(sel);
  if (!el) return false;
  const d = function(proto, name) { return Object.getOwnPropertyDescriptor(proto, name); };
  const pn = d(Node.prototype, 'parentNode').get, slot = d(Element.prototype, 'assignedSlot').get;
  const host = d(ShadowRoot.prototype, 'host').get;
  const setTop = d(Element.prototype, 'scrollTop').set, setLeft = d(Element.prototype, 'scrollLeft').set;
  const chain = [];
  for (let n = el, steps = 0; n && steps < 10000; steps++) {
    if (n instanceof Element) { chain.push(n); n = slot.call(n) || pn.call(n); }
    else if (n instanceof ShadowRoot) n = host.call(n);
    else n = null;
  }
  if (chain.length * 2 + 2 !== want.length) return false;
  // Inner boxes first, then the window: the read was taken in this order.
  chain.forEach(function(n, i) { setTop.call(n, want[2 * i]); setLeft.call(n, want[2 * i + 1]); });
  window.scrollTo({ top: want[want.length - 2], left: want[want.length - 1], behavior: 'instant' });
  return true;
})()`;
  try { return (await evaluateInTab(expr, tab, port)) === true; } catch { return false; }
}

/**
 * Whether anything moved between two reads of `readHolderOffsets`. Undefined when that cannot be told: a read failed,
 * or the page re-rendered the target into another chain of boxes between them.
 */
function holdersMoved(before: number[] | null, after: number[] | null): boolean | undefined {
  if (before === null || after === null || before.length !== after.length) return undefined;
  // scrollTop is fractional on a scaled display or a zoomed page: a 0.8px move is a move (/code-review).
  return before.some((v, i) => Math.abs(v - after[i]!) > 0.01);
}

// ─────────────────────────────────────────────────────────────────────────────
// CDP path
// ─────────────────────────────────────────────────────────────────────────────

async function tryCdp(params: {
  target: string;
  tabId?: string;
  port: number;
  inline: "start" | "center" | "end" | "nearest";
  maxDepth: number;
  verifyWithHash: boolean;
  virtualIndex?: number;
  virtualTotal?: number;
  expandHidden: boolean;
}): Promise<ToolResult | null> {
  const { target, tabId, port, inline, maxDepth, verifyWithHash, virtualIndex, virtualTotal, expandHidden } = params;
  const warnings: string[] = [];

  try {
    // The tab is chosen once (internal #423). With no tabId each of the steps below resolved the default page tab
    // again, so a tab brought to the front mid-call took the later steps: the layer scrolls, scrollIntoView, the
    // sticky-header shift and the final read could run in another tab than the one whose ancestors were walked. A
    // tab that cannot be resolved fails this path at once, for the caller to try the next strategy.
    const tab = tabId ?? await resolveTabId(null, port);
    // Ancestor walk. Nothing is marked: expandHidden changes no CSS (below).
    const { ancestors, warnings: ancWarn } = await getScrollAncestorsCdp(target, tab, port, maxDepth);
    warnings.push(...ancWarn);

    // Overflow:hidden check (internal #437): refused only when a hidden box, body or the locked window would have to
    // scroll to show the target. A box that holds it without clipping it (news.ycombinator.com's td.title) is not in
    // the way; a page locked by html's or body's overflow:hidden is, though the ancestor walk above skips body and html.
    // The answer says which box, and what the caller can do next.
    // A read that fails does not let the scroll through unwatched: the net after the scroll reads the same boxes, and
    // when that read fails too the call is refused here.
    let hidden: Awaited<ReturnType<typeof findHiddenScrollersCdp>>;
    try {
      hidden = await findHiddenScrollersCdp(target, tab, port, inline);
    } catch (err) {
      if (await readHolderState(target, tab, port) === null) {
        return failWith(`Could not read the boxes that hold the target, so whether a hidden one is in the way is unknown: ${String(err)}`,
          "scroll(action='smart')", { target });
      }
      hidden = { blocking: [], showing: [] };
      warnings.push(`The overflow:hidden check could not be read before the scroll (${String(err)}); the scroll was watched for a hidden box moving instead`);
    }
    const inTheWay = hidden.blocking[0];
    if (inTheWay && !expandHidden) {
      const lockedPage = inTheWay.kind === "page" && inTheWay.axis !== "x";
      const part = inTheWay.shown === "part";
      const where = part ? "only part of the target is shown" : "the target is outside its view";
      return failCode(
        "OverflowHiddenAncestor",
        lockedPage
          ? `The page cannot scroll ('${inTheWay.box}' has overflow:${inTheWay.value ?? "hidden"}), and ${part ? "only part of the target is in the window" : "the target is outside the window"}. A person could not scroll to it either.`
          : inTheWay.kind === "page"
            ? `The page cannot scroll sideways ('${inTheWay.box}' has overflow-x:hidden), and ${part ? "only part of the target is in the window" : "the target is off to the side"}. A person could not scroll to it either.`
            : inTheWay.kind === "body"
              ? `'body' has overflow:hidden and is the box that scrolls this page; it would have to scroll to show the target (${where}). A person could not scroll it.`
              : `'${inTheWay.box}' has overflow:hidden and would have to scroll to show the target (${where}). A person could not scroll it.`,
        {
          suggest: lockedPage
            ? [
                "An open dialog, menu or drawer often locks the page like this: if one is open, close it first, then scroll again",
                "Pass expandHidden:true to scroll the page anyway (the page's CSS is not changed)",
              ]
            : [
                "Use the page's own control that brings it into view (a next or expand button, a tab), then scroll again",
                `Or pass expandHidden:true to scroll inside '${inTheWay.box}' anyway (the page's CSS is not changed)`,
              ],
          context: { target, expandHidden, box: inTheWay.box, boxKind: inTheWay.kind, axis: inTheWay.axis, shown: inTheWay.shown },
        },
      );
    }

    // expandHidden is a permission to scroll inside an overflow:hidden ancestor, not a CSS change: an
    // overflow:hidden box is a scroll container, and scrollIntoView (below) scrolls it as it does an auto one.
    // The page's CSS is left as it is. It used to be unlocked to overflow:auto and put back in the same call,
    // before any scroll, so the unlock did nothing while the answer said "unlocked — call smart_scroll again to
    // restore", and the put-back wrote overflow:hidden inline whatever the element had (internal #423). Opening it
    // for the scroll instead was worse (/code-review): an inline overflow-y or !important came back wrong,
    // Windows' classic scrollbars rewrapped the layout the answer was read in, and two calls in one tab undid
    // each other's changes.
    if (expandHidden && hidden.blocking.length > 0) {
      // Said as the permission it is, not as a scroll done: nothing here measures whether the hidden box moved (a
      // box of height 0 does not), and the virtual-list road does not run scrollIntoView (/code-review).
      const names = hidden.blocking.map((h) => `'${h.box}'`).join(", ");
      warnings.push(`expandHidden: scrolling allowed inside overflow:hidden ancestor(s) ${names}; the page's CSS is not changed`);
    }
    // A hidden box that already shows all of the target would still be moved by a centring scrollIntoView. Without
    // expandHidden the scroll below asks for 'nearest' instead, which leaves a box alone when it shows the target.
    // Only a box with room on y: block is the vertical alignment, and inline is 'nearest' already (/code-review).
    const block = !expandHidden && hidden.showing.some((h) => h.roomY) ? "nearest" : inline;
    if (block !== inline) {
      const shower = hidden.showing.find((h) => h.roomY)!;
      warnings.push(`Aligned 'nearest' instead of '${inline}': '${shower.box}' has overflow:hidden and already shows the target, and a '${inline}' scroll would have moved it`);
    }

    // Read before anything below scrolls: `scrolled` in the answer compares it with a read after (internal #433).
    const stateBefore = await readHolderState(target, tab, port);
    const offsetsBefore = stateBefore?.offsets ?? null;

    // Virtual list
    const virtualAncestors = ancestors.filter(a => a.isVirtualized);
    if (virtualAncestors.length > 0 && virtualIndex !== undefined && virtualTotal !== undefined) {
      const vResult = await scrollVirtualListCdp(
        virtualAncestors[0]!.cssSelectorPath, virtualIndex, virtualTotal, tab, port
      );
      warnings.push(...(vResult.warnings ?? []));
      if (!vResult.ok) {
        return failWith("VirtualScrollExhausted: " + (vResult.warnings[0] ?? "bisect failed"), "scroll(action='smart')", { target });
      }
    } else {
      // Layer-by-layer: outer → inner ancestors, then final scrollIntoView
      // An axis set to overflow:hidden is not scrolled here without expandHidden, though its other axis is auto (#437).
      for (const ancestor of ancestors.filter(a => !a.isHidden && (expandHidden || a.overflowY !== "hidden"))) {
        // Calculate desired scrollTop so the element ends up at `inline` position
        const targetScrollTop = Math.max(0, ancestor.scrollTop + (ancestor.scrollHeight - ancestor.clientHeight) * 0.5);
        await setScrollPositionCdp(ancestor.cssSelectorPath, targetScrollTop, ancestor.scrollLeft, tab, port);
      }
      // Final scrollIntoView.
      //
      // ADR-018 Phase 3 / §5 R3 — `target='body'` / `target='html'` regression
      // fix: `document.querySelector('body').scrollIntoView({block:'instant'})`
      // is interpreted by Chromium as "snap viewport to the body's top edge",
      // which resets `scrollTop` to 0 even when the page was scrolled.
      // ADR §1.1 symptom 4 reported this as a silent reverse-direction scroll.
      // Use the two-step `document.scrollingElement || document.documentElement`
      // query for the document root and skip `scrollIntoView` — the root is in
      // view by definition; reading its bounding rect is sufficient for the
      // viewportTop/Bottom response. Non-root selectors keep the existing
      // `scrollIntoView({behavior:'instant'})` path unchanged.
      const scrollExpr = `
(function() {
  const target = ${JSON.stringify(target)};
  const isRoot = target === 'body' || target === 'html';
  const el = isRoot
    ? (document.scrollingElement || document.documentElement)
    : document.querySelector(target);
  if (!el) return { ok: false, error: isRoot ? 'No scrolling element' : 'Element not found' };
  if (!isRoot) {
    el.scrollIntoView({ block: ${JSON.stringify(block)}, inline: 'nearest', behavior: 'instant' });
  }
  const r = el.getBoundingClientRect();
  return { ok: true, viewportTop: Math.round(r.top), viewportBottom: Math.round(r.bottom) };
})()`;
      const svResult = await evaluateInTab(scrollExpr, tab, port) as {
        ok: boolean; error?: string; viewportTop?: number; viewportBottom?: number;
      };
      if (!svResult.ok) {
        return failWith(svResult.error ?? "scrollIntoView failed", "scroll(action='smart')", { target });
      }
    }

    // internal #437 — the net under the check above. That check foresees where the scrolls put the target; this one
    // reads whether they moved a box a person could not scroll (an axis set to overflow:hidden, a locked window). When
    // they did without expandHidden, everything is put back and the call is refused like the check would have: the
    // foresight misses what scrollIntoView decides itself (an auto box's end of room, a slot's boxes in a shadow tree).
    if (!expandHidden && stateBefore !== null && !isRootTarget(target)) {
      const mid = await readHolderState(target, tab, port);
      if (mid !== null && mid.offsets.length === stateBefore.offsets.length) {
        const movedLocked = stateBefore.offsets.flatMap((v, i) =>
          stateBefore.locked[i] && Math.abs(v - mid.offsets[i]!) > 0.01 ? [stateBefore.names[Math.floor(i / 2)]!] : []);
        if (movedLocked.length > 0) {
          const back = await putHoldersBack(target, stateBefore.offsets, tab, port);
          const box = movedLocked[0]!;
          const page = box === "window";
          return failCode(
            "OverflowHiddenAncestor",
            page
              ? `The page cannot scroll (html or body has overflow:hidden), and the scroll to show the target would have moved it. ${back ? "It was put back." : "It could not be put back."} A person could not scroll to it either.`
              : `'${box}' has overflow:hidden, and the scroll to show the target would have moved it. ${back ? "It was put back." : "It could not be put back."} A person could not scroll it.`,
            {
              suggest: page
                ? [
                    "An open dialog, menu or drawer often locks the page like this: if one is open, close it first, then scroll again",
                    "Pass expandHidden:true to scroll the page anyway (the page's CSS is not changed)",
                  ]
                : [
                    "Use the page's own control that brings it into view (a next or expand button, a tab), then scroll again",
                    `Or pass expandHidden:true to scroll inside '${box}' anyway (the page's CSS is not changed)`,
                  ],
              context: { target, expandHidden, box: page ? "window" : box, boxKind: page ? "page" : "box", putBack: back },
            },
          );
        }
      }
    }

    // internal #436 — a fixed or sticky band at the window's edge (a site's top bar, a cookie banner) covering the
    // target's edge: scroll the target's nearest scroller with room just far enough to clear it, and say what moved.
    const band = await clearCoverBandCdp(target, tab, port, expandHidden);
    let occludedBy: {
      header: true; side?: "top" | "bottom"; by?: string; box?: string; movedPx?: number; stillCovered?: boolean;
      nowCovered?: "top" | "bottom"; nowCoveredBy?: string;
    } | undefined;
    if (band.covered) {
      occludedBy = {
        header: true, side: band.side, by: band.cover,
        ...(band.box !== undefined && { box: band.box, movedPx: band.movedPx }), stillCovered: band.stillCovered === true,
        ...(band.nowCovered !== undefined && { nowCovered: band.nowCovered, nowCoveredBy: band.nowCoveredBy }),
      };
      const by = `a ${band.side} band '${band.cover}'`;
      const moved = band.movedPx ?? 0;
      if (band.box === undefined) {
        warnings.push(`The target's ${band.side} edge is under ${by}, and no box around it could scroll to clear it`);
      } else if (moved === 0) {
        // The box had room, and the page put it back (scroll-snap, a scroll handler) (/code-review).
        warnings.push(`The target's ${band.side} edge is under ${by}: '${band.box}' was scrolled to clear it, and did not move`);
      } else {
        warnings.push(`The target's ${band.side} edge was under ${by}: scrolled '${band.box}' ${moved}px to clear it`);
        if (band.nowCovered !== undefined) {
          warnings.push(`That scroll put the target's ${band.nowCovered} edge under a ${band.nowCovered} band '${band.nowCoveredBy}'`);
        } else if (band.stillCovered) {
          warnings.push(`The target's ${band.side} edge is still under ${by} after that scroll`);
        }
      }
    }

    // Hash verification: before the final read, so a TargetClipped answer carries the note as the success answer does.
    if (verifyWithHash) {
      // We can't easily do pre/post hash without a before-capture, so mark as assumed-true
      // when verifyWithHash is set but no pre-hash exists. The image path does full verification.
      warnings.push("verifyWithHash: pre-scroll hash not available for CDP path — scrolled:true assumed");
    }

    // Compute final state
    const finalStateExpr = `
(async function() {
  const sel = ${JSON.stringify(target)};
  const el = document.querySelector(sel);
  // No position to give when nothing matches, the target was removed, or it has no box the browser renders.
  // checkVisibility() is the browser's answer to the last (measured): false for display:none, display:contents, an
  // <option> drawn by its <select>, and what a closed <details> hides; true for a box of no area (an empty anchor, a
  // line), which the observer below judges like any other.
  const unmeasured = function(n) {
    if (!n) return 'not-found';
    if (!n.isConnected) return 'gone';
    const shown = typeof n.checkVisibility === 'function' ? n.checkVisibility() : n.getClientRects().length > 0;
    return shown ? null : 'no-box';
  };
  const none = function(why) { return { viewportPosition: null, pageRatio: null, clipped: false, clipCheck: why }; };
  if (unmeasured(el)) return none(unmeasured(el));
  // bounds: the observer's root rect when it gives one with a size (it leaves the scrollbars out; for a node detached
  // meanwhile it is empty, measured), else the window's.
  const at = function(r, bounds) {
    const use = bounds && bounds.width > 0 && bounds.height > 0;
    const w = use ? bounds.right : window.innerWidth, h = use ? bounds.bottom : window.innerHeight;
    // internal #433 — on each axis, in view when at least half of what could be shown is shown: half the box, or half
    // the window for a box larger than it. For a box smaller than the window that is its centre being inside, as before,
    // so a button with 1px on screen is not in view (a click at its centre would miss, /code-review). A target taller
    // than the window, scrolled to its start, fills the screen with its centre below it: win2 measured the centre rule
    // answering 'below' there. A box of no area is in view when it lies on the window, edges included. Otherwise the
    // side it is left on, the vertical one first, as before.
    const over = function(a, b, hi) {
      if (a === b) return a >= 0 && a <= hi;
      return Math.min(b, hi) - Math.max(a, 0) >= Math.min(b - a, hi) / 2;
    };
    if (!over(r.top, r.bottom, h)) return r.top + r.bottom < h ? 'above' : 'below';
    if (!over(r.left, r.right, w)) return r.left + r.right < w ? 'left' : 'right';
    return 'in-view';
  };
  const ratio = function(r) { return Math.max(0, Math.min(1, (window.scrollY + r.top) / (document.documentElement.scrollHeight || 1))); };
  const r = el.getBoundingClientRect();
  const out = { viewportPosition: at(r), pageRatio: ratio(r), clipped: false, clipCheck: 'asked' };
  // Inside the window is not yet on screen: an ancestor (overflow:clip, clip-path, contain:paint, or a box the scroll
  // did not move far enough) can still cut the target off. The browser's own IntersectionObserver answers it: it cuts
  // the target by each clip on its containing-block chain, and so knows what a hand walk kept missing (display:contents,
  // the top layer, overflow-clip-margin, will-change, slots). A tall target partly shown still intersects; a row
  // touching the box's edge with no area inside does not (isIntersecting says yes there, the ratio says 0).
  // It answers a frame later, so the position is read again from its entry: a page that moved the target out of the
  // window meanwhile gets that position, not clipped. A target with a box of no area is asked too: the observer gives
  // it ratio 1 when it touches the window's visible area and 0 when it does not. Not asked: a target outside the
  // window, or one with no position (above). A page that is not visible may not render, so
  // it is not asked either; that and no answer within 500 ms are said in clipCheck, since in-view is then only the
  // window's answer. The page's own IntersectionObserver is trusted, as every script here trusts the page's globals.
  if (out.viewportPosition !== 'in-view') { out.clipCheck = 'not-needed'; return out; }
  if (document.visibilityState !== 'visible') { out.clipCheck = 'page-not-visible'; return out; }
  if (typeof IntersectionObserver !== 'function') { out.clipCheck = 'no-observer'; return out; }
  return await new Promise(function(res) {
    let timer = 0;
    const o = new IntersectionObserver(function(es) {
      o.disconnect();
      const e = es[es.length - 1];
      // No position in that frame (removed, no box), or one that left the window, or the verdict. The timer is cleared
      // only once an answer is in hand: a throw here leaves it to answer 'no-answer' (agy).
      // A page that re-rendered the target in that frame (a list re-mounting its rows) left the observed node
      // detached and a new one matching: answer for the new one where it is now, unchecked for clipping.
      if (!el.isConnected) {
        const fresh = document.querySelector(sel);
        if (fresh) {
          const fu = unmeasured(fresh);
          const fr = fresh.getBoundingClientRect();
          clearTimeout(timer);
          res(fu ? none(fu) : { viewportPosition: at(fr, e.rootBounds), pageRatio: ratio(fr), clipped: false, clipCheck: 'replaced' });
          return;
        }
      }
      const u = unmeasured(el);
      const now = u ? null : at(e.boundingClientRect, e.rootBounds);
      const answer = u ? none(u)
        : now !== 'in-view'
          ? { viewportPosition: now, pageRatio: ratio(e.boundingClientRect), clipped: false, clipCheck: 'moved' }
          : { viewportPosition: now, pageRatio: ratio(e.boundingClientRect), clipped: !(e.intersectionRatio > 0), clipCheck: 'asked' };
      clearTimeout(timer); res(answer);
    });
    timer = setTimeout(function() { o.disconnect(); out.clipCheck = 'no-answer'; res(out); }, 500);
    o.observe(el);
  });
  // pageRatio is read when the answer is built, from that frame's rect: approximate on a page still scrolling.
})()`;
    // The scrolls have already run: a page that navigates during the read must not send the caller to the other roads,
    // which would scroll again. Answer without a final state instead.
    type FinalState = { viewportPosition: string | null; pageRatio: number | null; clipped?: boolean; clipCheck?: string };
    const finalState = await (evaluateInTab(finalStateExpr, tab, port) as Promise<FinalState | null>).catch((err: unknown) => {
      warnings.push(`The position after the scroll was not read: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    const notChecked: Record<string, string> = {
      "page-not-visible": "the page is not visible, so whether an ancestor clips it was not checked",
      "no-observer": "the page has no IntersectionObserver, so whether an ancestor clips it was not checked",
      "no-answer": "the browser did not answer within 500 ms whether an ancestor clips it",
      "not-found": "no element matches the target selector after the scroll",
      "gone": "the target was removed from the page",
      "no-box": "the browser renders no box for the target (for example display:none, display:contents, an <option> inside a <select>, or content a closed <details> or hidden=until-found hides)",
      "replaced": "the page replaced the target with a new element during the read, and the new one was not checked for clipping",
    };
    const why = finalState?.clipCheck !== undefined ? notChecked[finalState.clipCheck] : undefined;
    if (why) {
      const vp = finalState?.viewportPosition;
      warnings.push(vp === null || vp === undefined
        ? `viewportPosition is null: ${why}`
        : vp === "in-view"
          ? `viewportPosition says only that the target was inside the window: ${why}`
          : `viewportPosition is '${vp}': ${why}`);
    }
    const ancestorsOut = ancestors.map(a => ({
      selector: a.cssSelectorPath,
      overflowY: a.overflowY,
      isVirtualized: a.isVirtualized,
      scrollTop: a.scrollTop,
      scrollHeight: a.scrollHeight,
    }));
    // internal #433 — measured, not assumed. When it cannot be told (a read failed, or the page re-rendered the target
    // into other boxes) the answer says so and keeps true, the value it always gave.
    const moved = holdersMoved(offsetsBefore, await readHolderOffsets(target, tab, port));
    if (moved === undefined) warnings.push("Whether anything scrolled was not read: scrolled:true is assumed");
    const scrolled = moved ?? true;

    // internal #433 — the scrolls left the target outside the window: nothing that can scroll holds it there (an
    // overflow:clip box, position:fixed or a transform placing it outside, a page too short), or the page moved it after.
    // It answered ok:true scrolled:true with 'below' and the like, which read as though the scroll had helped.
    // The document's root is in view by definition (the R3 fix above never scrolls it), though body's box can end above
    // the window on a page scrolled past it (/code-review). On the virtual-list road only the list is scrolled, not the
    // window, so the answer says so rather than that nothing could bring the row in (/code-review).
    const vp = finalState?.viewportPosition;
    const isRoot = target === "body" || target === "html";
    const viaVirtualList = virtualAncestors.length > 0 && virtualIndex !== undefined && virtualTotal !== undefined;
    if (!isRoot && (vp === "above" || vp === "below" || vp === "left" || vp === "right")) {
      return failCode(
        "TargetOutOfView",
        viaVirtualList
          ? `The row is outside the window (${vp}): only the virtual list was scrolled, not the window around it.`
          : moved === false
            ? `The target is outside the window (${vp}), and nothing on the page scrolled to bring it in.`
            : `The target is still outside the window (${vp}) after the scroll.`,
        {
          suggest: getSuggestsForCode("TargetOutOfView"),
          context: {
            target, path: "cdp", scrolled, viewportPosition: vp,
            pageRatio: finalState?.pageRatio ?? null, ancestors: ancestorsOut,
            ...(occludedBy && { occludedBy }), ...(warnings.length > 0 && { warnings }),
          },
        },
      );
    }

    if (finalState?.clipped) {
      return failCode(
        "TargetClipped",
        (occludedBy?.movedPx ?? 0) > 0
          // The tool's own band-clearing scroll ran first, and can be what moved the target out of its box.
          ? "The target is inside the window, but an ancestor cuts it off, so none of it is on screen. This tool scrolled to clear a fixed or sticky band first (see occludedBy), which may be what cut it off."
          : "The target is inside the window, but an ancestor cuts it off, so none of it is on screen.",
        {
          suggest: getSuggestsForCode("TargetClipped"),
          // The scrolls already ran: say so, with what the success answer carries (ancestors as walked before the scroll).
          context: {
            target, path: "cdp", scrolled, viewportPosition: finalState.viewportPosition,
            pageRatio: finalState.pageRatio, ancestors: ancestorsOut,
            ...(occludedBy && { occludedBy }), ...(warnings.length > 0 && { warnings }),
          },
        },
      );
    }

    return ok({
      ok: true,
      path: "cdp",
      attempts: 1,
      pageRatio: finalState?.pageRatio ?? null,
      scrolled,
      ancestors: ancestorsOut,
      // The root is in view by definition: body's own box can sit above the window on a page scrolled past it (win2).
      viewportPosition: isRoot && finalState !== null ? "in-view" : finalState?.viewportPosition ?? null,
      ...(occludedBy && { occludedBy }),
      ...(warnings.length > 0 && { warnings }),
    });
  } catch {
    // Let caller try next strategy
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// UIA path
// ─────────────────────────────────────────────────────────────────────────────

async function tryUia(params: {
  target: string;
  windowTitle: string;
  verifyWithHash: boolean;
  retryCount: number;
}): Promise<{ result: ToolResult | null; shouldTryImage: boolean }> {
  const { target, windowTitle, verifyWithHash } = params;

  try {
    const ancestors = await getScrollAncestors(windowTitle, target);

    if (ancestors.length === 0) {
      // No ScrollPattern — return null so image path can try
      return { result: null, shouldTryImage: true };
    }

    // Scroll each ancestor outer → inner toward target
    for (const ancestor of ancestors) {
      if (ancestor.verticallyScrollable) {
        // Target 50% as a neutral scroll (we don't know exact ratio without element coords)
        const currentPct = ancestor.verticalPercent;
        const targetPct = Math.max(0, Math.min(100, currentPct)); // keep current, just trigger ScrollPattern
        await scrollByPercent(windowTitle, target, targetPct, -1);
      }
    }

    // Final ScrollItemPattern
    const sipResult = await scrollElementIntoView(windowTitle, target);

    // Hash verification
    const warnings: string[] = [];
    let scrolled = sipResult.scrolled;

    if (verifyWithHash) {
      // Try to get raw pixels from layer buffer
      const win = enumWindowsInZOrder().find(w => w.title.toLowerCase().includes(windowTitle.toLowerCase()));
      if (win) {
        const cached = getCachedRaw(win.hwnd);
        if (cached) {
          const preHash = await dHashFromRaw(cached.rawPixels, cached.width, cached.height, cached.channels);
          // Small delay then re-capture
          await new Promise(r => setTimeout(r, 150));
          const post = await captureWindowRawAndHash(win.hwnd, win.region);
          if (post) {
            const dist = hammingDistance(preHash, post.dHash);
            scrolled = dist >= HASH_MOVE_THRESHOLD;
            if (!scrolled) warnings.push("Hash verification: viewport unchanged after scroll (distance=" + dist + ")");
          }
        }
      }
    }

    const innerMost = ancestors[ancestors.length - 1];
    const pageRatio = innerMost?.verticallyScrollable
      ? Math.max(0, Math.min(1, innerMost.verticalPercent / 100))
      : null;

    return {
      result: ok({
        ok: true,
        path: "uia",
        attempts: 1,
        pageRatio,
        scrolled,
        ancestors: ancestors.map(a => ({
          name: a.name,
          verticalPercent: a.verticalPercent,
          verticallyScrollable: a.verticallyScrollable,
        })),
        viewportPosition: sipResult.scrolled ? "in-view" : null,
        ...(sipResult.error && { note: sipResult.error }),
        ...(warnings.length > 0 && { warnings }),
      }),
      shouldTryImage: !scrolled,
    };
  } catch {
    return { result: null, shouldTryImage: true };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Image path (binary search with Win32 GetScrollInfo + dHash)
// ─────────────────────────────────────────────────────────────────────────────

async function tryImage(params: {
  windowTitle: string;
  retryCount: number;
  hint?: "above" | "below" | "left" | "right";
}): Promise<ToolResult> {
  const { windowTitle, retryCount, hint } = params;

  // Resolve HWND
  const matches = enumWindowsInZOrder().filter(w =>
    w.title.toLowerCase().includes(windowTitle.toLowerCase())
  );
  const win = matches[0];
  // ADR-035 §2 #7 — a write: the resolved window is focused and then scrolled.
  logResolve({ resolver: "smartScrollImage", query: windowTitle, matches, identity: "lookup" });
  if (!win) {
    return failWith(`Window not found: "${windowTitle}"`, "scroll(action='smart')", { windowTitle });
  }

  // Focus the window before sending scroll input, through the shared bring-forward (gate 2 on #957):
  // a window on another virtual desktop is not brought forward (it would switch the user's desktop,
  // internal #382 / #221), nor one its own dialog has disabled (it took the dialog's focus, #381).
  // A window Windows did not bring to the front is scrolled as before (best effort).
  const brought = await bringForward(win.hwnd, { force: false, named: windowTitle, settleMs: 80 });
  if (brought.offDesktop) return offDesktopFailure("scroll(action='smart')", brought.offDesktop);
  if (brought.blockedByDialog) {
    return blockedByDialogFailure("scroll(action='smart')", brought.blockedByDialog, { extra: { strategy: "image" } });
  }

  // Get initial scroll position
  const scrollInfo = readScrollInfo(win.hwnd, "vertical");
  let currentRatio = scrollInfo?.pageRatio ?? 0.5;
  let lo = 0, hi = 1;

  // Seed from hint
  if (hint === "above" || hint === "left") hi = currentRatio;
  else if (hint === "below" || hint === "right") lo = currentRatio;

  // Initial capture for hash baseline
  const region = win.region;
  const capture = await captureWindowRawAndHash(win.hwnd, region);
  if (!capture) {
    return failWith("Failed to capture window pixels", "scroll(action='smart')", { windowTitle });
  }
  let prevHash = capture.dHash;

  const warnings: string[] = [];
  let noMoveSCount = 0;
  let attempts = 0;
  let scrolled = false;

  for (let i = 0; i < Math.min(retryCount, 4); i++) {
    attempts++;
    const targetRatio = (lo + hi) / 2;
    const delta = targetRatio - currentRatio;

    if (Math.abs(delta) < 0.02) {
      // Already close enough
      scrolled = true;
      break;
    }

    const ticks = Math.round(Math.abs(delta) * SCROLL_TICKS_PER_PAGE);
    // `ticks` is the notch count the binary search wants; nut-js forwards this
    // argument straight to libnut's `INPUT.mi.mouseData`, which is RAW
    // `WHEEL_DELTA` units — hence the scale.
    //
    // ADR-018 Phase 6 §2.1 — this used to be a private `SCROLL_MULTIPLIER = 3`,
    // so a full-page request delivered 18/120 of a notch and the search below
    // could not converge within `retryCount <= 4` on pages that scroll
    // perfectly well.
    const effectiveWheelUnits = Math.max(1, ticks) * WHEEL_DELTA_PER_NOTCH;

    // ADR-035 Phase 1 — this path resolves a window (logged above as
    // `smartScrollImage`) and then scrolls through SendInput, which follows the
    // CURSOR, not the handle. Without this the resolution has no write to be
    // joined to (Codex Round 2). One event per burst, because each iteration is
    // a separate dispatch.
    logDispatchSink({ sink: "sendinput", tool: "scroll:smart", targetHwnd: null });
    if (delta > 0) {
      await mouse.scrollDown(effectiveWheelUnits);
    } else {
      await mouse.scrollUp(effectiveWheelUnits);
    }

    await new Promise(r => setTimeout(r, 100));

    // Re-capture and compute new hash
    const newCapture = await captureWindowRawAndHash(win.hwnd, region);
    if (!newCapture) break;

    const dist = hammingDistance(prevHash, newCapture.dHash);
    if (dist < HASH_MOVE_THRESHOLD) {
      noMoveSCount++;
      warnings.push(`Attempt ${i + 1}: viewport unchanged (Hamming=${dist}) — page end or virtual scroll`);
      if (noMoveSCount >= 2) {
        return failWith(
          "VirtualScrollExhausted: page did not move after 2 consecutive scroll attempts — may be at boundary or virtual scroll",
          "scroll(action='smart')",
          { windowTitle, attempts }
        );
      }
      // Halve the step and try again from same position
      if (delta > 0) hi = (lo + hi) / 2;
      else lo = (lo + hi) / 2;
    } else {
      noMoveSCount = 0;
      scrolled = true;

      // Update scroll info for next iteration
      const newScrollInfo = readScrollInfo(win.hwnd, "vertical");
      if (newScrollInfo) {
        currentRatio = newScrollInfo.pageRatio;
      } else {
        // Use strip-based estimation
        const stripW = Math.min(16, newCapture.width);
        const stripLeft = Math.max(0, newCapture.width - stripW);
        const strip = await extractStripRaw(
          newCapture.rawPixels, newCapture.width, newCapture.height, newCapture.channels,
          { left: stripLeft, top: 0, width: stripW, height: newCapture.height }
        );
        const thumb = detectScrollThumbFromStrip(strip.data, strip.info.width, strip.info.height, strip.info.channels as 3 | 4);
        if (thumb) {
          currentRatio = thumb.thumbTop / Math.max(1, thumb.trackHeight - thumb.thumbHeight);
        } else {
          currentRatio = targetRatio; // assume we got there
        }
      }

      // Binary search update
      if (currentRatio < targetRatio) lo = currentRatio;
      else if (currentRatio > targetRatio) hi = currentRatio;
      else break;

      prevHash = newCapture.dHash;
    }
  }

  const finalScrollInfo = readScrollInfo(win.hwnd, "vertical");
  const pageRatio = finalScrollInfo?.pageRatio ?? currentRatio;

  return ok({
    ok: true,
    path: "image",
    attempts,
    pageRatio,
    scrolled,
    viewportPosition: null, // image path cannot resolve target rect
    ...(warnings.length > 0 && { warnings }),
    ...(scrolled ? {} : { note: "Image path: target coords unknown — call again with hint to refine position" }),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Main handler
// ─────────────────────────────────────────────────────────────────────────────

export const smartScrollHandler = async (params: {
  target: string;
  windowTitle?: string;
  tabId?: string;
  port: number;
  strategy: "auto" | "cdp" | "uia" | "image";
  direction: "into-view" | "up" | "down" | "left" | "right";
  inline: "start" | "center" | "end" | "nearest";
  maxDepth: number;
  retryCount: number;
  verifyWithHash: boolean;
  virtualIndex?: number;
  virtualTotal?: number;
  expandHidden: boolean;
  hint?: "above" | "below" | "left" | "right";
}): Promise<ToolResult> => {
  const {
    target, windowTitle, tabId, port, strategy, inline,
    maxDepth, retryCount, verifyWithHash, virtualIndex, virtualTotal, expandHidden, hint,
  } = params;

  // Validate
  if (strategy === "uia" || strategy === "image") {
    if (!windowTitle) return failArgs(`strategy:'${strategy}' requires windowTitle`, "scroll(action='smart')", { strategy });
  }
  if (strategy === "cdp" && !isSelectorLike(target)) {
    return failArgs("strategy:'cdp' requires a CSS selector as target (must start with #, ., tag name, or [)", "scroll(action='smart')", { target });
  }
  if (strategy === "image" && !windowTitle) {
    return failArgs("strategy:'image' requires windowTitle", "scroll(action='smart')", { strategy });
  }

  // Determine which strategies to try
  const tryStrategies: Array<"cdp" | "uia" | "image"> = [];
  if (strategy === "auto") {
    if (isSelectorLike(target)) tryStrategies.push("cdp");
    if (windowTitle) tryStrategies.push("uia", "image");
  } else {
    tryStrategies.push(strategy as "cdp" | "uia" | "image");
  }

  if (tryStrategies.length === 0) {
    return failArgs(
      "Cannot determine scroll strategy: provide a CSS selector (CDP) or windowTitle (UIA/image)",
      "scroll(action='smart')",
      { target, windowTitle, strategy }
    );
  }

  const strategyWarnings: string[] = [];

  for (const s of tryStrategies) {
    if (s === "cdp") {
      const result = await tryCdp({
        target, tabId, port, inline, maxDepth, verifyWithHash: verifyWithHash || false,
        virtualIndex, virtualTotal, expandHidden,
      });
      if (result !== null) return result;
      strategyWarnings.push("CDP path: browser not connected or element not found — trying next strategy");
    }

    if (s === "uia") {
      if (!windowTitle) continue;
      const { result, shouldTryImage } = await tryUia({
        target, windowTitle, verifyWithHash, retryCount,
      });
      if (result !== null && !shouldTryImage) return result;
      if (result !== null && shouldTryImage) {
        strategyWarnings.push("UIA path: scroll did not move viewport — falling through to image path");
      } else {
        strategyWarnings.push("UIA path: no ScrollPattern ancestor found — trying image path");
      }
    }

    if (s === "image") {
      if (!windowTitle) {
        return failArgs("image path requires windowTitle", "scroll(action='smart')", {});
      }
      const result = await tryImage({ windowTitle, retryCount, hint });
      // Merge strategy warnings into result if present
      if (strategyWarnings.length > 0) {
        try {
          const parsed = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
          const existing = Array.isArray(parsed["warnings"]) ? parsed["warnings"] as string[] : [];
          parsed["warnings"] = [...strategyWarnings, ...existing];
          return { content: [{ type: "text", text: JSON.stringify(parsed) }] };
        } catch { /* return as-is */ }
      }
      return result;
    }
  }

  return failWith("All scroll strategies failed", "scroll(action='smart')", { target, windowTitle, strategy });
};

// ─────────────────────────────────────────────────────────────────────────────
// Registration
// ─────────────────────────────────────────────────────────────────────────────

// registerSmartScrollTools removed in Phase 2b (family merge).
// smart_scroll is now registered via scroll(action='smart') in scroll.ts.
