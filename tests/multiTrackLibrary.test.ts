import { renderExecutableMixPlan } from "../src/audio/renderExecutableMixPlan";

import assert from "node:assert/strict";
import test from "node:test";
import {
  createStandardizedBpmCandidates,
  parseStandardizedTrackCadence,
  readRunTempoWavMetadata,
} from "../src/audio/standardizedTrackLibrary";
import { audioBufferToWavBlob } from "../src/audio/exportWav";
import { detectEmbeddedClick } from "../src/audio/detectEmbeddedClick";
import { analyzeMusicalKey } from "../src/audio/analyzeMusicalKey";
import { addMetronomeGrid } from "../src/audio/createClickSamples";
import {
  buildRunningPlanFromSettings,
  DEFAULT_RUNNING_PLAN_SETTINGS,
  getRequestedDurationMinutes,
  MAX_MULTI_TRACK_DURATION_MIN,
} from "../src/domain/runningPlanBuilder";
import type {
  OpenAISelectionPlan,
  RunningPlan,
  TrackFeature,
} from "../src/domain/mixTypes";
import { buildExecutableMixPlan } from "../src/planning/buildExecutableMixPlan";
import { scoreTrackForSegment } from "../src/planning/scoreCandidates";
import { getTopCandidatesBySegment } from "../src/planning/scoreCandidates";
import { createPlanningBpmCandidates, getTrackTempo, setManualTrackBpm } from "../src/planning/trackTempo";
import { analyzeLibraryCoverage } from "../src/planning/analyzeLibraryCoverage";
import { createMixPlanVariants } from "../src/planning/createMixPlanVariants";
import {
  moveSelection, summarizePlayback,
} from "../src/planning/editSelectionPlan";
import {
  createMultiTrackDefaultName,
  normalizeMultiTrackWavFileName,
} from "../src/utils/multiTrackExport";

const runningPlan: RunningPlan = {
  planId: "test",
  title: "Test run",
  totalDurationSec: 120,
  segments: [
    {
      segmentId: "steady",
      name: "steady",
      startSec: 0,
      endSec: 120,
      targetCadence: 180,
      targetEnergyRange: { min: 40, max: 70 },
      maxStretchPercent: 5,
    },
  ],
};

test("multi-track export name uses plan mode, time, and planning direction", () => {
  assert.equal(
    createMultiTrackDefaultName("Constant", 15 * 60, "Balanced"),
    "Constant_15min_Balanced",
  );
  assert.equal(
    createMultiTrackDefaultName("Intervals", 30 * 60 + 15, "Energy flow"),
    "Intervals_30m15s_Energy-flow",
  );
  assert.equal(
    normalizeMultiTrackWavFileName(
      "Constant/15min:Balanced",
      "Constant_15min_Balanced.wav",
    ),
    "Constant_15min_Balanced.wav",
  );
});

test("standardized cadence is read from Single Track output names", () => {
  assert.equal(parseStandardizedTrackCadence("Morning Run_180bpm.wav"), 180);
  assert.equal(parseStandardizedTrackCadence("Tempo_172.5BPM.WAV"), 172.5);
  assert.equal(parseStandardizedTrackCadence("Morning Run.wav"), null);
  assert.equal(parseStandardizedTrackCadence("Morning Run_300bpm.wav"), null);
});

test("musical key analysis recognizes a synthetic C major triad", () => {
  const sampleRate = 11025;
  const samples = new Float32Array(sampleRate * 12);
  const frequencies = [261.6256, 329.6276, 391.9954];
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = frequencies.reduce(
      (sum, frequency) => sum + Math.sin((2 * Math.PI * frequency * index) / sampleRate),
      0,
    ) / frequencies.length;
  }
  const audioBuffer = {
    sampleRate,
    duration: samples.length / sampleRate,
    length: samples.length,
    numberOfChannels: 1,
    getChannelData: () => samples,
  } as AudioBuffer;

  const result = analyzeMusicalKey(audioBuffer);
  assert.equal(result?.tonic, "C");
  assert.equal(result?.mode, "major");
});

test("standardized tracks expose only their authoritative 1:1 cadence", () => {
  assert.deepEqual(createStandardizedBpmCandidates(180), [
    { bpm: 180, interpretation: "1:1" },
  ]);
});

