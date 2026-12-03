import { createRenderCheckpoint } from "./renderCheckpoint";
import type { ExecutableMixPlan } from "../domain/mixTypes";
import { addMetronomeGrid } from "./createClickSamples";
import { getBlockSourceGain } from "./gainEnvelope";
import type { MultiBlockRenderOptions, TrackAudioMap } from "./multiTrackTypes";

const DEFAULT_RENDER_OPTIONS: MultiBlockRenderOptions = {
  masterGain: 0.9,
  sourceGain: 0.85,
  metronomeGain: 1,
  preventClipping: true,
  normalizeSourceLoudness: true,
  targetSourceRms: 0.16,
  minSourceNormalizationGain: 0.45,
  maxSourceNormalizationGain: 2.5,
};

const MAX_LOUDNESS_ANALYSIS_SAMPLES = 500000;

type ResolvedRenderOptions = Omit<MultiBlockRenderOptions, "outputSampleRate"> & {
  outputSampleRate: number;
};

export async function renderExecutableMixPlan(args: {
  audioContext: BaseAudioContext;
  trackAudioMap: TrackAudioMap;
  plan: ExecutableMixPlan;
  options?: Partial<MultiBlockRenderOptions>;
  excerpt?: { startSec: number; durationSec: number };
  signal?: AbortSignal;
}): Promise<AudioBuffer> {
  const options = resolveRenderOptions(
    args.audioContext.sampleRate,
    args.options,
  );
  const totalDurationSec = getTotalDurationSec(args.plan);
  const startSec = args.excerpt?.startSec ?? 0;
  const endSec = Math.min(totalDurationSec, startSec + (args.excerpt?.durationSec ?? totalDurationSec));
  const firstFrame = Math.round(startSec * options.outputSampleRate);
  const outputLength = Math.ceil(endSec * options.outputSampleRate) - firstFrame;
  if (startSec < 0 || !Number.isFinite(outputLength) || outputLength <= 0) {
    throw new Error("Invalid render window.");
  }
  const blocks = args.plan.blocks.filter(
    (block) => block.mixStartSec < endSec && block.mixEndSec > startSec,
  );
  if (blocks.some((block) => !args.trackAudioMap[block.trackId])) {
    throw new Error("A selected track could not be decoded.");
  }
  const outputChannelCount = getOutputChannelCount(args.plan, args.trackAudioMap);
  const outputBuffer = args.audioContext.createBuffer(
    outputChannelCount,
    outputLength,
    options.outputSampleRate,
  );
  const outputChannels = Array.from(
    { length: outputChannelCount },
    (_, channel) => outputBuffer.getChannelData(channel),
  );
  const sourceGainByTrackId = getSourceGainByTrackId({
    plan: { ...args.plan, blocks },
    trackAudioMap: args.trackAudioMap,
    options,
  });

  // Integrate cadence over elapsed time. A crossfade shares its beat and
  // accent phase with both songs, even when the outgoing duration is off-grid.
  let origin = { timeSec: 0, beat: 0 };
  let previousHadGrid = false;
  let cadence = args.plan.blocks[0]?.targetCadence ?? 0;
  const cooperate = createRenderCheckpoint(args.signal);
  for (const block of args.plan.blocks) {
    if (block.metronome.enabled && !previousHadGrid) {
      origin = {
        timeSec: block.mixStartSec + getMetronomeOffsetSec(block.metronome.offsetMs),
        beat: 0,
      };
      cadence = block.targetCadence;
    } else if (block.targetCadence !== cadence) {
      origin = {
        timeSec: block.mixStartSec,
        beat: origin.beat + (block.mixStartSec - origin.timeSec) * cadence / 60,
      };
      cadence = block.targetCadence;
    }

    previousHadGrid = block.metronome.enabled;
    if (block.mixStartSec >= endSec || block.mixEndSec < startSec - 0.03) continue;
    const sourceBuffer = args.trackAudioMap[block.trackId];
    if (sourceBuffer) await renderSourceBlock({
      firstFrame,
      origin,
      cooperate,
      outputChannels,
      outputSampleRate: options.outputSampleRate,
      sourceBuffer,
      block,
      sourceGain: options.sourceGain * (sourceGainByTrackId.get(block.trackId) ?? 1),
    });

    if (block.metronome.enabled) {
      addMetronomeGrid({
        outputChannels,
        sampleRate: options.outputSampleRate,
        startSec: block.mixStartSec,
        endSec: block.mixEndSec,
        outputStartFrame: firstFrame,
        beatOrigin: origin,
        targetCadence: block.targetCadence,
        clickStyle: block.metronome.clickStyle,
        clickVolume: block.metronome.clickVolume,
        accentEvery: block.metronome.accentEvery,
        gain: options.metronomeGain,
        fadeInSec: block.transition.fadeInSec,
        fadeOutSec: block.transition.fadeOutSec,
      });
    }
  }

  await finishMix(outputChannels, options, cooperate);
  return outputBuffer;
}

