import type { SessionStage } from "../domain/runSession";
import { createWavEnvelope, sampleToPcm16 } from "./exportWav";
import { createRenderCheckpoint } from "./renderCheckpoint";
import { createRunBar, type RunSoundStyle } from "./runSoundtrack";

const SAMPLE_RATE = 24_000;
const BARS_PER_LOOP = 8;
const FRAMES_PER_CHUNK = 32_768;
export const RUN_STAGE_FADE_SEC = 0.012;

export type RunArrangement = {
  segments: { startSec: number; endSec: number; loop: AudioBuffer }[];
  durationSec: number;
};

export async function prepareRunArrangement(
  stages: SessionStage[],
  style: RunSoundStyle,
  signal: AbortSignal,
): Promise<RunArrangement> {
  signal.throwIfAborted();
  if (!stages.length) throw new RangeError("Add a stage before generating a soundtrack.");
  const segments: RunArrangement["segments"] = [];
  const loops = new Map<number, AudioBuffer>();
  const checkpoint = createRenderCheckpoint(signal);
  // Only use the context as the buffer allocator. Rendering does not require
  // audio output permission, an active device or a full-session audio graph.
  const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  let endFrame = 0;

  for (const { cadence, minutes } of stages) {
    const stageFrames = Math.round(minutes * 60 * SAMPLE_RATE);
    if (!Number.isSafeInteger(stageFrames) || stageFrames <= 0) {
      throw new RangeError("Stage duration must be positive and finite.");
    }
    let loop = loops.get(cadence);
    if (!loop) {
      await checkpoint();
      signal.throwIfAborted();
      const first = createRunBar(context, cadence, style, 0);
      // Bar boundaries are rounded absolute beat positions, so individual
      // bars can differ by one frame at non-integral samples per beat.
      const loopFrames = Math.round(BARS_PER_LOOP * 4 * 60 * SAMPLE_RATE / cadence);
      loop = context.createBuffer(1, loopFrames, SAMPLE_RATE);
      const samples = loop.getChannelData(0);
      samples.set(first.getChannelData(0));
      let offset = first.length;
      for (let bar = 1; bar < BARS_PER_LOOP; bar++) {
        await checkpoint();
        signal.throwIfAborted();
        const next = createRunBar(context, cadence, style, bar);
        samples.set(next.getChannelData(0), offset);
        offset += next.length;
      }
      loops.set(cadence, loop);
    }
    const startSec = endFrame / SAMPLE_RATE;
    endFrame += stageFrames;
    segments.push({ startSec, endSec: endFrame / SAMPLE_RATE, loop });
  }
  return { segments, durationSec: endFrame / SAMPLE_RATE };
}

async function encodeLoop(loop: AudioBuffer, checkpoint: () => Promise<void>): Promise<Blob> {
  const samples = loop.getChannelData(0);
  const chunks: Blob[] = [];
  const bytes = new Uint8Array(Math.min(samples.length, FRAMES_PER_CHUNK) * 2);
  const view = new DataView(bytes.buffer);
  for (let start = 0; start < samples.length; start += FRAMES_PER_CHUNK) {
    await checkpoint();
    const frames = Math.min(FRAMES_PER_CHUNK, samples.length - start);
    for (let i = 0; i < frames; i++) {
      view.setInt16(i * 2, sampleToPcm16(samples[start + i]), true);
    }
    chunks.push(new Blob([bytes.subarray(0, frames * 2)]));
  }
  return new Blob(chunks);
}

function encodeFade(
  samples: Float32Array, startFrame: number, frames: number, fadeIn: boolean,
): Blob {
  const bytes = new Uint8Array(frames * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < frames; i++) {
    const gain = fadeIn ? i / frames : (frames - i) / frames;
    view.setInt16(i * 2, sampleToPcm16(samples[(startFrame + i) % samples.length] * gain), true);
  }
  return new Blob([bytes]);
}

export async function exportRunArrangement(
  arrangement: RunArrangement,
  title: string,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
): Promise<Blob> {
  signal.throwIfAborted();
  const totalFrames = Math.round(arrangement.durationSec * SAMPLE_RATE);
  if (!Number.isSafeInteger(totalFrames) || totalFrames <= 0) throw new RangeError("Empty soundtrack.");
  const { header, tags } = createWavEnvelope(1, SAMPLE_RATE, totalFrames, { title });
  const parts = [header];
  const checkpoint = createRenderCheckpoint(signal);
  const encoded = new Map<AudioBuffer, Blob>();
  let written = 0;
  onProgress(0);

  for (const { startSec, endSec, loop } of arrangement.segments) {
    const endFrame = Math.round(endSec * SAMPLE_RATE);
    const frames = endFrame - written;
    if (!Number.isSafeInteger(endFrame) || frames <= 0 || endFrame > totalFrames ||
        Math.round(startSec * SAMPLE_RATE) !== written || loop.length < 1 ||
        loop.sampleRate !== SAMPLE_RATE || loop.numberOfChannels !== 1) {
      throw new RangeError("Invalid soundtrack segment.");
    }

    let pcm = encoded.get(loop);
    if (!pcm) {
      pcm = await encodeLoop(loop, checkpoint);
      encoded.set(loop, pcm);
    }
    const samples = loop.getChannelData(0);
    const fade = Math.min(Math.round(RUN_STAGE_FADE_SEC * SAMPLE_RATE), Math.floor(frames / 2));
    parts.push(encodeFade(samples, 0, fade, true));
    // Share the encoded loop bytes across all full repetitions. Only the
    // first/last fragments and the 12 ms gain ramps need separate parts.
    for (let frame = fade; frame < frames - fade;) {
      await checkpoint();
      const offset = frame % samples.length;
      const count = Math.min(samples.length - offset, frames - fade - frame);
      parts.push(offset === 0 && count === samples.length ? pcm : pcm.slice(offset * 2, (offset + count) * 2));
      frame += count;
    }
    parts.push(encodeFade(samples, frames - fade, fade, false));
    written = endFrame;
    signal.throwIfAborted();
    onProgress(written / totalFrames);
  }
  signal.throwIfAborted();
  if (written !== totalFrames) throw new RangeError("Soundtrack duration differs from its stages.");
  return new Blob([...parts, tags], { type: "audio/wav" });
}