test("standardized blocks keep their embedded click instead of adding one", () => {
  const track = createTrack("standardized", 180);
  const plan = buildExecutableMixPlan({
    runningPlan,
    tracks: [track],
    selectionPlan: createSelectionPlan(track.trackId),
    crossfadeSec: 6,
    allowLoop: true,
  });

  assert.ok(plan.blocks.length > 0);
  assert.ok(plan.blocks.every((block) => block.metronome.enabled === false));
});

test("click detector marks a repeating sharp click as suspected", () => {
  const sampleRate = 12_000;
  const channel = new Float32Array(sampleRate * 20);
  addMetronomeGrid({
    outputChannels: [channel],
    sampleRate,
    startSec: 0,
    endSec: 20,
    targetCadence: 180,
    clickStyle: "sharp_beep",
    clickVolume: 1,
    accentEvery: 0,
    gain: 1,
  });
  const audioBuffer = {
    duration: 20,
    length: channel.length,
    sampleRate,
    numberOfChannels: 1,
    getChannelData: () => channel,
  } as unknown as AudioBuffer;

  const detection = detectEmbeddedClick(audioBuffer, 180);
  assert.equal(detection.status, "suspected");
  assert.ok(detection.confidence >= 0.58);
});

test("raw blocks still receive a generated click", () => {
  const track = createTrack("raw", 180);
  const plan = buildExecutableMixPlan({
    runningPlan,
    tracks: [track],
    selectionPlan: createSelectionPlan(track.trackId),
    crossfadeSec: 6,
    allowLoop: true,
  });

  assert.ok(plan.blocks.length > 0);
  assert.ok(plan.blocks.every((block) => block.metronome.enabled === true));
});

test("tracks with an embedded click only cover BPM adjustments within 5%", () => {
  assert.equal(
    scoreTrackForSegment(createTrack("standardized", 160), runningPlan.segments[0]),
    null,
  );
  assert.equal(
    scoreTrackForSegment(createTrack("standardized", 140), runningPlan.segments[0]),
    null,
  );
  assert.equal(scoreTrackForSegment(createTrack("standardized", 170), runningPlan.segments[0]), null);
  assert.ok(scoreTrackForSegment(createTrack("standardized", 172), runningPlan.segments[0]));
  assert.ok(scoreTrackForSegment(createTrack("standardized", 180), runningPlan.segments[0]));
  assert.ok(scoreTrackForSegment(createTrack("raw", 140), runningPlan.segments[0]));

  const confirmedRaw = {
    ...createTrack("raw", 90),
    embeddedClickStatus: "confirmed" as const,
    bpmCandidates: [
      { bpm: 90, interpretation: "1:1" as const },
      { bpm: 180, interpretation: "2:1" as const },
    ],
  };
  assert.equal(scoreTrackForSegment(confirmedRaw, runningPlan.segments[0]), null);
});

test("cadence fit uses relative tempo change instead of absolute BPM difference", () => {
  const lowTarget = {
    ...runningPlan.segments[0],
    targetCadence: 100,
  };
  const highTarget = {
    ...runningPlan.segments[0],
    targetCadence: 200,
  };
  const lowScore = scoreTrackForSegment(createTrack("raw", 90), lowTarget);
  const highScore = scoreTrackForSegment(createTrack("raw", 180), highTarget);

  assert.ok(lowScore);
  assert.ok(highScore);
  assert.ok(Math.abs(lowScore.cadenceFitScore - highScore.cadenceFitScore) < 0.001);
});

test("renderer rejects a manually selected embedded-click track beyond 5%", () => {
  const track = createTrack("standardized", 160);
  const plan = buildExecutableMixPlan({
    runningPlan,
    tracks: [track],
    selectionPlan: createSelectionPlan(track.trackId),
    crossfadeSec: 6,
    allowLoop: true,
  });
  assert.deepEqual(plan.blocks, []);
});

test("empty segment selections do not crash or create invalid blocks", () => {
  const plan = buildExecutableMixPlan({
    runningPlan,
    tracks: [createTrack("raw", 180)],
    selectionPlan: { mixTitle: "Empty", segmentPlans: [{ segmentId: "steady", rankedTrackSelections: [] }] },
    crossfadeSec: 6,
    allowLoop: true,
  });

  assert.deepEqual(plan.blocks, []);
  assert.equal(plan.totalDurationSec, runningPlan.totalDurationSec);
});

