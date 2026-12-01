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
    exeOutput.value = '{"language":"ja","words":[]}';
    await runOcr(PNG, "ko-KR");
    expect(ocrLanguageWarning("ko-KR")).toMatch(/^ocr_language_fallback/);
    await runOcr(PNG, detectOcrLanguage());
    expect(ocrLanguageWarning(detectOcrLanguage())).toMatch(/no OCR engine for DESKTOP_TOUCH_OCR_LANG='ko-KR'.*restart the server/);
  });

  it("a tag Windows refuses: that read is made again with the locale's, and the tag is dropped (/code-review on #1106)", async () => {
    process.env[OCR_LANGUAGE_ENV] = "en-US-US";
    exeOutput.queue = ['{"error":"The parameter is incorrect."}', '{"language":"ja","words":[{"text":"A","bbox":{"x":0,"y":0,"width":5,"height":5}}]}'];
    const { words } = await runOcr(PNG, detectOcrLanguage());
    expect(words).toHaveLength(1);
    expect(detectOcrLanguage()).toBe(localePrimary);
    expect(ocrLanguageConfigNotice()).toMatch(/no OCR engine for DESKTOP_TOUCH_OCR_LANG='en-US-US'/);
    // A caller that asked for the refused tag before the drop is told on this very read (win2 on #1106).
    expect(ocrLanguageWarning("en-US-US")).toMatch(/^ocr_language_config_ignored/);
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
