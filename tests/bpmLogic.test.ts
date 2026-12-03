import assert from "node:assert/strict";
import test from "node:test";
import {
  buildEssentiaConsensus,
  buildTempoCnnEstimate,
  calculateIntervalStability,
  getTempoConfidenceLevel,
  mergeTempoAnalyses,
} from "../src/audio/bpmAnalysisMath";
import {
  getClickTempoBpm,
  getClickTempoOptions,
  getDetectorComparisonScores,
  getRecommendedClickSetup,
  getSingleTrackBpmCandidates,
  getSingleTrackBpmDecision,
} from "../src/audio/bpmCandidates";
import { analyzeSingleTrackChannels } from "../src/audio/singleTrackBpmCore";
import { getTempoRatio, resampleTempo } from "../src/audio/tempo";
import { createMetronomeSamples } from "../src/audio/metronome";
import { estimateAutoBeatSync } from "../src/audio/autoBeatSync";
import { createRunBar } from "../src/audio/runSoundtrack";
import { mixAudio } from "../src/audio/mix";

test("single-track candidates contain octave equivalents only", () => {
  assert.deepEqual(
    getSingleTrackBpmCandidates(120).map((candidate) => candidate.value),
    [60, 120, 240],
  );
});

test("confidence levels follow the Essentia multifeature guidance", () => {
  assert.equal(getTempoConfidenceLevel(null), "unavailable");
  assert.equal(getTempoConfidenceLevel(0.99), "very_low");
  assert.equal(getTempoConfidenceLevel(1.5), "low");
  assert.equal(getTempoConfidenceLevel(1.51), "good");
  assert.equal(getTempoConfidenceLevel(3.51), "excellent");
});

test("interval stability separates a steady pulse from tempo drift", () => {
  const steady = calculateIntervalStability([0.5, 0.501, 0.499, 0.5, 0.502]);
  const drifting = calculateIntervalStability([0.35, 0.45, 0.6, 0.75, 0.9]);

  assert.ok(steady !== null && steady > 0.95);
  assert.ok(drifting !== null && drifting < 0.3);
});

test("window consensus treats half-time and double-time as one tempo family", () => {
  const analysis = buildEssentiaConsensus([
    { bpm: 90, confidence: 2.8, intervalStability: 0.94 },
    { bpm: 180, confidence: 3, intervalStability: 0.96 },
    { bpm: 89.8, confidence: 2.6, intervalStability: 0.93 },
  ]);

  assert.ok(analysis);
  assert.ok(analysis.bpm !== null && Math.abs(analysis.bpm - 180) < 1);
  assert.equal(analysis.isReliable, true);
});

test("conflicting tempo families require manual confirmation", () => {
  const analysis = buildEssentiaConsensus([
    { bpm: 120, confidence: 4, intervalStability: 0.95 },
    { bpm: 180, confidence: 4, intervalStability: 0.95 },
    { bpm: 75, confidence: 4, intervalStability: 0.95 },
  ]);

  assert.ok(analysis);
  assert.equal(analysis.isReliable, false);
});

test("low-confidence consensus is never auto-accepted", () => {
  const analysis = buildEssentiaConsensus([
    { bpm: 172, confidence: 1.2, intervalStability: 0.98 },
    { bpm: 171.8, confidence: 1.3, intervalStability: 0.97 },
  ]);

  assert.ok(analysis);
  assert.equal(analysis.confidenceLevel, "low");
  assert.equal(analysis.isReliable, false);
});

test("TempoCNN aggregates octave-equivalent local estimates", () => {
  const estimate = buildTempoCnnEstimate([
    { bpm: 90, probability: 0.82 },
    { bpm: 180, probability: 0.88 },
    { bpm: 179, probability: 0.74 },
  ]);

  assert.ok(estimate);
  assert.ok(Math.abs(estimate.bpm - 180) <= 1);
  assert.ok(estimate.stability > 0.95);
  assert.equal(estimate.localEstimateCount, 3);
});

test("agreeing Essentia and TempoCNN results can promote a low result", () => {
  const primary = buildEssentiaConsensus([
    { bpm: 120, confidence: 1.2, intervalStability: 0.9 },
    { bpm: 120.4, confidence: 1.25, intervalStability: 0.92 },
  ]);
  const tempoCnn = buildTempoCnnEstimate([
    { bpm: 120, probability: 0.76 },
    { bpm: 121, probability: 0.72 },
    { bpm: 120, probability: 0.8 },
  ]);
  const merged = mergeTempoAnalyses(primary, tempoCnn);

  assert.ok(merged);
  assert.equal(merged.method, "essentia_tempocnn_hybrid");
  assert.equal(merged.detectorAgreement, true);
  assert.equal(merged.isReliable, true);
});