function getSourceGainByTrackId(args: {
  plan: ExecutableMixPlan;
  trackAudioMap: TrackAudioMap;
  options: ResolvedRenderOptions;
}): Map<string, number> {
  const result = new Map<string, number>();

  if (!args.options.normalizeSourceLoudness) {
    return result;
  }

  const usedTrackIds = new Set(args.plan.blocks.map((block) => block.trackId));

  for (const trackId of usedTrackIds) {
    const sourceBuffer = args.trackAudioMap[trackId];

    if (!sourceBuffer) {
      continue;
    }

    const rms = calculateBufferRms(sourceBuffer);

    if (rms <= 0) {
      result.set(trackId, 1);
      continue;
    }

    result.set(
      trackId,
      clamp(
        args.options.targetSourceRms / rms,
        args.options.minSourceNormalizationGain,
        args.options.maxSourceNormalizationGain,
      ),
    );
  }

  return result;
}

function calculateBufferRms(buffer: AudioBuffer): number {
  if (buffer.length === 0 || buffer.numberOfChannels === 0) {
    return 0;
  }

  const step = Math.max(
    1,
    Math.floor(buffer.length / MAX_LOUDNESS_ANALYSIS_SAMPLES),
  );
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  let sum = 0;
  let count = 0;

  for (let frame = 0; frame < buffer.length; frame += step) {
    // Measure channel power separately so out-of-phase stereo does not cancel.
    for (const samples of channels) {
      sum += samples[frame] * samples[frame];
      count++;
    }
  }

  return count > 0 ? Math.sqrt(sum / count) : 0;
}

function getMetronomeOffsetSec(offsetMs: number): number {
  return Number.isFinite(offsetMs) ? offsetMs / 1000 : 0;
}

async function renderSourceBlock(args: {
  firstFrame: number;
  origin: { timeSec: number; beat: number };
  cooperate: () => Promise<void>;
  outputChannels: Float32Array[];
  outputSampleRate: number;
  sourceBuffer: AudioBuffer;
  block: ExecutableMixPlan["blocks"][number];
  sourceGain: number;
}) {
  const blockDurationSec = Math.max(
    0,
    args.block.mixEndSec - args.block.mixStartSec,
  );
  const sourceStartSec = Math.max(0, args.block.sourceStartSec);
  const sourceEndSec = Math.min(
    args.sourceBuffer.duration,
    Math.max(sourceStartSec, args.block.sourceEndSec),
  );

  if (blockDurationSec <= 0 || sourceEndSec <= sourceStartSec) {
    return;
  }

  const outputLength = args.outputChannels[0]?.length ?? 0;
  const startFrame = Math.max(
    args.firstFrame,
    Math.ceil(args.block.mixStartSec * args.outputSampleRate),
  );
  const endFrame = Math.min(
    args.firstFrame + outputLength,
    Math.ceil(args.block.mixEndSec * args.outputSampleRate),
  );
  const fadeInSec = Math.max(
    0,
    args.block.transition.fadeInSec,
    args.block.transition.crossfadeWithPreviousSec,
  );
  const fadeOutSec = Math.max(0, args.block.transition.fadeOutSec);
  const playbackRate = getBlockPlaybackRate(args.block);

  const channels = args.outputChannels.map((_, index) =>
    args.sourceBuffer.getChannelData(Math.min(index, args.sourceBuffer.numberOfChannels - 1)),
  );
  // Align the incoming song to the shared grid, without moving the clicks.
  // Advance into spare source audio, or delay under the outgoing crossfade.
  const interval = 60 / args.block.targetCadence;
  const onset = args.block.mixStartSec + getMetronomeOffsetSec(args.block.metronome.offsetMs);
  const beat = args.origin.beat + (onset - args.origin.timeSec) / interval;
  const advance = (beat - Math.floor(beat)) * interval;
  const delay = interval - advance;
  const spare = (args.sourceBuffer.duration - sourceEndSec) / playbackRate;
  const canDelay = delay <= fadeInSec / 2;
  const shift = !args.block.metronome.enabled ? 0
    : advance <= spare && (!canDelay || advance <= delay) ? advance
    : canDelay ? -delay : 0;
  const sourceRate = args.sourceBuffer.sampleRate;
  for (let outputFrame = startFrame; outputFrame < endFrame; outputFrame += 1) {
    if ((outputFrame - startFrame) % 65536 === 0) await args.cooperate();
    const outputTimeSec = outputFrame / args.outputSampleRate;

    if (outputTimeSec >= args.block.mixEndSec) {
      break;
    }

    const timeInBlockSec = outputTimeSec - args.block.mixStartSec;
    if (timeInBlockSec + shift < 0) continue;
    const sourceTimeSec = sourceStartSec + (timeInBlockSec + shift) * playbackRate;

    if (sourceTimeSec >= sourceEndSec + Math.max(0, shift) * playbackRate) {
      break;
    }

    const gain = getBlockSourceGain({
      timeInBlockSec,
      blockDurationSec,
      fadeInSec,
      fadeOutSec,
      baseGain: args.sourceGain,
    });

    const position = sourceTimeSec * sourceRate;
    const left = Math.min(Math.floor(position), channels[0].length - 1);
    const right = Math.min(left + 1, channels[0].length - 1);
    const fraction = position - left;
    for (let i = 0; i < channels.length; i++) {
      const samples = channels[i];
      args.outputChannels[i][outputFrame - args.firstFrame] +=
        (samples[left] * (1 - fraction) + samples[right] * fraction) * gain;
    }
  }
}

