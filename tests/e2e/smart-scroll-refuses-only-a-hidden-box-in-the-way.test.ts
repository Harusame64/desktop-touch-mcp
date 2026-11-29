/**
 * internal #437 — scroll(action:'smart') refuses an overflow:hidden box only when it would have to scroll to show the
 * target, and counts body and a page locked by html's or body's overflow:hidden among those boxes.
 *
 * MEASURED on main a27fbd8e / 50f2e356 (mac headless Chrome, and win2 through the MCP tool, 3/3 each,
 * internal dev/w437-measure): every overflow:hidden ancestor was refused, whether or not it clipped the target. Story
 * titles on news.ycombinator.com sit in `td.title {overflow:hidden}` (scrollHeight = clientHeight) and were refused
 * while on screen. A page locked by `html,body{overflow:hidden}` was scrolled with no warning, though neither the
 * wheel nor PageDown moved it. Each cell asserts what moved on the page beside the answer.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { launchChrome, tryFindChrome, type ChromeInstance } from "./helpers/chrome-launcher.js";
import { evaluateInTab, disconnectAll } from "../../src/engine/cdp-bridge.js";
import { smartScrollHandler } from "../../src/tools/smart-scroll.js";
import { parsePayload } from "./helpers/wait.js";
import { jsLiteral } from "../../src/utils/js-literal.js";

const PORT = 9255;
const CHROME_AVAILABLE = tryFindChrome() !== null;
let chrome: ChromeInstance;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const F = `<div style="height:3000px">filler</div>`;
const T = `<div id="t" style="height:40px;background:#f80">target</div>`;
const S = (css: string) => `<!doctype html><style>html,body{margin:0}${css}</style>`;

async function load(html: string) {
  await evaluateInTab(`document.open(); document.write(${jsLiteral(html)}); document.close(); delete document.visibilityState; scrollTo(0, 0); 1`, null, PORT);
  await evaluateInTab(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`, null, PORT);
}

async function scroll(target = "#t", expandHidden = false) {
  return parsePayload(await smartScrollHandler({
    target, port: PORT, strategy: "cdp", direction: "into-view", inline: "center",
    maxDepth: 10, retryCount: 1, verifyWithHash: false, expandHidden,
  } as never)) as Record<string, unknown>;
}

/** What moved: the window, body and #box (if any), and where the target is. */
async function where(target = "#t") {
  return await evaluateInTab(`(() => { const b = document.querySelector(${jsLiteral(target)}).getBoundingClientRect();
    const box = document.querySelector('#box');
    return { top: Math.round(b.top), innerHeight, scrollY: Math.round(scrollY), body: Math.round(document.body.scrollTop),
             box: box ? Math.round(box.scrollTop) : null }; })()`, null, PORT) as { top: number; innerHeight: number; scrollY: number; body: number; box: number | null };
}

beforeAll(async () => {
  if (!CHROME_AVAILABLE) return;
  chrome = await launchChrome(PORT, true, "about:blank");
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try { if (await evaluateInTab("document.readyState", null, PORT) === "complete") break; } catch { /* not ready */ }
    await sleep(300);
  }
}, 20_000);

afterAll(() => {
  disconnectAll(PORT);
  chrome?.kill();
});