test("a reliable Essentia result still exposes both detectors after merging", () => {
  const primary = buildEssentiaConsensus([
    { bpm: 128, confidence: 4.2, intervalStability: 0.98 },
    { bpm: 128.2, confidence: 4, intervalStability: 0.97 },
  ]);
  const tempoCnn = buildTempoCnnEstimate([
    { bpm: 128, probability: 0.9 },
    { bpm: 129, probability: 0.86 },
  ]);
  const merged = mergeTempoAnalyses(primary, tempoCnn);
  const decision = getSingleTrackBpmDecision(merged);

  assert.ok(primary?.isReliable);
  assert.ok(merged);
  assert.equal(merged.method, "essentia_tempocnn_hybrid");
  assert.deepEqual(
    decision.detectors.map((detector) => detector.source),
    ["essentia", "tempocnn"],
  );
});

test("detector disagreement is never marked as reliable", () => {
  const primary = buildEssentiaConsensus([
    { bpm: 120, confidence: 1.4, intervalStability: 0.9 },
    { bpm: 120.2, confidence: 1.3, intervalStability: 0.9 },
  ]);
  const tempoCnn = buildTempoCnnEstimate([
    { bpm: 150, probability: 0.92 },
    { bpm: 150, probability: 0.9 },
  ]);
  const merged = mergeTempoAnalyses(primary, tempoCnn);

  assert.ok(merged);
  assert.equal(merged.detectorAgreement, false);
  assert.equal(merged.isReliable, false);
});

test("detector disagreement still produces a preselected audition candidate", () => {
  const primary = buildEssentiaConsensus([
    { bpm: 120, confidence: 1.1, intervalStability: 0.72 },
  ]);
  const tempoCnn = buildTempoCnnEstimate([
    { bpm: 150, probability: 0.9 },
    { bpm: 150, probability: 0.88 },
  ]);
  const merged = mergeTempoAnalyses(primary, tempoCnn);
  const decision = getSingleTrackBpmDecision(merged);

  assert.ok(merged);
  assert.equal(merged.detectorAgreement, false);
  assert.equal(decision.recommendedDetector, "tempocnn");
  assert.ok(
    decision.detectors.some(
      (detector) => detector.source === "essentia" && detector.bpm === 120,
    ),
  );
  assert.ok(
    decision.detectors.some(
      (detector) => detector.source === "tempocnn" && detector.bpm === 150,
    ),
  );
  assert.equal(
    decision.detectors.find((detector) => detector.source === "tempocnn")
      ?.recommended,
    true,
  );
});

test("the higher-confidence detector wins even when the other needs less stretch", () => {
  const primary = buildEssentiaConsensus([
    { bpm: 120, confidence: 1.5, intervalStability: 0.95 },
  ]);
  const tempoCnn = buildTempoCnnEstimate([
    { bpm: 150, probability: 0.35 },
    { bpm: 150, probability: 0.34 },
  ]);
  const merged = mergeTempoAnalyses(primary, tempoCnn);
  const decision = getSingleTrackBpmDecision(merged);

  assert.ok(merged);
  const scores = getDetectorComparisonScores(merged);
  assert.equal(merged.detectorAgreement, false);
  assert.ok(scores.essentia > scores.tempocnn);
  assert.ok(scores.essentia >= 0 && scores.essentia <= 1);
  assert.ok(scores.tempocnn >= 0 && scores.tempocnn <= 1);
  assert.equal(decision.recommendedDetector, "essentia");
  assert.equal(
    decision.detectors.find((detector) => detector.source === "essentia")
      ?.recommended,
    true,
  );
});

test("target cadence recommends a click relationship without changing the detector BPM", () => {
  const options = getClickTempoOptions(60, 180);

  assert.deepEqual(
    options.filter((option) => !option.advanced).map((option) => option.relation),
    ["1:1", "2:1", "3:1"],
  );
  assert.deepEqual(
    options.filter((option) => option.advanced).map((option) => option.relation),
    ["3:2"],
  );
  assert.equal(
    options.find((option) => option.relation === "3:1")?.recommended,
    true,
  );
  assert.equal(
    options.find((option) => option.relation === "3:1")?.bpm,
    180,
  );
});

test("click relationships derive metronome tempo from an unchanged song pulse", () => {
  assert.equal(getClickTempoBpm(60, "1:1"), 60);
  assert.equal(getClickTempoBpm(60, "2:1"), 120);
  assert.equal(getClickTempoBpm(60, "3:1"), 180);
  assert.equal(getClickTempoBpm(60, "3:2"), 90);
  assert.equal(getClickTempoBpm(120, "3:1"), 360);
});

test("3:1 remains available across the detector BPM range", () => {
  const options = getClickTempoOptions(180, 180);

  assert.equal(
    options.find((option) => option.relation === "3:1")?.bpm,
    540,
  );
});

