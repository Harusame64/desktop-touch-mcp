/**
 * ocr-adapter.ts — Bridge from SoM pipeline output to CandidateProducer.
 *
 * Phase 1 of visual-gpu-dataplane-plan.md: fills the production gap where no
 * component ever calls CandidateProducer.ingest(). Reuses the existing
 * PrintWindow + win-ocr.exe pipeline as a stand-in detector+recognizer.
 *
 * Per-target isolation: one OcrVisualAdapter instance per targetKey.
 * Adapter owns its TrackStore/TemporalFusion/CandidateProducer triple so
 * tracks from Outlook do not collide with tracks from Chrome.
 *
 * Poll semantics:
 *   pollOnce(target) runs runSomPipeline() once, converts SomElements to
 *   ROIs, drives TrackStore for STABLE_AGE_THRESHOLD (=3) frames so the
 *   tracks promote to `stable`, drives TemporalFusion for stableConsecutive
 *   (=2) frames so text commits, then pushes the resulting UiEntityCandidate[]
 *   via pushDirtySignal.
 *
 *   When the caller (ocr-provider) already holds SomElement[] from a preceding
 *   runSomPipeline call, pass them as `preFetchedElements` — the adapter skips
 *   the duplicate runSomPipeline invocation, halving the per-see cost.
 *
 * The "3 synthesised frames" trick is deliberate: we have no real frame
 * source in Phase 1, so we simulate stability by calling update() with the
 * same ROIs three times in quick succession. The fusion/track store do not
 * know the difference. This is replaced by real per-frame ingestion in Phase 3.
 */

import { parseTargetHwnd, targetSessionKey, type TargetSpec } from "../world-graph/session-registry.js";
import type { UiEntityCandidate } from "./types.js";
import { TrackStore } from "./track-store.js";
import { TemporalFusion } from "./temporal-fusion.js";
import { CandidateProducer } from "./candidate-producer.js";
import { pushDirtySignal } from "./dirty-signal.js";
import type { SomElement, OcrDictionaryEntry } from "../ocr-bridge.js";
import { detectOcrLanguage } from "../ocr-bridge.js";
import { labelsOf } from "../../tools/_text-match.js";

/** Compute the targetKey that both visual-provider and pushDirtySignal use: the session's key (internal #215). */
export function targetKeyFromSpec(target: TargetSpec): string {
  return targetSessionKey(target);
}

export interface OcrVisualAdapterOptions {
  /** Min ms between pollOnce invocations for the same target (default 2000). */
  minPollIntervalMs?: number;
  /** Fusion stableConsecutive (default 2). */
  stableConsecutive?: number;
}

/**
 * Per-target adapter. Hold one instance per window/tab in a Map.
 */
export class OcrVisualAdapter {
  private readonly store: TrackStore;
  private readonly fusion: TemporalFusion;
  private readonly producer: CandidateProducer;
  private readonly targetKey: string;
  private readonly minPollIntervalMs: number;
  private lastPollMs = 0;
  // inFlight coalesces concurrent callers onto the same in-progress poll.
  // Debounce check (lastPollMs) happens BEFORE inFlight so that a concurrent
  // call within minPollIntervalMs is coalesced rather than silently dropped.
  // Debounce interval is measured from poll START, not completion.
  private inFlight: Promise<UiEntityCandidate[]> | null = null;

  constructor(
    target: TargetSpec,
    opts: OcrVisualAdapterOptions = {},
  ) {
    this.targetKey = targetKeyFromSpec(target);
    this.minPollIntervalMs = opts.minPollIntervalMs ?? 2000;

    const fusion = new TemporalFusion({
      stableConsecutive: opts.stableConsecutive ?? 2,
    });
    // CandidateProducer.create wires onEvict → producer.evict automatically.
    // The candidates name the same target the adapter is keyed by (internal #215, agy on #917): a
    // hex hwnd and a decimal one are one window, and an unusable hwnd beside a title is the title.
    const key = this.targetKey;
    const producerTarget = key.startsWith("tab:")
      ? { kind: "browserTab" as const, id: key.slice(4) }
      : { kind: "window" as const, id: key === "window:__default__" ? "@active" : key.replace(/^(?:window|title):/, "") };
    const { store, producer } = CandidateProducer.create(
      {}, // TrackStoreOptions — onEvict auto-wired by factory
      fusion,
      { target: producerTarget }
    );
    this.store = store;
    this.fusion = fusion;
    this.producer = producer;
  }

