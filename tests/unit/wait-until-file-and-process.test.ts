/**
 * Public #1069 — wait_until(file_contains) and wait_until(process_exited).
 *
 * file_contains reads a real file the test writes to (no mock), so the byte offsets, encodings and partial lines are
 * the ones the probe really sees. process_exited waits for a real child process; win32 is mocked for the window and
 * start-time reads, which are Windows-only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const wins: Array<{ title: string; hwnd: bigint }> = [];
const pidOf = new Map<bigint, number>();
const startTime = new Map<number, number>();
vi.mock("../../src/engine/win32.js", () => ({
  enumWindowsInZOrder: () => wins,
  getWindowProcessId: (h: bigint) => pidOf.get(h) ?? 0,
  getProcessIdentityByPid: (pid: number) => ({ pid, processName: "", processStartTimeMs: startTime.get(pid) ?? 0 }),
}));
vi.mock("../../src/engine/uia-bridge.js", () => ({ getElementBounds: async () => ({ found: null }) }));
vi.mock("../../src/engine/cdp-bridge.js", () => ({ evaluateInTab: async () => null, portForTab: () => 9222, listTabsLight: async () => [] }));

import { waitUntilHandler } from "../../src/tools/wait-until.js";

type Reply = { ok: boolean; code?: string; observed?: Record<string, unknown>; suggest?: string[]; context?: Record<string, unknown> };
const parse = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[0]!.text!) as Reply;
const wait = (condition: string, target: Record<string, unknown>, timeoutMs = 1500) =>
  waitUntilHandler({ condition, target, timeoutMs, intervalMs: 50 } as never).then(parse);
const later = (ms: number, fn: () => void) => setTimeout(fn, ms);

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "wu1069-")); wins.length = 0; pidOf.clear(); startTime.clear(); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("wait_until(file_contains)", () => {
  it("waits for a line written after the wait starts, and answers it with the offset after it", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "boot\nready\n");
    later(150, () => appendFileSync(f, "avm_trace: shot 1\nother\n"));
    const r = await wait("file_contains", { path: f, pattern: "shot" });
    expect(r.ok).toBe(true);
    expect(r.observed).toEqual({ path: f, matchedLine: "avm_trace: shot 1", offset: "boot\nready\navm_trace: shot 1\n".length });
  });

  it("does not answer a line that was already there, unless fromOffset is 0", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "ready\n");
    expect((await wait("file_contains", { path: f, pattern: "ready" }, 400)).code).toBe("WaitTimeout");
    const r = await wait("file_contains", { path: f, pattern: "ready", fromOffset: 0 });
    expect(r.observed?.matchedLine).toBe("ready");
  });

  it("goes on from the offset it answered: the next wait finds the next line", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "shot 1\nshot 2\n");
    const a = await wait("file_contains", { path: f, pattern: "shot", fromOffset: 0 });
    const b = await wait("file_contains", { path: f, pattern: "shot", fromOffset: a.observed!.offset });
    expect([a.observed?.matchedLine, b.observed?.matchedLine]).toEqual(["shot 1", "shot 2"]);
  });

  it("matches a regex, and drops a CRLF's carriage return", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "x\r\nlevel=3 done\r\n");
    const r = await wait("file_contains", { path: f, pattern: "^level=\\d+ done$", regex: true, fromOffset: 0 });
    expect(r.observed).toMatchObject({ matchedLine: "level=3 done", offset: "x\r\nlevel=3 done\r\n".length });
  });

  it("reads a UTF-16LE file by its byte-order mark, from the start and from the middle", async () => {
    const f = join(dir, "ps.log");
    writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("開始\n", "utf16le")]));
    later(150, () => appendFileSync(f, Buffer.from("完了 ok\n", "utf16le")));
    const mid = await wait("file_contains", { path: f, pattern: "完了" });
    expect(mid.observed?.matchedLine).toBe("完了 ok");
    const start = await wait("file_contains", { path: f, pattern: "開始", fromOffset: 0 });
    expect(start.observed).toMatchObject({ matchedLine: "開始", offset: 2 + Buffer.byteLength("開始\n", "utf16le") });
  });

  it("keeps a UTF-8 character split across two writes whole", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "");
    const bytes = Buffer.from("完了\n");
    later(100, () => appendFileSync(f, bytes.subarray(0, 2)));
    later(250, () => appendFileSync(f, bytes.subarray(2)));
    expect((await wait("file_contains", { path: f, pattern: "完了" })).observed?.matchedLine).toBe("完了");
  });

  it("sees a last line that has no newline yet", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "");
    later(100, () => appendFileSync(f, "prompt> "));
    expect((await wait("file_contains", { path: f, pattern: "prompt>" })).observed?.matchedLine).toBe("prompt> ");
  });

  it("waits for a file that does not exist yet", async () => {
    const f = join(dir, "late.log");
    later(150, () => writeFileSync(f, "started\n"));
    expect((await wait("file_contains", { path: f, pattern: "started" })).observed?.matchedLine).toBe("started");
  });

  it("reads a file that was truncated (rotated) again from its start", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "a very long line from the previous run\n");
    later(150, () => writeFileSync(f, "new run ok\n"));
    expect((await wait("file_contains", { path: f, pattern: "ok" })).observed?.matchedLine).toBe("new run ok");
  });

  it("cuts a long line to 500 characters", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "hit " + "x".repeat(2000) + "\n");
    const line = (await wait("file_contains", { path: f, pattern: "hit", fromOffset: 0 })).observed?.matchedLine as string;
    expect(line.length).toBe(501);
    expect(line.endsWith("…")).toBe(true);
  });

  it("at the deadline says how far it read, and how to go on from there", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "one\n");
    const r = await wait("file_contains", { path: f, pattern: "never", fromOffset: 0 }, 300);
    expect(r.code).toBe("WaitTimeout");
    expect(r.context?.lastLook).toEqual({ why: "no_match", offset: 4 });
    expect(r.suggest?.[0]).toContain("target.fromOffset");
  });

  it("at the deadline says when the file never appeared", async () => {
    const r = await wait("file_contains", { path: join(dir, "none.log"), pattern: "x" }, 300);
    expect(r.context?.lastLook).toEqual({ why: "file_not_found" });
    expect(r.suggest?.[0]).toContain("target.path");
  });

  it("keeps byte-exact offsets on a log that is not UTF-8 (CP932), so the next wait finds the next line", async () => {
    const f = join(dir, "sjis.log");
    writeFileSync(f, Buffer.concat([Buffer.from([0x8a, 0x4a, 0x8e, 0x6e, 0x0a]), Buffer.from("hit one\nhit two\n")]));
    const a = await wait("file_contains", { path: f, pattern: "hit", fromOffset: 0 });
    expect(a.observed?.offset).toBe(13);
    expect((await wait("file_contains", { path: f, pattern: "hit", fromOffset: 13 })).observed?.matchedLine).toBe("hit two");
  });

  it("reads a log rewritten in place with longer content again from its start", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "old\n");
    later(150, () => writeFileSync(f, "new run line that is long ok\n"));
    expect((await wait("file_contains", { path: f, pattern: "new run" })).observed?.matchedLine).toBe("new run line that is long ok");
  });

  it("does not match half a line cut by a read chunk", async () => {
    const f = join(dir, "big.log");
    writeFileSync(f, "x".repeat((1 << 20) - 4) + "\nabcdef\n");
    const r = await wait("file_contains", { path: f, pattern: "^abc", regex: true, fromOffset: 0 });
    expect(r.observed).toMatchObject({ matchedLine: "abcdef", offset: (1 << 20) - 3 + 7 });
    expect((await wait("file_contains", { path: f, pattern: "^abc$", regex: true, fromOffset: 0 }, 400)).code).toBe("WaitTimeout");
  });

  it("does not match a line still being written", async () => {
    const f = join(dir, "app.log");
    writeFileSync(f, "");
    later(100, () => { appendFileSync(f, "level=3"); setTimeout(() => appendFileSync(f, "5 done\n"), 5); });
    const r = await wait("file_contains", { path: f, pattern: "^level=3", regex: true });
    expect(r.observed?.matchedLine).toBe("level=35 done");
  });

  it("goes through a large backlog within the wait", async () => {
    const f = join(dir, "huge.log");
    // 30 MB before the line: at 1 MiB a look it would take about 30 looks, more than this wait has.
    writeFileSync(f, ("filler line\n".repeat(2_500_000)) + "the one\n");
    expect((await wait("file_contains", { path: f, pattern: "the one", fromOffset: 0 }, 1000)).observed?.matchedLine).toBe("the one");
  });

  it("lets go of a line with no newline longer than 1 MiB, and finds what follows it", async () => {
    const f = join(dir, "oneline.json");
    const long = "y".repeat(3 << 20);
    writeFileSync(f, long + "\nhit\n");
    const r = await wait("file_contains", { path: f, pattern: "hit", fromOffset: 0 }, 3000);
    expect(r.observed).toMatchObject({ matchedLine: "hit", offset: long.length + 5 });
  });

  it("does not take the rest of a let-go long line for a line of its own", async () => {
    const f = join(dir, "oneline.json");
    writeFileSync(f, "x".repeat(2 << 20) + "ready\nready\n");
    const r = await wait("file_contains", { path: f, pattern: "^ready$", regex: true, fromOffset: 0 }, 3000);
    expect(r.observed).toMatchObject({ matchedLine: "ready", offset: (2 << 20) + 12 });
  });

  it("waits for the header of a log empty when the wait starts, so a UTF-16LE mark written later is read", async () => {
    const f = join(dir, "late16.log");
    writeFileSync(f, "");
    later(100, () => appendFileSync(f, Buffer.from([0xff])));
    later(200, () => appendFileSync(f, Buffer.concat([Buffer.from([0xfe]), Buffer.from("ready\n", "utf16le")])));
    expect((await wait("file_contains", { path: f, pattern: "ready" })).observed?.matchedLine).toBe("ready");
  });

  it("keeps a UTF-16LE newline split across writes after a let-go long line", async () => {
    const f = join(dir, "long16.log");
    writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("x".repeat(1_100_000), "utf16le"), Buffer.from([0x0a])]));
    later(150, () => appendFileSync(f, Buffer.concat([Buffer.from([0x00]), Buffer.from("ready\n", "utf16le")])));
    const r = await wait("file_contains", { path: f, pattern: "^ready$", regex: true, fromOffset: 0 }, 3000);
    expect(r.observed?.matchedLine).toBe("ready");
  });

  it("keeps a UTF-16LE newline split across writes where the long line is let go of", async () => {
    // 1.4 MB: the second read ends on the lone 0x0A and is where the line passes 1 MiB.
    const f = join(dir, "long16b.log");
    writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("x".repeat(700_000), "utf16le"), Buffer.from([0x0a])]));
    later(150, () => appendFileSync(f, Buffer.concat([Buffer.from([0x00]), Buffer.from("ready\n", "utf16le")])));
    const r = await wait("file_contains", { path: f, pattern: "^ready$", regex: true, fromOffset: 0 }, 3000);
    expect(r.observed?.matchedLine).toBe("ready");
  });

  it("does not take what is kept of a let-go line for an unterminated last line", async () => {
    const f = join(dir, "long16c.log");
    writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("x".repeat(1_100_000), "utf16le")]));
    expect((await wait("file_contains", { path: f, pattern: "^$", regex: true, fromOffset: 0 }, 600)).code).toBe("WaitTimeout");
  });

  it("reads a one-byte status file that cannot be the start of a byte-order mark", async () => {
    const f = join(dir, "status");
    writeFileSync(f, "1");
    expect((await wait("file_contains", { path: f, pattern: "1", fromOffset: 0 })).observed).toMatchObject({ matchedLine: "1", offset: 1 });
  });

  it.each([
    [{ pattern: "x" }, "target.path and target.pattern"],
    [{ path: "relative.log", pattern: "x" }, "absolute path"],
    [{ path: "__DIR__", pattern: "x" }, "a folder"],
    [{ path: "__FILE__", pattern: "(", regex: true }, "not a valid regular expression"],
  ])("refuses bad arguments at once: %j", async (target, words) => {
    const f = join(dir, "app.log");
    writeFileSync(f, "");
    const t = JSON.parse(JSON.stringify(target).replace("__DIR__", dir.replace(/\\/g, "\\\\")).replace("__FILE__", f.replace(/\\/g, "\\\\")));
    const r = await wait("file_contains", t);
    expect(r.ok).toBe(false);
    expect(r.code).toBe("InvalidArgs");
    expect(JSON.stringify(r)).toContain(words);
  });
});

describe("wait_until(process_exited)", () => {
  const child = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });

  it("answers when the process exits, without an exit code it cannot read", async () => {
    const c = child();
    later(200, () => c.kill());
    const r = await wait("process_exited", { pid: c.pid }, 3000);
    expect(r.ok).toBe(true);
    expect(r.observed).toMatchObject({ pid: c.pid, exited: true, exitCode: null });
    expect(r.observed?.exitCodeUnavailable).toContain("did not start");
  });

  it("times out while the process runs, and says so", async () => {
    const c = child();
    try {
      const r = await wait("process_exited", { pid: c.pid }, 300);
      expect(r.code).toBe("WaitTimeout");
      expect(r.context?.lastLook).toEqual({ why: "process_running", pid: c.pid });
    } finally { c.kill(); }
  });

  it("waits for the process that owns a window named by its title", async () => {
    const c = child();
    wins.push({ title: "Ruffle - game.swf", hwnd: 7n });
    pidOf.set(7n, c.pid!);
    later(200, () => c.kill());
    expect((await wait("process_exited", { windowTitle: "Ruffle" }, 3000)).observed?.pid).toBe(c.pid);
  });

  it("counts a pid the OS gave to a newer process as gone", async () => {
    const c = child();
    try {
      startTime.set(c.pid!, 1000);
      later(150, () => startTime.set(c.pid!, 2000));
      expect((await wait("process_exited", { pid: c.pid }, 3000)).ok).toBe(true);
    } finally { c.kill(); }
  });

  it("refuses a pid outside what the OS can name, rather than waiting on it", async () => {
    expect((await wait("process_exited", { pid: 3_000_000_000 })).code).toBe("InvalidArgs");
  });

  it("says the window closed as it was found when its process reads as 0", async () => {
    wins.push({ title: "Ruffle - gone.swf", hwnd: 9n });
    const r = await wait("process_exited", { windowTitle: "Ruffle" });
    expect(r.code).toBe("WindowNotFound");
    expect(JSON.stringify(r)).toContain("closed");
  });

  it("refuses a title no window carries, and no target", async () => {
    expect((await wait("process_exited", { windowTitle: "Nope" })).code).toBe("WindowNotFound");
    expect((await wait("process_exited", {})).code).toBe("InvalidArgs");
  });
});