test("blocks are clipped to the segment and crossfades really overlap", () => {
  const track = { ...createTrack("raw", 180), durationSec: 40 };
  const plan = buildExecutableMixPlan({
    runningPlan,
    tracks: [track],
    selectionPlan: createSelectionPlan(track.trackId),
    crossfadeSec: 6,
    allowLoop: true,
  });

  assert.ok(plan.blocks.length > 1);
  assert.equal(plan.blocks.at(-1)?.mixEndSec, 120);
  assert.equal(plan.totalDurationSec, 120);
  assert.ok(plan.blocks[1].mixStartSec < plan.blocks[0].mixEndSec);
  assert.ok(plan.blocks[1].transition.crossfadeWithPreviousSec > 0);
  assert.ok(plan.blocks.every((block) => block.sourceEndSec <= track.durationSec));
});

test("the final song can finish beyond the plan when trimming is disabled", () => {
  const track = { ...createTrack("raw", 180), durationSec: 150 };
  const plan = buildExecutableMixPlan({
    runningPlan,
    tracks: [track],
    selectionPlan: createSelectionPlan(track.trackId),
    crossfadeSec: 6,
    allowLoop: true,
    trimToPlanDuration: false,
  });

  assert.equal(plan.blocks.length, 1);
  assert.equal(plan.blocks[0].mixEndSec, 150);
  assert.equal(plan.blocks[0].sourceEndSec, 150);
  assert.equal(plan.totalDurationSec, 150);
});

test("progressive cadence is discretized into selectable fixed steps", () => {
  const plan = buildRunningPlanFromSettings({
    ...DEFAULT_RUNNING_PLAN_SETTINGS,
    mode: "progressive",
  });
  const progressiveSteps = plan.segments.filter((segment) =>
    segment.segmentId.startsWith("progressive-build-"),
  );

  assert.ok(progressiveSteps.length > 1);
  assert.ok(progressiveSteps.every((segment) => segment.cadenceRamp === undefined));
  for (let index = 1; index < progressiveSteps.length; index += 1) {
    assert.ok(
      Math.abs(progressiveSteps[index].targetCadence - progressiveSteps[index - 1].targetCadence) <= 5,
    );
  }
});

test("workout overflow is detected before renderer truncation", () => {
  const defaults = DEFAULT_RUNNING_PLAN_SETTINGS;
  const intervals = {
    ...defaults,
    mode: "interval" as const,
    interval: { ...defaults.interval, repeats: 13 },
  };
  assert.equal(getRequestedDurationMinutes(intervals), 62);
  assert.equal(buildRunningPlanFromSettings(intervals).totalDurationSec, 3600);
  assert.equal(getRequestedDurationMinutes({
    ...defaults,
    mode: "constant",
    constant: { ...defaults.constant, durationMin: 60 },
  }), MAX_MULTI_TRACK_DURATION_MIN);
  assert.equal(getRequestedDurationMinutes({
    ...defaults,
    mode: "custom",
    custom: { parts: defaults.custom.parts.map((part) => ({ ...part, durationMin: 20.5 })) },
  }), 61.5);
});

test("custom plan preserves part order, duration, type, and BPM", () => {
  const plan = buildRunningPlanFromSettings({
    ...DEFAULT_RUNNING_PLAN_SETTINGS,
    mode: "custom",
    custom: {
      parts: [
        { partId: "one", name: "warmup", durationMin: 3, bpm: 175 },
        { partId: "two", name: "tempo", durationMin: 4.5, bpm: 190 },
        { partId: "three", name: "cooldown", durationMin: 2, bpm: 180 },
      ],
    },
  });

  assert.equal(plan.totalDurationSec, 9.5 * 60);
  assert.deepEqual(plan.segments.map((segment) => segment.name), [
    "warmup", "tempo", "cooldown",
  ]);
  assert.deepEqual(plan.segments.map((segment) => segment.targetCadence), [
    175, 190, 180,
  ]);
});

test("RunTempo WAV metadata survives export and can drive folder import", async () => {
  const audioBuffer = {
    numberOfChannels: 1,
    sampleRate: 44_100,
    length: 1,
    getChannelData: () => new Float32Array([0]),
  } as AudioBuffer;
  const blob = audioBufferToWavBlob(audioBuffer, {
    runTempo: {
      version: 1,
      cadenceBpm: 176,
      clickEmbedded: true,
      clickStyle: "sharp",
      accentEvery: 2,
      clickVolume: 0.8,
      rawEnergyFeatures: { rms: 0.2, onsetDensity: 1.5, spectralCentroid: 0.4 },
    },
  });
  const file = Object.assign(blob, { name: "track-without-bpm.wav" }) as File;
  const metadata = await readRunTempoWavMetadata(file);

  assert.equal(metadata?.cadenceBpm, 176);
  assert.equal(metadata?.rawEnergyFeatures?.rms, 0.2);
});

