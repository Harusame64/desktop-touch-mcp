/**
 * Internal #460: DESKTOP_TOUCH_OCR_LANG sets the OCR language for every road (mouse_click({text}), discover's OCR lane,
 * screenshot without ocrLanguage). Unset, or set to a language Windows has no OCR pack for, the locale's — the user's
 * decision, 2026-12-01.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

const { exeOutput } = vi.hoisted(() => ({ exeOutput: { value: "", queue: [] as string[] } }));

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
            child.stdout.emit("data", Buffer.from(exeOutput.queue.length > 0 ? exeOutput.queue.shift()! : exeOutput.value, "utf8"));
            child.emit("close", 0);
          });
        },
      });
      child.kill = () => {};
      return child;
    },
  };
});

const { runOcr, detectOcrLanguage, OCR_LANGUAGE_ENV, ocrLanguageConfigNotice, ocrLanguageWarning, _resetOcrLanguageUsedForTest } = await import("../../src/engine/ocr-bridge.js");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
const localePrimary = Intl.DateTimeFormat().resolvedOptions().locale.split("-")[0]!.toLowerCase();
const saved = process.env[OCR_LANGUAGE_ENV];

describe("the OCR language from DESKTOP_TOUCH_OCR_LANG (internal #460)", () => {
  beforeEach(() => { _resetOcrLanguageUsedForTest(); exeOutput.queue = []; });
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
    process.env[OCR_LANGUAGE_ENV] = "en-us";
    expect(detectOcrLanguage()).toBe("en-US"); // canonicalised
  });

  it("set, but an OCR showed Windows has no pack for it: the locale's from then on", async () => {
    process.env[OCR_LANGUAGE_ENV] = "ko-KR";
    expect(detectOcrLanguage()).toBe("ko-KR");
    exeOutput.value = '{"language":"ja","words":[]}';
    await runOcr(PNG, detectOcrLanguage());
    expect(detectOcrLanguage()).toBe(localePrimary);
  });

  it("no notice when unset, or when the setting is in use", async () => {
    delete process.env[OCR_LANGUAGE_ENV];
    expect(ocrLanguageConfigNotice()).toBeNull();
    process.env[OCR_LANGUAGE_ENV] = "en-US";
    expect(ocrLanguageConfigNotice()).toBeNull();
  });

  it("a malformed setting is said on every read with the server's language (win2 / /code-review on #1106)", async () => {
    process.env[OCR_LANGUAGE_ENV] = "en_US";
    expect(ocrLanguageConfigNotice()).toMatch(/^ocr_language_config_ignored: DESKTOP_TOUCH_OCR_LANG='en_US' is not a language tag/);
    exeOutput.value = `{"language":"${localePrimary}","words":[]}`;
    await runOcr(PNG, detectOcrLanguage());
    expect(ocrLanguageWarning(detectOcrLanguage())).toMatch(/^ocr_language_config_ignored/);
  });

  it("a missing pack: the first read says ocr_language_fallback, every later one the notice", async () => {
    process.env[OCR_LANGUAGE_ENV] = "ko-KR";
    // Read with another language's engine, then (asked for the locale's) with the locale's own: not tied to this
    // machine's locale (/code-review on #1106).
    exeOutput.queue = ['{"language":"ja","words":[]}', `{"language":"${localePrimary}","words":[]}`];
    await runOcr(PNG, "ko-KR");
    expect(ocrLanguageWarning("ko-KR")).toMatch(/^ocr_language_fallback/);
    await runOcr(PNG, detectOcrLanguage());
    expect(ocrLanguageWarning(detectOcrLanguage())).toMatch(/no OCR engine for DESKTOP_TOUCH_OCR_LANG='ko-KR'.*restart the server/);
  });

  it("a tag Windows would refuse never reaches it: not well-formed, so the locale's from the start (/code-review on #1106)", () => {
    process.env[OCR_LANGUAGE_ENV] = "en-US-US";
    expect(detectOcrLanguage()).toBe(localePrimary);
    expect(ocrLanguageConfigNotice()).toMatch(/'en-US-US' is not a language tag/);
  });

  it("an implied script counts too: zh-TW (Hant) read by zh-Hans-CN is dropped (/code-review on #1106)", async () => {
    process.env[OCR_LANGUAGE_ENV] = "zh-TW";
    exeOutput.value = '{"language":"zh-Hans-CN","words":[]}';
    await runOcr(PNG, detectOcrLanguage());
    expect(detectOcrLanguage()).toBe(localePrimary);
  });

  it("Norwegian 'no' read by Windows' 'nb' engine is kept, and no fallback is warned (/code-review on #1106)", async () => {
    process.env[OCR_LANGUAGE_ENV] = "no-NO";
    exeOutput.value = '{"language":"nb-NO","words":[]}';
    await runOcr(PNG, detectOcrLanguage());
    expect(detectOcrLanguage()).toBe("no-NO");
    expect(ocrLanguageWarning("no-NO")).toBeNull();
  });

  it("a well-formed tag Windows still refuses fails with an error naming the setting; nothing is dropped", async () => {
    process.env[OCR_LANGUAGE_ENV] = "en-US";
    exeOutput.value = '{"error":"The parameter is incorrect."}';
    await expect(runOcr(PNG, detectOcrLanguage())).rejects.toThrow(/Windows OCR refused DESKTOP_TOUCH_OCR_LANG='en-US'/);
    expect(detectOcrLanguage()).toBe("en-US");
  });

  it("extensions and variants are left out of the tag win-ocr is given", () => {
    process.env[OCR_LANGUAGE_ENV] = "en-US-posix";
    expect(detectOcrLanguage()).toBe("en-US");
    process.env[OCR_LANGUAGE_ENV] = "ja-JP-u-ca-japanese";
    expect(detectOcrLanguage()).toBe("ja-JP");
  });

  it("read by an engine of another script: dropped (zh-Hant by zh-Hans-CN)", async () => {
    process.env[OCR_LANGUAGE_ENV] = "zh-Hant";
    exeOutput.value = '{"language":"zh-Hans-CN","words":[]}';
    await runOcr(PNG, detectOcrLanguage());
    expect(detectOcrLanguage()).toBe(localePrimary);
  });

  it("read by an engine of the same language in another region: kept (/code-review on #1106)", async () => {
    process.env[OCR_LANGUAGE_ENV] = "en-US";
    exeOutput.value = '{"language":"en-GB","words":[]}';
    await runOcr(PNG, detectOcrLanguage());
    expect(detectOcrLanguage()).toBe("en-US");
  });

  it("set, and read by its own engine: kept", async () => {
    process.env[OCR_LANGUAGE_ENV] = "en";
    exeOutput.value = '{"language":"en-US","words":[]}';
    await runOcr(PNG, detectOcrLanguage());
    expect(detectOcrLanguage()).toBe("en");
  });
});
