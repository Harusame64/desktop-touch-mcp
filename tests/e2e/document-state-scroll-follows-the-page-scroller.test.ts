/**
 * internal #439 — desktop_state includeDocument (and get_document_state, which share DOCUMENT_STATE_JS) keeps `scroll`
 * as the document's and adds `pageScroll {box, y, maxY}` when the content at the window's centre scrolls in body or an
 * app shell, by the page frame of pageRatio (#1064).
 *
 * MEASURED on main 93778d5b (mac): body or #app scrolled 2000 of 5531px answered scroll y 0, maxY 0, and nothing else.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { launchChrome, tryFindChrome, type ChromeInstance } from "./helpers/chrome-launcher.js";
import { evaluateInTab, disconnectAll } from "../../src/engine/cdp-bridge.js";
import { getDocumentStateHandler } from "../../src/tools/desktop-state.js";
import { jsLiteral } from "../../src/utils/js-literal.js";

const PORT = 9258;
const CHROME_AVAILABLE = tryFindChrome() !== null;
let chrome: ChromeInstance;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const F = `<div style="height:3000px">filler</div>`;
const S = (css: string) => `<!doctype html><style>html,body{margin:0}${css}</style>`;

async function load(html: string, scroll: string) {
  await evaluateInTab(`document.open(); document.write(${jsLiteral(html)}); document.close(); scrollTo(0, 0); ${scroll}; 1`, null, PORT);
  await evaluateInTab(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`, null, PORT);
}

type Scroll = { x: number; y: number; maxY: number };
async function state(): Promise<{ scroll: Scroll; pageScroll?: { box: string; y: number; maxY: number } }> {
  const r = await getDocumentStateHandler({ port: PORT });
  return JSON.parse((r.content[0] as { text: string }).text);
}

const innerHeight = () => evaluateInTab(`innerHeight`, null, PORT) as Promise<number>;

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

const HIDDEN = "html,body{overflow:hidden;height:100%}";
const SHELL = HIDDEN + "#app{height:100%;overflow:auto}";

describe.skipIf(!CHROME_AVAILABLE)("desktop_state adds pageScroll when body or an app shell scrolls the page", () => {
  it("the document scrolls: scroll as before, no pageScroll", async () => {
    await load(S("") + F + F, "scrollTo(0, 2000)");
    const s = await state();
    expect(s.scroll.y).toBe(2000);
    expect(s.scroll.maxY).toBe(6000 - await innerHeight());
    expect(s.pageScroll).toBeUndefined();
  });

  it("body scrolls (overflow:hidden, scrolled by script): scroll stays the document's, pageScroll is body", async () => {
    await load(S(HIDDEN) + F + F, "document.body.scrollTop = 2000");
    const s = await state();
    expect(s.scroll).toEqual({ x: 0, y: 0, maxY: 0 });
    expect(s.pageScroll).toEqual({ box: "body", y: 2000, maxY: 6000 - await innerHeight() });
  });

  it("body overflow:auto scrolls, not scrolled yet: pageScroll is body at 0", async () => {
    await load(S("html{overflow:hidden}html,body{height:100%}body{overflow:auto}") + F + F, "");
    expect((await state()).pageScroll).toEqual({ box: "body", y: 0, maxY: 6000 - await innerHeight() });
  });

  it("an overflow:hidden body not scrolled yet cannot be scrolled by a person: no pageScroll", async () => {
    await load(S(HIDDEN) + F + F, "");
    expect((await state()).pageScroll).toBeUndefined();
  });

  it("an app shell #app{overflow:auto} scrolls: pageScroll is #app", async () => {
    await load(S(SHELL) + `<div id="app">${F}${F}</div>`, "document.querySelector('#app').scrollTop = 2000");
    expect((await state()).pageScroll).toEqual({ box: "#app", y: 2000, maxY: 6000 - await innerHeight() });
  });

  it("an app shell under body's default margin: scroll keeps the document's few px, pageScroll is the shell", async () => {
    await load(`<!doctype html><style>#app{height:100vh;overflow:auto}</style><div id="app">${F}${F}</div>`, "document.querySelector('#app').scrollTop = 2000");
    const s = await state();
    expect(s.scroll.maxY).toBe(16);
    expect(s.pageScroll).toEqual({ box: "#app", y: 2000, maxY: 6000 - await innerHeight() });
  });

  it("a fixed backdrop over the window's centre does not hide the app shell under it", async () => {
    await load(S(SHELL) + `<div id="app">${F}${F}</div><div style="position:fixed;inset:0;background:rgba(0,0,0,.3)"></div>`,
      "document.querySelector('#app').scrollTop = 2000");
    expect((await state()).pageScroll?.box).toBe("#app");
  });

  it("of a modal with a little overflow over the shell, the shell with more room is pageScroll", async () => {
    await load(S(SHELL + "#m{position:fixed;top:20vh;left:0;right:0;height:60vh;overflow:auto}") +
      `<div id="app">${F}${F}</div><div id="m"><div style="height:calc(60vh + 50px)"></div></div>`,
      "document.querySelector('#app').scrollTop = 2000");
    expect((await state()).pageScroll).toEqual({ box: "#app", y: 2000, maxY: 6000 - await innerHeight() });
  });

  it("a scaled modal is ranked by its room on screen, not in its own units", async () => {
    // The shell has 6000 - ih of room. The modal, at scale(.6), has 7000 in its own units (more than the shell) and
    // 4200 on screen (less).
    await load(S(SHELL + "#m{position:fixed;top:0;left:0;right:0;height:100vh;overflow:auto;transform:scale(0.6)}") +
      `<div id="app">${F}${F}</div><div id="m"><div style="height:calc(100vh + 7000px)"></div></div>`,
      "document.querySelector('#app').scrollTop = 2000");
    expect((await state()).pageScroll?.box).toBe("#app");
  });

  it("a small list under the window's centre is not the page", async () => {
    // 200px tall across the centre, with 8800px of room against body's (50vh - 100) + 200 + 3000 of content.
    await load(S("html{overflow:hidden}html,body{height:100%}body{overflow:auto}#list{height:200px;overflow:auto}") +
      `<div style="height:calc(50vh - 100px)"></div><div id="list"><div style="height:9000px"></div></div>${F}`,
      "document.querySelector('#list').scrollTop = 500");
    expect((await state()).pageScroll?.box).toBe("body");
  });

  it("a page that fits the window: nothing to scroll, no pageScroll", async () => {
    await load(S("") + `<div style="height:100px">short</div>`, "");
    const s = await state();
    expect(s.scroll).toEqual({ x: 0, y: 0, maxY: 0 });
    expect(s.pageScroll).toBeUndefined();
  });

  it("an app shell inside an open shadow root is pageScroll", async () => {
    await load(S(HIDDEN) + `<my-app style="display:block;height:100%"></my-app>`,
      `const r = document.querySelector('my-app').attachShadow({ mode: 'open' });
       r.innerHTML = '<main style="display:block;height:100vh;overflow:auto"><div style="height:6000px"></div></main>';
       r.querySelector('main').scrollTop = 2000`);
    expect((await state()).pageScroll).toEqual({ box: "main", y: 2000, maxY: 6000 - await innerHeight() });
  });

  it("an unscrolled overflow:hidden body with more room does not hide the shell inside it", async () => {
    await load(S(HIDDEN + "body{position:relative}#app{height:80%;overflow:auto}") +
      `<div id="app"><div style="height:3000px"></div></div><div style="position:absolute;top:0;height:9000px;width:1px"></div>`,
      "document.querySelector('#app').scrollTop = 500");
    expect((await state()).pageScroll?.box).toBe("#app");
    expect((await state()).pageScroll?.y).toBe(500);
  });

  it("a scaled shell answers its own scrollTop, what a caller sets it to", async () => {
    await load(S(HIDDEN + "#app{height:100vh;overflow:auto;transform:scale(0.8)}") + `<div id="app">${F}${F}</div>`,
      "document.querySelector('#app').scrollTop = 2000");
    expect((await state()).pageScroll).toEqual({ box: "#app", y: 2000, maxY: 6000 - await innerHeight() });
  });

  it("an id that is not a plain CSS name is escaped", async () => {
    await load(S(SHELL.replace("#app", "#\\:r1\\:")) + `<div id=":r1:">${F}${F}</div>`,
      "document.getElementById(':r1:').scrollTop = 2000");
    const box = (await state()).pageScroll?.box as string;
    expect(await evaluateInTab(`document.querySelector(${jsLiteral(box)}).id`, null, PORT)).toBe(":r1:");
  });

  it("named elements do not stand in for the document's members", async () => {
    await load(S(SHELL) + `<img name="elementsFromPoint"><img name="body"><div id="app">${F}${F}</div>`,
      "document.querySelector('#app').scrollTop = 2000");
    expect((await state()).pageScroll?.box).toBe("#app");
  });
});