test("coverage rejects locked-click stretches and warns above 15% for raw tracks", () => {
  const plan: RunningPlan = {
    planId: "coverage",
    title: "Coverage",
    totalDurationSec: 120,
    segments: [
      { ...runningPlan.segments[0], segmentId: "s170", endSec: 60, targetCadence: 170 },
      { ...runningPlan.segments[0], segmentId: "s220", startSec: 60, targetCadence: 220 },
    ],
  };
  const tracks = [createTrack("standardized", 170), createTrack("standardized", 172)];
  const candidateGroups = getTopCandidatesBySegment(tracks, plan, 10);
  const report = analyzeLibraryCoverage({ runningPlan: plan, tracks, candidateGroups });

  assert.deepEqual(report.missingCadences, [220]);
  assert.deepEqual(report.thinCadences, []);
  assert.deepEqual(report.riskyCadences, []);
  assert.equal(report.coveragePercent, 50);

  const rawTracks = [createTrack("raw", 170)];
  const rawCandidateGroups = getTopCandidatesBySegment(rawTracks, plan, 10);
  const rawReport = analyzeLibraryCoverage({
    runningPlan: plan,
    tracks: rawTracks,
    candidateGroups: rawCandidateGroups,
  });
  assert.deepEqual(rawReport.missingCadences, []);
  assert.deepEqual(rawReport.riskyCadences, [220]);
  assert.equal(rawReport.coveragePercent, 100);
});

test("three variants apply a global repeat gap across segment boundaries", () => {
  const plan: RunningPlan = {
    planId: "global-order",
    title: "Global order",
    totalDurationSec: 180,
    segments: ["a", "b", "c"].map((segmentId, index) => ({
      ...runningPlan.segments[0],
      segmentId,
      startSec: index * 60,
      endSec: (index + 1) * 60,
    })),
  };
  const tracks = [1, 2, 3, 4].map((index) => ({
    ...createTrack("standardized", 180),
    trackId: `track-${index}`,
    importKey: `track-${index}`,
    fileName: `Track ${index}_180bpm.wav`,
    relativePath: `Album ${index % 2}/Track ${index}_180bpm.wav`,
    normalizedEnergyScore: 35 + index * 15,
  }));
  const candidateGroups = getTopCandidatesBySegment(tracks, plan, 10);
  const variants = createMixPlanVariants({
    runningPlan: plan,
    tracks,
    candidateGroups,
    rules: {
      minRepeatGapTracks: 2,
      maxTracksPerSegment: 2,
      preferFolderVariety: true,
    },
  });

  assert.deepEqual(variants.map((variant) => variant.variantId), [
    "balanced",
    "energy",
    "variety",
  ]);

  for (const variant of variants) {
    const sequence = variant.selectionPlan.segmentPlans.flatMap((segment) =>
      segment.rankedTrackSelections.map((selection) => selection.trackId),
    );

    sequence.forEach((trackId, index) => {
      assert.ok(!sequence.slice(Math.max(0, index - 2), index).includes(trackId));
    });
  }
});

test("variant track counts adapt to each segment duration", () => {
  const plan: RunningPlan = {
    planId: "duration-aware",
    title: "Duration aware",
    totalDurationSec: 720,
    segments: [
      {
        ...runningPlan.segments[0],
        segmentId: "short",
        startSec: 0,
        endSec: 120,
      },
      {
        ...runningPlan.segments[0],
        segmentId: "long",
        startSec: 120,
        endSec: 720,
      },
    ],
  };
  const tracks = [1, 2, 3, 4, 5, 6].map((index) => ({
    ...createTrack("raw", 180),
    trackId: `duration-${index}`,
    importKey: `duration-${index}`,
    fileName: `Duration ${index}.wav`,
    durationSec: 180,
  }));
  const variants = createMixPlanVariants({
    runningPlan: plan,
    tracks,
    candidateGroups: getTopCandidatesBySegment(tracks, plan, 10),
    rules: {
      minRepeatGapTracks: 2,
      maxTracksPerSegment: 10,
      preferFolderVariety: true,
    },
  });

  for (const variant of variants) {
    const shortCount = variant.selectionPlan.segmentPlans.find(
      (segment) => segment.segmentId === "short",
    )?.rankedTrackSelections.length;
    const longCount = variant.selectionPlan.segmentPlans.find(
      (segment) => segment.segmentId === "long",
    )?.rankedTrackSelections.length;
    assert.equal(shortCount, 1);
    assert.ok((longCount ?? 0) >= 4);
  }
});

