/**
 * Internal #460: DESKTOP_TOUCH_OCR_LANG sets the OCR language for every road (mouse_click({text}), discover's OCR lane,
 * screenshot without ocrLanguage). Unset, or set to a language Windows has no OCR pack for, the locale's — the user's
 * decision, 2026-12-01.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

const { exeOutput } = vi.hoisted(() => ({ exeOutput: { value: "" } }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: () => true };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter; stderr: EventEmitter; stdin: EventEmitter & { write: () => boolean; end: () => void }; kill: () => void;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), {
        write: () => true,
        end: () => {
          queueMicrotask(() => {
            child.stdout.emit("data", Buffer.from(exeOutput.value, "utf8"));
            child.emit("close", 0);
          });
        },
      });
      child.kill = () => {};
      return child;
    },
  };
});

const { runOcr, detectOcrLanguage, OCR_LANGUAGE_ENV, _resetOcrLanguageUsedForTest } = await import("../../src/engine/ocr-bridge.js");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
const localePrimary = Intl.DateTimeFormat().resolvedOptions().locale.split("-")[0]!.toLowerCase();
const saved = process.env[OCR_LANGUAGE_ENV];

describe("the OCR language from DESKTOP_TOUCH_OCR_LANG (internal #460)", () => {
  beforeEach(() => _resetOcrLanguageUsedForTest());
  afterEach(() => {
    if (saved === undefined) delete process.env[OCR_LANGUAGE_ENV];
    else process.env[OCR_LANGUAGE_ENV] = saved;
  });

  it("unset: the locale's language", () => {
    delete process.env[OCR_LANGUAGE_ENV];
    expect(detectOcrLanguage()).toBe(localePrimary);
  });

  it("set: that language", () => {
    process.env[OCR_LANGUAGE_ENV] = "en-US";
    expect(detectOcrLanguage()).toBe("en-US");
  });

  it("set to something that is not a language tag: the locale's", () => {
    process.env[OCR_LANGUAGE_ENV] = "english please";
    expect(detectOcrLanguage()).toBe(localePrimary);
  });

  it("set, but an OCR showed Windows has no pack for it: the locale's from then on", async () => {
    process.env[OCR_LANGUAGE_ENV] = "ko-KR";
    expect(detectOcrLanguage()).toBe("ko-KR");
    exeOutput.value = '{"language":"ja","words":[]}';
    await runOcr(PNG, detectOcrLanguage());
    expect(detectOcrLanguage()).toBe(localePrimary);
  });

  it("set, and read by its own engine: kept", async () => {
    process.env[OCR_LANGUAGE_ENV] = "en";
    exeOutput.value = '{"language":"en-US","words":[]}';
    await runOcr(PNG, detectOcrLanguage());
    expect(detectOcrLanguage()).toBe("en");
  });
});