  /**
   * Drive one observation of the target window.
   *
   * 1. If preFetchedElements is provided, skip runSomPipeline (avoids double-cost).
   *    Otherwise call runSomPipeline → SomElement[].
   * 2. Map SomElements → ROIs (screen-absolute rects from el.region).
   * 3. Call TrackStore.update(rois, nowMs) THREE times with same rois
   *    (STABLE_AGE_THRESHOLD=3) so tracks promote from new→tracking→stable.
   * 4. For each stable track, match the best-IoU SomElement (skip if none).
   *    Call CandidateProducer.ingest() twice (stableConsecutive=2) to commit fusion.
   * 5. Push collected UiEntityCandidate[] via pushDirtySignal.
   *
   * Debounce: calls after inFlight completes within minPollIntervalMs are dropped.
   * Concurrent calls while inFlight is active are coalesced onto the same Promise.
   *
   * Returns [] on debounce, OCR failure, or zero stable candidates.
   * Never throws — OCR errors are swallowed and logged.
   */
  /**
   * @param preFetchedElements - When the caller already holds SomElement[] from a
   *   preceding runSomPipeline call, pass them here to skip a duplicate invocation.
   *   `dictionary` is ignored when preFetchedElements is provided.
   * @param preFetchedHwnd - The handle that same call resolved (ADR-029). Passed
   *   through to the candidates as `originHwnd` so the visual lane records the
   *   window its pixels came from, exactly as the OCR lane does; without it the
   *   visual lane would fall back to title matching at act time.
   */
  async pollOnce(
    target: TargetSpec,
    dictionary: OcrDictionaryEntry[] = [],
    preFetchedElements?: SomElement[],
    preFetchedHwnd?: string,
  ): Promise<UiEntityCandidate[]> {
    const now = Date.now();
    if (now - this.lastPollMs < this.minPollIntervalMs) return [];
    // Coalesce concurrent callers onto in-progress poll instead of starting a second one.
    if (this.inFlight) return this.inFlight;
    this.lastPollMs = now;

    this.inFlight = this._doPoll(target, dictionary, now, preFetchedElements, preFetchedHwnd)
      .finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async _doPoll(
    target: TargetSpec,
    dictionary: OcrDictionaryEntry[],
    nowMs: number,
    preFetchedElements: SomElement[] | undefined,
    preFetchedHwnd?: string,
  ): Promise<UiEntityCandidate[]> {
    let elements: SomElement[];
    // Only a window-kind candidate has a window rect for the viewport gate to
    // judge. A browser-tab target keeps its virtual-screen path even if a handle
    // happens to be available alongside the tab id.
    // ADR-036 — the PARSED handle, not the raw string. `originHwnd` decides whether the
    // reachability gate judges a window or the virtual screen (`desktop-register.ts`), so a value
    // this file has already refused to aim by (`"0"`, `"-1"`, anything unparseable) must not come
    // back here as the window a candidate came from — the read went to `@active` in that case
    // (2ゲート目の指摘: two sites of this were fixed, this was the third).
    const parsedHwnd = parseTargetHwnd(target);
    let originHwnd: string | undefined = target.tabId
      ? undefined
      : (parsedHwnd !== undefined ? parsedHwnd.toString() : preFetchedHwnd);

    if (preFetchedElements) {
      elements = preFetchedElements;
    } else {
      try {
        const { runSomPipeline } = await import("../ocr-bridge.js");
        // ADR-036 — shared parse; see `parseTargetHwnd`. Same value as `parsedHwnd` above, so
        // what the pipeline reads and what the candidates claim cannot disagree.
        const hwnd = parsedHwnd ?? null;
        const title = target.windowTitle ?? "@active";
        const result = await runSomPipeline(title, hwnd, detectOcrLanguage(), 2, "auto", false, dictionary);
        elements = labelsOf(result); // the labels the OCR lane offers (public #1088)
        if (!target.tabId) originHwnd = originHwnd ?? result.resolvedHwnd;
      } catch (err) {
        // Internal #247: a frozen window is skipped, not a failure to log on every poll.
        if ((err as { name?: unknown } | null)?.name !== "WindowFrozenError") {
          console.error("[ocr-adapter] runSomPipeline failed:", err);
        }
        return [];
      }
    }

    if (elements.length === 0) return [];

    // Stage 1: promote tracks to `stable` by feeding the same ROIs 3 times.
    // STABLE_AGE_THRESHOLD in TrackStore is 3. Use nowMs, nowMs+1, nowMs+2
    // so TemporalFusion's tsMs dedup does not reject the repeats.
    const rois = elements.map((e) => e.region);
    this.store.update(rois, nowMs);
    this.store.update(rois, nowMs + 1);
    this.store.update(rois, nowMs + 2);

    // Stage 2: match stable tracks back to their source SomElement via IoU.
    // TrackStore re-assigns the same trackId as long as IoU ≥ 0.3 — for stable
    // ROIs (same rois fed 3 times) this is effectively deterministic.
    const stableTracks = this.store.getStableTracks();
    if (stableTracks.length === 0) return [];

    // Stage 3: feed TemporalFusion via producer.ingest() twice to reach
    // stableConsecutive=2. tsMs must be strictly increasing per trackId across
    // passes (nowMs+10, nowMs+11) to avoid TemporalFusion's frame dedup.
    let candidates: UiEntityCandidate[] = [];
    for (let pass = 0; pass < 2; pass++) {
      const inputs = stableTracks.flatMap((track) => {
        // Skip any stable track whose ROI has no overlapping SomElement (IoU=0).
        // Falling back to an arbitrary elements[i] would publish wrong text.
        const el = findBestMatchingElement(track.roi, elements);
        if (!el) return [];
        return [{
          trackId: track.trackId,
          result: {
            text: el.text,
            confidence: el.confidence ?? 0.7,
            tsMs: nowMs + 10 + pass,
          },
        }];
      });
      if (inputs.length > 0) {
        candidates = this.producer.ingest(inputs);
      }
    }

    // ADR-029: stamp the window the pixels came from. Done here rather than in
    // CandidateProducer because the handle is a property of this observation, not
    // of the producer's long-lived target.
    if (originHwnd !== undefined) {
      candidates = candidates.map((c) => ({ ...c, originHwnd }));
    }

    // Stage 4: publish.
    if (candidates.length > 0) {
      pushDirtySignal(this.targetKey, candidates);
    }
    return candidates;
  }

  /**
   * Release TemporalFusion state for all stable tracks and reset the debounce
   * timer. Only stable tracks have fusion state (producer.ingest() guards on
   * track.state === "stable"), so new/tracking tracks need no explicit clear.
   *
   * TrackStore internal state is NOT reset here — the adapter is expected to be
   * discarded after dispose(). Do not re-use a disposed adapter; obtain a fresh
   * instance from getOcrVisualAdapter() instead.
   */
  dispose(): void {
    for (const t of this.store.getStableTracks()) {
      this.fusion.clear(t.trackId);
    }
    this.lastPollMs = 0;
  }
}

function iouOf(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): number {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const inter = ix * iy;
  if (inter === 0) return 0;
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

function findBestMatchingElement(
  roi: { x: number; y: number; width: number; height: number },
  elements: SomElement[],
): SomElement | undefined {
  let best: SomElement | undefined;
  let bestScore = 0;
  for (const e of elements) {
    const s = iouOf(roi, e.region);
    if (s > bestScore) { bestScore = s; best = e; }
  }
  return best;
}
