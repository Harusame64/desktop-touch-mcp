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
 * content starts (above the window when scrolled) and how tall it is. The document when it can scroll; otherwise the
 * outermost box holding `el` that scrolls on y (body as its own scroll box, an app shell), across shadow roots and
 * slots; the document again when none does.
 *
 * DOM members are read through their prototypes, so a form's control named `scrollTop` cannot stand in for them.
 */
export const PAGE_FRAME_JS = `
  function __pageFrame(el) {
    // Each member falls back to the node's own where there is no DOM (a test's stand-in page), as SAFE_DOM_JS does.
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
    const se = document.scrollingElement || document.documentElement;
    const doc = { top: -(window.scrollY || 0), height: (se && read(gSH, se, 'scrollHeight')) || 1 };
    if (!se || typeof getComputedStyle !== 'function') return doc;
    if (read(gSH, se, 'scrollHeight') - read(gCH, se, 'clientHeight') > 1) return doc;
    let outer = null;
    for (let n = el, steps = 0; n && steps < 10000; steps++) {
      if (isEl(n)) {
        if (n !== el && n !== document.documentElement && n !== se) {
          const oy = getComputedStyle(n).overflowY;
          const scrolls = oy === 'auto' || oy === 'scroll' || oy === 'overlay' || oy === 'hidden';
          if (scrolls && read(gSH, n, 'scrollHeight') - read(gCH, n, 'clientHeight') > 1) outer = n;
        }
        n = read(gSlot, n, 'assignedSlot') || read(gPN, n, 'parentNode');
      } else if (isShadow(n)) {
        n = read(gHost, n, 'host');
      } else {
        n = null;
      }
    }
    if (!outer) return doc;
    return { top: rectOf(outer).top + read(gCT, outer, 'clientTop') - read(gST, outer, 'scrollTop'), height: read(gSH, outer, 'scrollHeight') || 1 };
  }
`;