test("GPT preferred ranking guides all three variants", () => {
  const tracks = ["a", "b"].map((trackId) => ({
    ...createTrack("raw", 180),
    trackId,
    importKey: trackId,
    fileName: `${trackId}.wav`,
    durationSec: 180,
  }));
  const preferredSelectionPlan: OpenAISelectionPlan = {
    mixTitle: "GPT preference",
    segmentPlans: [
      {
        segmentId: "steady",
        rankedTrackSelections: ["b", "a"].map((trackId) => ({
          trackId,
          selectedBpmInterpretation: "1:1" as const,
          metronomePreference: {
            clickStyle: "sharp_beep" as const,
            clickVolume: 0.36,
            accentEvery: 4 as const,
          },
          reason: "GPT rank",
        })),
      },
    ],
  };
  const variants = createMixPlanVariants({
    runningPlan,
    tracks,
    candidateGroups: getTopCandidatesBySegment(tracks, runningPlan, 10),
    rules: {
      minRepeatGapTracks: 2,
      maxTracksPerSegment: 10,
      preferFolderVariety: true,
    },
    preferredSelectionPlan,
  });

  for (const variant of variants) {
    assert.equal(
      variant.selectionPlan.segmentPlans[0].rankedTrackSelections[0]?.trackId,
      "b",
    );
  }
});

test("drag reorder updates a segment deterministically", () => {
  const current = createPlanWithTrackIds(["a", "b"]);
  const moved = moveSelection(current, "steady", 1, 0);
  assert.deepEqual(
    moved.segmentPlans[0].rankedTrackSelections.map((item) => item.trackId),
    ["b", "a"],
  );
});

function createTrack(
  sourceKind: TrackFeature["sourceKind"],
  cadence: number,
): TrackFeature {
  return {
    trackId: `${sourceKind}-${cadence}`,
    importKey: `${sourceKind}-${cadence}`,
    fileName: `Track_${cadence}bpm.wav`,
    relativePath: null,
    sourceKind,
    embeddedCadenceBpm: sourceKind === "standardized" ? cadence : null,
    durationSec: 120,
    detectedBpm: cadence,
    bpmCandidates: [{ bpm: cadence, interpretation: "1:1" }],
    beatConfidence: sourceKind === "standardized" ? 1 : null,
    tempoStability: sourceKind === "standardized" ? 1 : null,
    rawEnergyFeatures: null,
    normalizedEnergyScore: 55,
  };
}

function createSelectionPlan(trackId: string): OpenAISelectionPlan {
  return {
    mixTitle: "Test mix",
    segmentPlans: [
      {
        segmentId: "steady",
        rankedTrackSelections: [
          {
            trackId,
            selectedBpmInterpretation: "1:1",
            metronomePreference: {
              clickStyle: "sharp_beep",
              clickVolume: 0.36,
              accentEvery: 4,
            },
            reason: "test",
          },
        ],
      },
    ],
  };
}

function createPlanWithTrackIds(trackIds: string[]): OpenAISelectionPlan {
  return {
    mixTitle: "Editable",
    segmentPlans: [
      {
        segmentId: "steady",
        rankedTrackSelections: trackIds.map((trackId) => ({
          trackId,
          selectedBpmInterpretation: "1:1" as const,
          metronomePreference: {
            clickStyle: "sharp_beep" as const,
            clickVolume: 0.36,
            accentEvery: 4 as const,
          },
          reason: "test",
        })),
      },
    ],
  };
}

test("exactly 5% adjustment is allowed in both directions", () => {
  const track = createTrack("standardized", 180);
  for (const targetCadence of [171, 189]) {
    const segment = { ...runningPlan.segments[0], targetCadence };
    assert.ok(scoreTrackForSegment(track, segment));
    const plan = buildExecutableMixPlan({
      runningPlan: { ...runningPlan, segments: [segment] },
      tracks: [track], selectionPlan: createSelectionPlan(track.trackId), crossfadeSec: 0, allowLoop: true,
    });
    assert.equal(plan.blocks.at(-1)?.mixEndSec, 120);
  }
});