test("target cadence derives the song speed needed by the selected click relationship", () => {
  const sourceClickBpm = 150;
  const targetCadence = 180;
  const tempoRatio = getTempoRatio(sourceClickBpm, targetCadence);

  assert.equal(tempoRatio, 1.2);
  assert.equal(sourceClickBpm * tempoRatio, targetCadence);
  assert.equal(getTempoRatio(720, 180), 0.25);
});

test("target cadence selects a relationship within the highest-confidence detector", () => {
  const recommendation = getRecommendedClickSetup(
    [
      {
        source: "essentia",
        bpm: 60,
        comparisonScore: 0.82,
        recommended: true,
      },
      {
        source: "tempocnn",
        bpm: 90,
        comparisonScore: 0.48,
        recommended: false,
      },
    ],
    180,
  );

  assert.ok(recommendation);
  assert.equal(recommendation.source, "essentia");
  assert.equal(recommendation.relation, "3:1");
  assert.equal(recommendation.clickBpm, 180);
});

test("detector confidence wins before an exact cadence match from a weaker model", () => {
  const recommendation = getRecommendedClickSetup(
    [
      {
        source: "essentia",
        bpm: 50,
        comparisonScore: 0.51,
        recommended: true,
      },
      {
        source: "tempocnn",
        bpm: 95,
        comparisonScore: 0.5,
        recommended: false,
      },
    ],
    190,
  );

  assert.ok(recommendation);
  assert.equal(recommendation.source, "essentia");
  assert.equal(recommendation.relation, "3:1");
  assert.equal(recommendation.clickBpm, 150);
});

test("strong consistent TempoCNN estimates work without a classic result", () => {
  const tempoCnn = buildTempoCnnEstimate([
    { bpm: 174, probability: 0.84 },
    { bpm: 174, probability: 0.86 },
    { bpm: 175, probability: 0.81 },
  ]);
  const merged = mergeTempoAnalyses(null, tempoCnn);

  assert.ok(merged);
  assert.equal(merged.method, "tempocnn");
  assert.equal(merged.isReliable, true);
});

test("analysis core detects a synthetic 120 BPM pulse train", async () => {
  const sampleRate = 44100;
  const samples = new Float32Array(sampleRate * 12);
  const beatLength = sampleRate / 2;
  const clickLength = Math.round(sampleRate * 0.025);

  for (let beatStart = 0; beatStart < samples.length; beatStart += beatLength) {
    for (let i = 0; i < clickLength && beatStart + i < samples.length; i += 1) {
      const envelope = Math.exp(-i / (sampleRate * 0.004));
      samples[beatStart + i] =
        Math.sin((2 * Math.PI * 1000 * i) / sampleRate) * envelope;
    }
  }

  const analysis = await analyzeSingleTrackChannels({
    channels: [samples],
    sampleRate,
  });
  const octaveEquivalent = [60, 120, 240].some(
    (bpm) => analysis.bpm !== null && Math.abs(analysis.bpm - bpm) <= 2,
  );

  assert.equal(octaveEquivalent, true, `detected ${analysis.bpm ?? "no BPM"}`);
});

test("offered patterns can reach the requested cadence without clamping", () => {
  for (const song of [40, 79.9, 95.1, 175, 240]) {
    for (const target of [40, 99.5, 170, 240]) {
      const options = getClickTempoOptions(song, target);
      assert.equal(options.filter((option) => option.recommended).length, 1);
      for (const option of options) {
        assert.equal(option.bpm, getClickTempoBpm(song, option.relation));
        assert.ok(Math.abs(getTempoRatio(option.bpm, target) * option.bpm - target) < 1e-9);
      }
    }
  }
  assert.equal(getClickTempoOptions(180, 90).find((item) => item.recommended)?.relation, "1:2");
  assert.equal(getClickTempoBpm(95.1, "1:2"), 47.55);
  // 150 BPM is a smaller pitch shift to 124 BPM than 100 BPM.
  assert.equal(getClickTempoOptions(100, 124).find((item) => item.recommended)?.relation, "3:2");
});

test("fractional click intervals stay on the absolute beat grid", () => {
  const rate = 8000;
  const bpm = 183;
  const samples = createMetronomeSamples(60, rate, {
    targetBpm: bpm, offsetMs: 5, volume: 1, accentEvery: 0, clickStyle: "soft",
  });
  for (let beat = 0; beat < bpm; beat += 1) {
    const start = 40 + Math.round(beat * rate * 60 / bpm);
    assert.equal(samples[start - 1], 0);
    assert.notEqual(samples[start], 0);
  }
});