function getBlockPlaybackRate(block: ExecutableMixPlan["blocks"][number]): number {
  if (
    block.stretchDecision !== "safe_stretch" ||
    !Number.isFinite(block.stretchRatio) ||
    block.stretchRatio <= 0
  ) {
    return 1;
  }

  return block.stretchRatio;
}

function getTotalDurationSec(plan: ExecutableMixPlan): number {
  const maxBlockEndSec = plan.blocks.reduce(
    (maxEndSec, block) => Math.max(maxEndSec, block.mixEndSec),
    0,
  );
  const planDurationSec =
    Number.isFinite(plan.totalDurationSec) && plan.totalDurationSec > 0
      ? plan.totalDurationSec
      : 0;

  return Math.max(planDurationSec, maxBlockEndSec, 0);
}

function getOutputChannelCount(
  plan: ExecutableMixPlan,
  trackAudioMap: TrackAudioMap,
): number {
  const maxSourceChannelCount = plan.blocks.reduce((maxChannels, block) => {
    const sourceBuffer = trackAudioMap[block.trackId];

    if (!sourceBuffer) {
      return maxChannels;
    }

    return Math.max(maxChannels, Math.min(sourceBuffer.numberOfChannels, 2));
  }, 0);

  return maxSourceChannelCount || 2;
}

async function finishMix(
  channels: Float32Array[],
  options: ResolvedRenderOptions,
  cooperate: () => Promise<void>,
) {
  let peak = 0;
  if (options.preventClipping) {
    for (const channel of channels) {
      for (let i = 0; i < channel.length; i++) {
        if (i % 65536 === 0) await cooperate();
        peak = Math.max(peak, Math.abs(channel[i]));
      }
    }
  }
  const gain = peak * options.masterGain > 1 ? 1 / peak : options.masterGain;
  if (gain === 1) return;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i++) {
      if (i % 65536 === 0) await cooperate();
      channel[i] *= gain;
    }
  }
}

function resolveRenderOptions(
  contextSampleRate: number,
  options?: Partial<MultiBlockRenderOptions>,
): ResolvedRenderOptions {
  return {
    outputSampleRate: getFinitePositiveNumber(
      options?.outputSampleRate,
      contextSampleRate,
    ),
    masterGain: getFiniteNonNegativeNumber(
      options?.masterGain,
      DEFAULT_RENDER_OPTIONS.masterGain,
    ),
    sourceGain: getFiniteNonNegativeNumber(
      options?.sourceGain,
      DEFAULT_RENDER_OPTIONS.sourceGain,
    ),
    metronomeGain: getFiniteNonNegativeNumber(
      options?.metronomeGain,
      DEFAULT_RENDER_OPTIONS.metronomeGain,
    ),
    preventClipping:
      options?.preventClipping ?? DEFAULT_RENDER_OPTIONS.preventClipping,
    normalizeSourceLoudness:
      options?.normalizeSourceLoudness ??
      DEFAULT_RENDER_OPTIONS.normalizeSourceLoudness,
    targetSourceRms: getFinitePositiveNumber(
      options?.targetSourceRms,
      DEFAULT_RENDER_OPTIONS.targetSourceRms,
    ),
    minSourceNormalizationGain: getFinitePositiveNumber(
      options?.minSourceNormalizationGain,
      DEFAULT_RENDER_OPTIONS.minSourceNormalizationGain,
    ),
    maxSourceNormalizationGain: getFinitePositiveNumber(
      options?.maxSourceNormalizationGain,
      DEFAULT_RENDER_OPTIONS.maxSourceNormalizationGain,
    ),
  };
}

function getFinitePositiveNumber(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && value !== undefined && value > 0
    ? value
    : fallback;
}

function getFiniteNonNegativeNumber(
  value: number | undefined,
  fallback: number,
): number {
  return Number.isFinite(value) && value !== undefined && value >= 0
    ? value
    : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