test("crossfades share one click phase even with conflicting onset estimates", async () => {
  const track = { ...createTrack("raw", 180), durationSec: 7.17 };
  const plan = buildExecutableMixPlan({
    runningPlan: { ...runningPlan, totalDurationSec: 12, segments: [{ ...runningPlan.segments[0], endSec: 12 }] },
    tracks: [track], selectionPlan: createSelectionPlan(track.trackId), crossfadeSec: 2, allowLoop: true,
  });
  plan.blocks[0].metronome.offsetMs = 50;
  plan.blocks[1].metronome.offsetMs = -130;
  const sampleRate = 12000;
  const createBuffer = (numberOfChannels: number, length: number) => {
    const samples = new Float32Array(length);
    return { length, sampleRate, duration: length / sampleRate, numberOfChannels,
      getChannelData: () => samples } as unknown as AudioBuffer;
  };
  const source = createBuffer(1, track.durationSec * sampleRate);
  const args = {
    plan, trackAudioMap: { [track.trackId]: source },
    audioContext: { sampleRate, createBuffer } as unknown as BaseAudioContext,
    options: { masterGain: 1, normalizeSourceLoudness: false },
  };
  const full = (await renderExecutableMixPlan(args)).getChannelData(0);
  const grid = new Float32Array(full.length);
  addMetronomeGrid({ outputChannels: [grid], sampleRate, startSec: 0.05, endSec: 12,
    targetCadence: 180, clickStyle: "sharp_beep", accentEvery: 4, clickVolume: 0.36, gain: 1 });
  assert.ok(full.every((value, i) => Math.abs(value - grid[i]) < 1e-6));

  source.getChannelData(0).forEach((_, i, samples) => { samples[i] = 0.1 * Math.sin(i); });
  const rendered = await renderExecutableMixPlan(args);
  const excerpt = await renderExecutableMixPlan({ ...args, excerpt: { startSec: 5.06, durationSec: 4 } });
  const firstFrame = Math.round(5.06 * sampleRate);
  assert.deepEqual(excerpt.getChannelData(0), rendered.getChannelData(0).slice(firstFrame, firstFrame + excerpt.length));
  await assert.rejects(renderExecutableMixPlan({ ...args, trackAudioMap: {} }), /decoded/);
});

test("a shorter high-ranked track uses another eligible song before looping", () => {
  const durations = [10, 180, 180];
  const tracks = durations.map((durationSec, i) => ({ ...createTrack("raw", 180), trackId: String(i), durationSec }));
  const candidateGroups = getTopCandidatesBySegment(tracks, runningPlan, 10);
  const variants = createMixPlanVariants({
    runningPlan, tracks, candidateGroups,
    rules: { minRepeatGapTracks: 3, preferFolderVariety: false, maxTracksPerSegment: 10 },
    preferredSelectionPlan: createPlanWithTrackIds(["0", "1", "2"]),
  });
  for (const variant of variants) {
    const schedule = buildExecutableMixPlan({
      tracks, runningPlan, selectionPlan: variant.selectionPlan, allowLoop: true, crossfadeSec: 6,
    });
    assert.deepEqual(schedule.blocks.map((block) => block.trackId), ["0", "1"]);
    assert.equal(variant.summary.uniqueTrackCount, 2);
    assert.equal(variant.summary.repeatCount, 0);
  }
});

test("repeat protection uses the actual last song after looping a short library", () => {
  const plan: RunningPlan = {
    ...runningPlan, totalDurationSec: 54,
    segments: [
      { ...runningPlan.segments[0], segmentId: "first", startSec: 0, endSec: 43 },
      { ...runningPlan.segments[0], segmentId: "second", startSec: 43, endSec: 54 },
    ],
  };
  const tracks = ["a", "b"].map((trackId) => ({ ...createTrack("raw", 180), trackId, durationSec: 20 }));
  const candidateGroups = getTopCandidatesBySegment(tracks, plan, 10);
  for (const variant of createMixPlanVariants({
    tracks, runningPlan: plan, candidateGroups,
    rules: { minRepeatGapTracks: 3, preferFolderVariety: false, maxTracksPerSegment: 10 },
  })) {
    const schedule = buildExecutableMixPlan({
      runningPlan: plan, tracks, selectionPlan: variant.selectionPlan, allowLoop: true, crossfadeSec: 6,
    });
    assert.deepEqual(schedule.blocks.map((block) => block.trackId), ["a", "b", "a", "b"]);
    assert.equal(variant.summary.selectionCount, 4);
    assert.equal(variant.summary.repeatCount, 2);
  }
});