test("small tempo changes still resample and export uses the preview's gain order", () => {
  const context = {
    createBuffer(numberOfChannels: number, length: number, sampleRate: number) {
      const data = new Float32Array(length);
      return { numberOfChannels, length, sampleRate, getChannelData: () => data };
    },
  } as unknown as AudioContext;
  const song = context.createBuffer(1, 8000, 8000);
  assert.equal(resampleTempo(context, song, 1.0005).length, 7996);
  assert.equal(resampleTempo(context, song, 1), song);
  for (let i = 0; i < song.length; i++) song.getChannelData(0)[i] = Math.sin(i / 4);
  const ratio = 0.337;
  const preview = resampleTempo(context, song, ratio, 2000);
  assert.equal(preview.length, 2000);
  assert.deepEqual(preview.getChannelData(0), resampleTempo(context, song, ratio).getChannelData(0).subarray(0, 2000));
  const click = context.createBuffer(1, 8000, 8000);
  song.getChannelData(0)[0] = -0.25;
  click.getChannelData(0)[0] = 0.75;
  const mixed = mixAudio(context, song, click, 0.5, 2);
  assert.equal(mixed.getChannelData(0)[0], 0.625);
});

test("run soundtrack bars follow the absolute frame grid across fractional cadences", () => {
  const context = soundtrackContext(11025);
  for (const bpm of [40, 137.4, 183, 240]) {
    let frames = 0;
    for (let i = 0; i < 9; i++) {
      frames += createRunBar(context, bpm, "pulse", i).length;
      assert.equal(frames, Math.round((i + 1) * 4 * context.sampleRate * 60 / bpm));
    }
  }
});

test("all three scores loop cleanly, preserve headroom and vary over eight bars", () => {
  const context = soundtrackContext(12000);
  const styles = ["drift", "pulse", "drive"] as const;
  const firstBars = styles.map((style) => {
    const first = createRunBar(context, 180, style, 0).getChannelData(0);
    // At a cadence with an integral frame count the repeating phrase is bit-identical.
    assert.deepEqual(first, createRunBar(context, 180, style, 8).getChannelData(0));
    assert.notDeepEqual(first, createRunBar(context, 180, style, 1).getChannelData(0));
    for (let bar = 0; bar < 8; bar++) {
      for (const bpm of [40, 180, 240]) {
        const audio = createRunBar(context, bpm, style, bar).getChannelData(0);
        assert.equal(audio[0], 0);
        assert.equal(audio.at(-1), 0);
        let energy = 0;
        let peak = 0;
        for (const sample of audio) {
          peak = Math.max(peak, Math.abs(sample));
          energy += sample * sample;
        }
        assert.ok(peak < 1, `${style}, bar ${bar}, ${bpm} BPM peaks at ${peak}`);
        assert.ok(Math.sqrt(energy / audio.length) > 0.04);
        for (let beat = 0; beat < 4; beat++) {
          const offset = Math.round(beat * context.sampleRate * 60 / bpm);
          const transient = audio.subarray(offset, offset + context.sampleRate * 0.035);
          assert.ok(transient.some((sample) => Math.abs(sample) > 0.1));
        }
      }
    }
    return first;
  });
  assert.notDeepEqual(firstBars[0], firstBars[1]);
  assert.notDeepEqual(firstBars[1], firstBars[2]);
  assert.notDeepEqual(firstBars[2], firstBars[0]);
});

function soundtrackContext(sampleRate: number): BaseAudioContext {
  return {
    sampleRate,
    createBuffer(numberOfChannels: number, length: number, rate: number) {
      assert.equal(numberOfChannels, 1);
      assert.equal(rate, sampleRate);
      const data = new Float32Array(length);
      return { length, getChannelData: () => data };
    },
  } as unknown as BaseAudioContext;
}

test("beat alignment anchors half-time and cross-rhythms to the song's first actual pulse, including anti-phase stereo", () => {
  const sampleRate = 22050;
  const offsetSec = 0.083;
  const bpm = 120;
  const length = sampleRate * 8;
  const left = new Float32Array(length);
  for (let onset = offsetSec; onset < 8; onset += 60 / bpm) {
    const start = Math.round(onset * sampleRate);
    for (let i = 0; i < 0.02 * sampleRate && start + i < length; i++) {
      const t = i / sampleRate;
      left[start + i] = Math.exp(-t * 130) * Math.cos(2 * Math.PI * 440 * t);
    }
  }
  const right = left.map((v) => -v);
  const audio = {
    sampleRate, length, numberOfChannels: 2, getChannelData: (i: number) => i ? right : left,
  } as AudioBuffer;
  const target = 172;
  for (const clicksPerBeat of [0.5, 1, 1.5, 2, 3]) {
    const speed = target / (bpm * clicksPerBeat);
    const sync = estimateAutoBeatSync(audio, speed, target, bpm);
    assert.ok(sync);
    const period = 60 / target;
    const error = Math.abs(sync.offsetMs / 1000 - offsetSec / speed) % period;
    assert.ok(Math.min(error, period - error) < 0.012, `incorrect alignment for ${clicksPerBeat} clicks per beat`);
  }
});
