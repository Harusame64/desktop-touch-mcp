/**
 * _page-frame-js.ts — what "the page" is for a `pageRatio`, shared by the page scripts that report one (internal #437).
 *
 * MEASURED on main a27fbd8e / 50f2e356 (mac, and win2 through the MCP tool): `pageRatio` was
 * `(scrollY + rect.top) / documentElement.scrollHeight`. On a page whose document does not scroll and whose content
 * scrolls in body (`html,body{overflow:hidden}`, body the scroller) or in an app shell (`#app{overflow:auto}`), scrollY
 * stays 0, so the ratio was the target's place in the window: 0.466 for a target at 0.497 of body's content.
 */
/**
 * `__pageFrame(el)`: the box whose content is the page for `el`, as `{ top, height }` in window pixels: where that
 * content starts (above the window when scrolled) and how tall it is, read when called. Of the document and the boxes
 * holding `el` (across shadow roots and slots) that can scroll on y and are page-sized (their view at least half the
 * window's height), the one with the most room to scroll. overflow:hidden counts for body as its own scroll box, and
 * for a box scrolled off its top (a shell the page scrolls by script). The document when none can scroll.
 *
 * /code-review: "the document whenever it has 1px of room" missed an app shell under body's default margin (16px of
 * document room against thousands in #app); any small scroller (a code block) or a clamped paragraph is not the page.
 *
 * When a box is the page, the answer also carries it as `box`, with `y` / `maxY` (its scrollTop and room, in the box's
 * own units), for desktop_state's `pageScroll` (internal #439); `box` is null otherwise.
 *
 * DOM members are read through their prototypes, so a form's control named `scrollTop` cannot stand in for them; the
 * node's own member is the fallback where there is no DOM (a test's stand-in page), as SAFE_DOM_JS does. A box's verdict
 * is kept for the script's run, so browser_overview does not repeat the walk's style reads for every element.
 */
export const PAGE_FRAME_JS = `
  const __pageFrame = (function() {
    const dom = typeof Element !== 'undefined' && typeof Node !== 'undefined';
    const getter = function(proto, name) { return dom ? Object.getOwnPropertyDescriptor(proto, name).get : null; };
    const read = function(g, n, name) { return g ? g.call(n) : n[name]; };
    const gST = getter(dom && Element.prototype, 'scrollTop'), gSH = getter(dom && Element.prototype, 'scrollHeight');
    const gCH = getter(dom && Element.prototype, 'clientHeight'), gCT = getter(dom && Element.prototype, 'clientTop');
    const gPN = getter(dom && Node.prototype, 'parentNode'), gSlot = getter(dom && Element.prototype, 'assignedSlot');
    const gHost = dom && typeof ShadowRoot !== 'undefined' ? getter(ShadowRoot.prototype, 'host') : null;
    const rectOf = function(n) { return dom ? Element.prototype.getBoundingClientRect.call(n) : n.getBoundingClientRect(); };
    const isEl = function(n) { return dom ? n instanceof Element : !!n && n.nodeType === 1; };
    const isShadow = function(n) { return typeof ShadowRoot !== 'undefined' && n instanceof ShadowRoot; };
    const dget = function(name) { return typeof Document !== 'undefined' ? Object.getOwnPropertyDescriptor(Document.prototype, name).get : null; };
    // Through Document's getters: a named element (<img name="scrollingElement">) stands in for the document's own.
    const gSE = dget('scrollingElement'), gDE = dget('documentElement'), gBody = dget('body');
    const docEl = read(gDE, document, 'documentElement'), body = read(gBody, document, 'body');
    const se = read(gSE, document, 'scrollingElement') || docEl;
    const oH = dom && typeof HTMLElement !== 'undefined' ? getter(HTMLElement.prototype, 'offsetHeight') : null;
    // Page-sized: at least half the window's height (the document's when the window reads 0, a collapsed tab).
    const half = ((window.innerHeight || (docEl && read(gCH, docEl, 'clientHeight')) || 0) / 2);
    // A box's own lengths in window pixels: under a transform:scale, its rect over its layout height.
    const kOf = function(n) {
      const lh = oH && n instanceof HTMLElement ? oH.call(n) : 0;
      return lh > 0 ? rectOf(n).height / lh : 1;
    };
    const scroller = new Map();
    // Whether n scrolls the page's content on y: page-sized, and auto / scroll / overlay (or hidden, for body).
    const pageSized = function(n) {
      if (scroller.has(n)) return scroller.get(n);
      let ok = false;
      if (typeof getComputedStyle === 'function') {
        const oy = getComputedStyle(n).overflowY;
        // overflow:hidden counts for body, and for a box the page plainly scrolls by script (scrolled off its top).
        const hidden = oy === 'hidden' && (n === body || read(gST, n, 'scrollTop') > 0);
        const scrolls = oy === 'auto' || oy === 'scroll' || oy === 'overlay' || hidden;
        // As rendered (codex on #1064: a scale(.25) box 800px tall in its own units shows 200px).
        ok = scrolls && half > 0 && read(gCH, n, 'clientHeight') * kOf(n) >= half;
      }
      scroller.set(n, ok);
      return ok;
    };
    const roomOf = function(n, k) { return (read(gSH, n, 'scrollHeight') - read(gCH, n, 'clientHeight')) * (k || 1); };
    // withSelf, for desktop_state's probe at the window's centre: el itself may be the page (the probe lands on body
    // when nothing else is there), and a box a person cannot scroll (overflow:hidden, not scrolled yet: an unscrolled
    // hidden body) is not a candidate, so it cannot hide an app shell under it. A target's own scroll box is not its page.
    const unscrolledHidden = function(n) {
      return read(gST, n, 'scrollTop') <= 0 && typeof getComputedStyle === 'function' && getComputedStyle(n).overflowY === 'hidden';
    };
    return function(el, withSelf) {
      let best = null, bestRoom = se ? roomOf(se) : 0;
      for (let n = el, steps = 0; n && steps < 10000; steps++) {
        if (isEl(n)) {
          if ((withSelf || n !== el) && n !== docEl && n !== se && pageSized(n) && !(withSelf && unscrolledHidden(n))) {
            const room = roomOf(n, kOf(n));
            if (room > 1 && room > bestRoom) { best = n; bestRoom = room; }
          }
          n = read(gSlot, n, 'assignedSlot') || read(gPN, n, 'parentNode');
        } else if (isShadow(n)) {
          n = read(gHost, n, 'host');
        } else {
          n = null;
        }
      }
      if (!best) return { top: -(window.scrollY || 0), height: (se && read(gSH, se, 'scrollHeight')) || 1, box: null };
      // In window pixels: under a transform:scale the box's own lengths are scaled by its rect over its layout height.
      // box / y / maxY: the box itself, and its scrollTop and room in its own units, for desktop_state's pageScroll
      // (internal #439): what a caller sets scrollTop to. rank: its room in window pixels, which the walk compared.
      const b = rectOf(best), k = kOf(best), st = read(gST, best, 'scrollTop');
      return { top: b.top + (read(gCT, best, 'clientTop') - st) * k, height: (read(gSH, best, 'scrollHeight') * k) || 1,
        box: best, y: st, maxY: Math.max(0, roomOf(best)), rank: bestRoom };
    };
  })();
`;
