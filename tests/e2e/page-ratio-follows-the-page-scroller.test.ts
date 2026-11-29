/**
 * internal #437 — `pageRatio` is the target's place in the page's content, where the page is the document when it
 * scrolls, and body or an app shell when they scroll it instead. scroll(action:'smart') and browser_overview
 * (browserGetInteractiveHandler) share the rule.
 *
 * MEASURED on main a27fbd8e / 50f2e356 (mac, and win2 through the MCP tool): pageRatio was
 * `(scrollY + rect.top) / documentElement.scrollHeight`. With body as the scroller scrollY stays 0, and the answer was
 * 0.466 (win2) for a target at 0.497 of body's content; an #app{overflow:auto} shell gave the same.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { launchChrome, tryFindChrome, type ChromeInstance } from "./helpers/chrome-launcher.js";
import { evaluateInTab, disconnectAll } from "../../src/engine/cdp-bridge.js";
import { smartScrollHandler } from "../../src/tools/smart-scroll.js";
import { browserGetInteractiveHandler } from "../../src/tools/browser.js";
import { parsePayload } from "./helpers/wait.js";
import { jsLiteral } from "../../src/utils/js-literal.js";

const PORT = 9256;
const CHROME_AVAILABLE = tryFindChrome() !== null;
let chrome: ChromeInstance;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const F = `<div style="height:3000px">filler</div>`;
const T = `<a id="t" href="#t" style="display:block;height:40px">target</a>`;
const S = (css: string) => `<!doctype html><style>html,body{margin:0}${css}</style>`;

async function load(html: string) {
  await evaluateInTab(`document.open(); document.write(${jsLiteral(html)}); document.close(); delete document.visibilityState; scrollTo(0, 0); 1`, null, PORT);
  await evaluateInTab(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`, null, PORT);
}

async function smart() {
  return parsePayload(await smartScrollHandler({
    target: "#t", port: PORT, strategy: "cdp", direction: "into-view", inline: "center",
    maxDepth: 10, retryCount: 1, verifyWithHash: false, expandHidden: true,
  } as never)) as Record<string, unknown>;
}

async function overviewRatio(): Promise<number> {
  const r = await browserGetInteractiveHandler({ types: ["link"], inViewportOnly: false, maxResults: 50, port: PORT, includeContext: false });
  const text = (r.content[0] as { text: string }).text;
  // The items are the JSON array that opens a line of its own and closes before the next blank line.
  const m = /^\[[\s\S]*?^\]/m.exec(text);
  if (!m) throw new Error(`no items array in: ${text.slice(0, 200)}`);
  const items = JSON.parse(m[0]) as Array<{ selector: string; pageRatio: number }>;
  return items.find((i) => i.selector === "#t")!.pageRatio;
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

// The target's top is at 3000 of 6040px of content, its centre at 3020.
const TOP = 3000 / 6040, CENTRE = 3020 / 6040;

describe.skipIf(!CHROME_AVAILABLE)("pageRatio follows the box that scrolls the page", () => {
  const pages: Array<[string, string]> = [
    ["the document scrolls (unchanged)", S("") + F + T + F],
    ["body scrolls, html and body overflow:hidden", S("html,body{overflow:hidden;height:100%}") + F + T + F],
    ["body scrolls, overflow:auto", S("html{overflow:hidden}html,body{height:100%}body{overflow:auto}") + F + T + F],
    ["an app shell #app{overflow:auto} scrolls", S("html,body{overflow:hidden;height:100%}#app{height:100%;overflow:auto}") + `<div id="app">${F}${T}${F}</div>`],
  ];
  for (const [name, html] of pages) {
    it(`smart scroll: ${name}`, async () => {
      await load(html);
      const r = await smart();
      expect(r.ok).toBe(true);
      expect(r.pageRatio as number).toBeCloseTo(TOP, 2);
    });

    it(`browser_overview, before and after a scroll: ${name}`, async () => {
      await load(html);
      expect(await overviewRatio()).toBeCloseTo(CENTRE, 2);
      await smart();
      expect(await overviewRatio()).toBeCloseTo(CENTRE, 2);
    });
  }

  it("an inner list in an app shell is measured against the shell, the outermost box that scrolls", async () => {
    await load(S("html,body{overflow:hidden;height:100%}#app{height:100%;overflow:auto}#list{height:200px;overflow:auto}") + `<div id="app">${F}<div id="list">${F}${T}</div>${F}</div>`);
    const r = await smart();
    expect(r.ok).toBe(true);
    // Measured against the list alone it would be 3000 of 3040, near 1.
    expect(r.pageRatio as number).toBeGreaterThan(0.45);
    expect(r.pageRatio as number).toBeLessThan(0.55);
  });

  it("an app shell is the page under body's default margin, which gives the document a few px of room", async () => {
    await load(`<!doctype html><style>#app{height:100vh;overflow:auto}</style><div id="app">${F}${T}${F}</div>`);
    const r = await smart();
    expect(r.ok).toBe(true);
    expect(r.pageRatio as number).toBeCloseTo(TOP, 2);
  });

  // The page's own answer for the document frame, for the cells where the document is the page.
  const docRatio = () => evaluateInTab(`(() => { const b = document.querySelector('#t').getBoundingClientRect();
    return Math.max(0, Math.min(1, (b.top + b.height / 2 + scrollY) / document.documentElement.scrollHeight)); })()`, null, PORT) as Promise<number>;

  it("a small scroller on a page that fits the window is not the page", async () => {
    // The link is near the pre's top, so its place on the page is not 0 or 1: in the pre's 1000px it would be about 0.
    await load(S("") + `<div style="height:100px"></div><pre style="height:150px;overflow:auto;margin:0">${T}<div style="height:1000px"></div></pre><div style="height:100px"></div>`);
    expect(await overviewRatio()).toBeCloseTo(await docRatio(), 2);
  });

  it("a clamped paragraph (overflow:hidden) is not the page", async () => {
    await load(S("") + `<div style="height:100px"></div><p style="height:40px;overflow:hidden;margin:0">${T}<span style="display:block;height:200px"></span></p><div style="height:100px"></div>`);
    expect(await overviewRatio()).toBeCloseTo(await docRatio(), 2);
  });

  it("a window-tall overflow:hidden box that is not body is not the page", async () => {
    await load(S("") + `<div style="height:100vh;overflow:hidden"><div style="height:100px"></div>${T}${F}</div>`);
    expect(await overviewRatio()).toBeCloseTo(await docRatio(), 2);
  });

  it("of two page-sized scrollers the one with more room is the page, not the nearer", async () => {
    await load(S("html,body{overflow:hidden;height:100%}#app{height:100%;overflow:auto}#list{height:60vh;overflow:auto}") + `<div id="app">${F}<div id="list">${F}${T}</div>${F}</div>`);
    const r = await smart();
    expect(r.ok).toBe(true);
    // Measured against #list it would be near 1.
    expect(r.pageRatio as number).toBeGreaterThan(0.4);
    expect(r.pageRatio as number).toBeLessThan(0.6);
  });

  it("a window-tall overflow:hidden shell the page scrolls by script is the page", async () => {
    await load(S("html,body{overflow:hidden;height:100%}#app{height:100%;overflow:hidden}") + `<div id="app">${F}${T}${F}</div>`);
    await evaluateInTab(`document.querySelector('#app').scrollTop = 2800; 1`, null, PORT);
    expect(await overviewRatio()).toBeCloseTo(CENTRE, 2);
  });

  it("a shell under transform:scale is measured in window pixels", async () => {
    await load(S("html,body{overflow:hidden;height:100%}#app{height:100vh;overflow:auto;transform:scale(0.5);transform-origin:0 0}") + `<div id="app">${F}${T}${F}</div>`);
    await evaluateInTab(`document.querySelector('#app').scrollTop = 2800; 1`, null, PORT);
    expect(await overviewRatio()).toBeCloseTo(CENTRE, 2);
  });

  it("a scroller scaled down to less than half the window is not the page", async () => {
    // 100vh tall in its own units, a quarter of the window on screen (codex on #1064).
    await load(S("") + `<div style="height:100px"></div><div style="transform:scale(0.25);transform-origin:0 0;height:25vh"><div style="height:100vh;overflow:auto">${T}${F}${F}</div></div><div style="height:100px"></div>`);
    expect(await overviewRatio()).toBeCloseTo(await docRatio(), 2);
  });

  it("a named element standing in for document.scrollingElement does not change the page", async () => {
    await load(S("") + `<img name="scrollingElement" width="1" height="1">` + F + T + F);
    expect(await overviewRatio()).toBeCloseTo((3020 + 1) / 6041, 2);
  });

  it("an inner list on a page that scrolls is measured against the page, as before", async () => {
    await load(S("#list{height:200px;overflow:auto}") + F + `<div id="list">${F}${T}</div>` + F);
    const r = await smart();
    expect(r.ok).toBe(true);
    // The list's own scroll brings the target to its middle: 3000 + about 100 of 6200, not 3000 of the list's 3040.
    expect(r.pageRatio as number).toBeGreaterThan(0.45);
    expect(r.pageRatio as number).toBeLessThan(0.55);
  });
});