test("reordering a long song first counts only the songs that actually play", () => {
  const tracks = [10, 180].map((durationSec, i) => ({ ...createTrack("raw", 180), trackId: String(i), durationSec }));
  const plan = moveSelection(createPlanWithTrackIds(["0", "1"]), "steady", 1, 0);
  const schedule = buildExecutableMixPlan({
    runningPlan, tracks, selectionPlan: plan, allowLoop: true, crossfadeSec: 6,
  });
  const summary = summarizePlayback(schedule.blocks, getTopCandidatesBySegment(tracks, runningPlan, 10));
  assert.equal(summary.selectionCount, 1);
  assert.equal(summary.uniqueTrackCount, 1);
  assert.equal(summary.repeatCount, 0);
});

test("manual tempo recovers missing analysis and preserves embedded cadence and detector readings", () => {
  const missing: TrackFeature = { ...createTrack("raw", 180), detectedBpm: null, bpmCandidates: [] };
  const missingReport = analyzeLibraryCoverage({
    runningPlan, tracks: [missing], candidateGroups: getTopCandidatesBySegment([missing], runningPlan, 10),
  });
  assert.equal(missingReport.missingRawBpmCount, 1);
  assert.equal(missingReport.hasClickLockedTracks, false);
  const fixed = setManualTrackBpm(missing, 90);
  assert.equal(fixed.detectedBpm, null);
  assert.equal(fixed.manualBpm, 90);
  assert.equal(scoreTrackForSegment(fixed, runningPlan.segments[0])?.bestCandidateBpm, 180);
  assert.deepEqual(setManualTrackBpm(fixed, null).bpmCandidates, []);
  const embedded = createTrack("standardized", 180);
  assert.equal(setManualTrackBpm(embedded, 100), embedded);
  assert.equal(setManualTrackBpm(missing, 0), missing);
  const measured = createTrack("raw", 171);
  const restored = setManualTrackBpm(setManualTrackBpm(measured, 95), null);
  assert.equal(restored.bpmCandidates.find((candidate) => candidate.interpretation === "1:1")?.bpm, 171);
});

test("a 180 BPM raw source can run at 90 or 120 steps per minute without slowing the music", () => {
  const track = setManualTrackBpm(createTrack("raw", 180), 180);
  for (const [cadence, interpretation] of [[90, "1:2"], [120, "2:3"]] as const) {
    const segment = { ...runningPlan.segments[0], targetCadence: cadence };
    const candidate = scoreTrackForSegment(track, segment);
    assert.equal(candidate?.interpretation, interpretation);
    const selection = createSelectionPlan(track.trackId);
    selection.segmentPlans[0].rankedTrackSelections[0].selectedBpmInterpretation = interpretation;
    const plan = buildExecutableMixPlan({
      runningPlan: { ...runningPlan, segments: [segment] }, tracks: [track],
      crossfadeSec: 6, selectionPlan: selection, allowLoop: true,
    });
    assert.equal(plan.blocks[0].stretchDecision, "no_stretch");
    assert.equal(plan.blocks[0].stretchRatio, 1);
    assert.equal(getTrackTempo(track), 180, "phase analysis retains the actual source pulse");
  }
});

test("filename fallback covers both boundaries and remains editable independently of the click", () => {
  for (const cadence of [40, 40.1, 239.9, 240]) {
    const filenameBpm = parseStandardizedTrackCadence(`Track_${cadence}bpm.wav`);
    const track: TrackFeature = { ...createTrack("raw", cadence), detectedBpm: null, filenameBpm,
      bpmCandidates: createPlanningBpmCandidates(filenameBpm) };
    assert.equal(getTrackTempo(track), cadence);
    assert.equal(track.bpmCandidates.find((item) => item.interpretation === "1:1")?.bpm, cadence);
    assert.equal(getTrackTempo(setManualTrackBpm(setManualTrackBpm(track, 147), null)), cadence);
    assert.equal(getTrackTempo({ ...track, detectedBpm: 155 }), 155);
  }
  assert.equal(parseStandardizedTrackCadence("song_39.9bpm.wav"), null);
  assert.equal(parseStandardizedTrackCadence("song_240.1bpm.wav"), null);
});