describe.skipIf(!CHROME_AVAILABLE)("smart scroll refuses only a hidden box in the way", () => {
  // ── refused: the box, body or the locked window would have to scroll ──────────────────────────────────────────
  const refused: Array<[string, string, string, RegExp, RegExp]> = [
    ["a page locked by body{overflow:hidden} (an open dialog)", S("body{overflow:hidden}") + F + T + F, "body", /The page cannot scroll \('body'/, /close it first/],
    ["a page locked by html{overflow:hidden}", S("html{overflow:hidden}") + F + T + F, "html", /The page cannot scroll \('html'/, /close it first/],
    ["body as the page's own box, html and body hidden (#437's page)", S("html,body{overflow:hidden;height:100%}") + F + T + F, "body", /'body' has overflow:hidden and is the box that scrolls/, /expandHidden:true to scroll inside 'body'/],
    ["body with overflow-y:hidden and overflow-x:auto", S("html,body{height:100%}html{overflow:hidden}body{overflow-y:hidden;overflow-x:auto}") + F + T + F, "body", /'body' has overflow:hidden/, /expandHidden:true/],
    ["a 300px box with overflow-y:hidden and overflow-x:auto", S("") + `<div id="box" style="height:300px;overflow-y:hidden;overflow-x:auto">${F}${T}</div>`, "div#box", /'div#box' has overflow:hidden and the target is outside its view/, /expandHidden:true/],
    ["a 300px hidden box that hides the target", S("") + `<div id="box" style="height:300px;overflow:hidden">${F}${T}</div>`, "div#box", /'div#box' has overflow:hidden and the target is outside its view/, /expandHidden:true to scroll inside 'div#box'/],
  ];
  for (const [name, html, box, error, suggest] of refused) {
    it(`refuses ${name}, names '${box}', says what to do next, and moves nothing`, async () => {
      await load(html);
      const r = await scroll();
      expect(r.ok).toBe(false);
      expect(r.code).toBe("OverflowHiddenAncestor");
      expect(String(r.error)).toMatch(error);
      expect((r.suggest as string[]).join(" | ")).toMatch(suggest);
      expect((r.context as Record<string, unknown>).box).toBe(box);
      const w = await where();
      expect([w.scrollY, w.body, w.box ?? 0]).toEqual([0, 0, 0]);
    });

    it(`with expandHidden scrolls ${name} and brings the target in`, async () => {
      await load(html);
      const r = await scroll("#t", true);
      expect(r.ok).toBe(true);
      expect((r.warnings as string[]).join(" ")).toContain(`'${box}'`);
      const w = await where();
      expect(w.top).toBeGreaterThanOrEqual(0);
      expect(w.top).toBeLessThan(w.innerHeight);
    });
  }

  // ── not refused: no hidden box would have to move ──────────────────────────────────────────────────────────────
  it("lets through a hidden wrapper that clips nothing (news.ycombinator.com's td.title), far down the page", async () => {
    await load(S("") + F + `<div id="box" style="overflow:hidden">${T}</div>` + F);
    const r = await scroll();
    expect(r.ok).toBe(true);
    const w = await where();
    expect(w.top).toBeGreaterThanOrEqual(0);
    expect(w.top).toBeLessThan(w.innerHeight);
  });

  it("lets through the same wrapper with the target on screen, and nothing moves", async () => {
    await load(S("") + `<div id="box" style="overflow:hidden">${T}</div>` + F);
    const r = await scroll();
    expect(r).toMatchObject({ ok: true, scrolled: false });
  });

  it("lets through the HN shape in quirks mode, where body is the page's scroller", async () => {
    // No doctype: quirks mode, as news.ycombinator.com is.
    await load(`<style>body{margin:0}</style>${F}<table><tr><td id="box" style="overflow:hidden"><a id="t" href="#">title</a></td></tr></table>${F}`);
    const r = await scroll();
    expect(r.ok).toBe(true);
    const w = await where();
    expect(w.top).toBeGreaterThanOrEqual(0);
    expect(w.top).toBeLessThan(w.innerHeight);
  });

  it("lets through a target on screen on a locked page, and the locked page does not move", async () => {
    await load(S("body{overflow:hidden}") + `<div style="height:300px"></div>` + T + F);
    const r = await scroll();
    expect(r).toMatchObject({ ok: true, scrolled: false });
    expect((await where()).scrollY).toBe(0);
  });

  it("lets through a target in a fixed, scrollable dialog over a locked page, scrolling only the dialog", async () => {
    await load(S("body{overflow:hidden}#dlg{position:fixed;inset:40px;overflow:auto;background:#fff}") + F + `<div id="dlg">${F}${T}</div>`);
    const r = await scroll();
    expect(r.ok).toBe(true);
    // The dialog is pinned to the window: the locked page is not what aligns it (win2 on #1063).
    expect(((r.warnings as string[] | undefined) ?? []).join(" ")).not.toContain("Aligned 'nearest'");
    const w = await where();
    expect(w.scrollY).toBe(0);
    expect(w.top).toBeGreaterThanOrEqual(0);
    expect(w.top).toBeLessThan(w.innerHeight);
  });

  it("lets through a target fixed to the window on a locked page", async () => {
    await load(S("body{overflow:hidden}") + F + `<div id="t" style="position:fixed;top:100px;height:40px">t</div>`);
    expect(await scroll()).toMatchObject({ ok: true, scrolled: false });
  });

  it("does not blame a locked page for a fixed target outside the window: scrolling the page would not move it", async () => {
    await load(S("body{overflow:hidden}") + F + `<div id="t" style="position:fixed;top:-500px;height:40px">t</div>`);
    expect((await scroll()).code).toBe("TargetOutOfView");
  });

  it("lets through an app shell that scrolls in #app under html,body{overflow:hidden}", async () => {
    await load(S("html,body{overflow:hidden;height:100%}#app{height:100%;overflow:auto}") + `<div id="app">${F}${T}${F}</div>`);
    expect((await scroll()).ok).toBe(true);
    const w = await where();
    expect(w.top).toBeGreaterThanOrEqual(0);
    expect(w.top).toBeLessThan(w.innerHeight);
  });

  it("lets through a hidden box with room that already shows all of the target", async () => {
    await load(S("") + F + `<div id="box" style="height:300px;overflow:hidden">${T}${F}</div>` + F);
    expect((await scroll()).ok).toBe(true);
    const w = await where();
    expect(w.top).toBeGreaterThanOrEqual(0);
    expect(w.top).toBeLessThan(w.innerHeight);
  });

  it("does not move an overflow-y:hidden, overflow-x:auto box to its middle before the scroll", async () => {
    // The layer step used to set every non-hidden ancestor to the middle of its room, this one too (its x is auto),
    // which put a target it showed out of its view.
    await load(S("") + F + `<div id="box" style="height:300px;overflow-y:hidden;overflow-x:auto"><div style="height:100px"></div>${T}${F}</div>` + F);
    expect((await scroll()).ok).toBe(true);
    expect((await where()).box).toBeLessThan(150);
  });

  // ── /code-review rounds ────────────────────────────────────────────────────────────────────────────
  it("lets through an app shell whose locked page has a little room (body's default margin), as #app can show it", async () => {
    await load(`<!doctype html><style>html,body{overflow:hidden;height:100%}#app{height:100%;overflow:auto}</style><div id="app">${F}${T}${F}</div>`);
    expect((await scroll()).ok).toBe(true);
    const w = await where();
    expect(w.top).toBeGreaterThanOrEqual(0);
    expect(w.top).toBeLessThan(w.innerHeight);
  });

  it("lets through a target taller than a locked window that fills it", async () => {
    await load(S("html{overflow:hidden}") + `<section id="t" style="height:2000px;background:#ddd">tall</section>` + F);
    expect(await scroll()).toMatchObject({ ok: true, scrolled: false });
  });

  it("lets through a target cut by a locked window's bottom edge: part of it is shown", async () => {
    await load(S("body{overflow:hidden}") + `<div style="height:calc(100vh - 20px)"></div>` + T + F);
    expect((await scroll()).ok).toBe(true);
  });

  it("keeps the asked centring on a page that hides only sideways overflow", async () => {
    await load(S("body{overflow-x:hidden}") + `<div style="width:150vw;height:10px"></div>` + F + T + F);
    expect((await scroll()).ok).toBe(true);
    const w = await where();
    expect(Math.abs(w.top + 20 - w.innerHeight / 2)).toBeLessThan(30);
  });

  it("refuses a target off to the side of a page locked only sideways, without naming a dialog", async () => {
    await load(S("body{overflow-x:hidden}") + F + `<div style="position:relative;height:40px"><div id="t" style="position:absolute;left:120vw;width:100px;height:40px">side</div></div>` + F);
    const r = await scroll();
    expect(r.code).toBe("OverflowHiddenAncestor");
    expect(String(r.error)).toContain("cannot scroll sideways");
    expect((r.suggest as string[]).join(" ")).not.toMatch(/dialog/);
  });

  // ── /code-review, second pass ──────────────────────────────────────────────────────────────────────────────────
  it("refuses a fixed drawer with overflow:hidden that hides the target", async () => {
    await load(S("") + `<div id="box" style="position:fixed;inset:0;overflow:hidden">${F}${T}</div>`);
    const r = await scroll();
    expect(r.code).toBe("OverflowHiddenAncestor");
    expect((r.context as Record<string, unknown>).box).toBe("div#box");
    // Refused by the check, before anything moved, not by the net after.
    expect(String(r.error)).not.toContain("put back");
    expect((await where()).box).toBe(0);
  });

  it("refuses a slotted target whose slot sits in a hidden box of the shadow tree", async () => {
    await load(S("") + `<my-list><div style="height:800px"></div>${T}</my-list>`);
    await evaluateInTab(`(() => { const h = document.querySelector('my-list'); const r = h.attachShadow({ mode: 'open' });
      r.innerHTML = '<div id="sbox" style="height:200px;overflow:hidden"><slot></slot></div>'; return 1; })()`, null, PORT);
    const r = await scroll();
    expect(r.code).toBe("OverflowHiddenAncestor");
    expect(String(r.error)).toContain("'div#sbox' has overflow:hidden and the target is outside its view");
    expect(await evaluateInTab(`document.querySelector('my-list').shadowRoot.querySelector('#sbox').scrollTop`, null, PORT)).toBe(0);
  });

  it("names a hidden form whose control is called tagName, without throwing", async () => {
    await load(S("") + F + `<form id="box" style="overflow:hidden"><input name="tagName"><input name="id"><input name="classList">${T}</form>` + F);
    const r = await scroll();
    expect(r.ok).toBe(true);
    expect(((r.warnings as string[] | undefined) ?? []).join(" ")).not.toContain("could not be read");
  });


  it("lets through an empty anchor on screen on a page that hides sideways overflow", async () => {
    await load(S("body{overflow-x:hidden}") + `<div style="width:150vw;height:10px"></div><a id="t"></a>` + F);
    expect((await scroll()).ok).toBe(true);
  });

  it("does not blame a hidden box for a target with no box (display:none)", async () => {
    // Its rect is all zeros, at the window's top-left, which is outside a box far down the page.
    await load(S("") + F + `<div id="box" style="height:300px;overflow:hidden"><div id="t" style="display:none">gone</div>${F}</div>`);
    expect((await scroll()).code).not.toBe("OverflowHiddenAncestor");
  });

  it("on a locked page judges the auto box below by the 'nearest' scroll it will get, not by a centred one", async () => {
    // The locked window was scrolled by script, so #app shows from far above the window to below it. Centred in
    // #app the target would be on screen; aligned 'nearest' it lands at #app's bottom, below the window.
    await load(S("html{overflow:hidden}#app{height:3000px;overflow:auto}") + `<div id="app">${F}${F}${T}</div>` + F);
    // Scrolled so #app's middle, 1500px down it, sits a little inside the window.
    await evaluateInTab(`document.scrollingElement.scrollTop = 1500 - innerHeight / 2; 1`, null, PORT);
    const r = await scroll();
    expect(r.code).toBe("OverflowHiddenAncestor");
    expect(await evaluateInTab(`document.querySelector('#app').scrollTop`, null, PORT)).toBe(0);
  });

  it("judges a hidden box under transform:scale by what it shows on screen", async () => {
    // 300px tall in its own units, 150px on screen; the target is 400px down, 200px on screen, below what it shows.
    await load(S("") + `<div style="transform:scale(0.5);transform-origin:0 0"><div id="box" style="height:300px;overflow:hidden"><div style="height:400px"></div>${T}${F}</div></div>`);
    const r = await scroll();
    expect(r.code).toBe("OverflowHiddenAncestor");
    expect((await where()).box).toBe(0);
  });

  it("does not scroll a locked page to clear a band over the target", async () => {
    await load(S("body{overflow:hidden}#bar{position:fixed;top:0;left:0;right:0;height:60px;background:#333}") + `<div id="bar"></div><div style="height:100px"></div>${T}${F}`);
    // Put the target under the bar: the page cannot be scrolled by a person, so it is moved here by script.
    await evaluateInTab(`document.scrollingElement.scrollTop = 80; 1`, null, PORT);
    const r = await scroll();
    expect(r.ok).toBe(true);
    expect((await where()).scrollY).toBe(80);
  });
});
