const MIN_TEMPO_RATIO = 0.25;
const MAX_TEMPO_RATIO = 4;

export function getTempoRatio(
  sourceBpm: number | null,
  targetBpm: number,
): number {
  if (!sourceBpm || sourceBpm <= 0 || !Number.isFinite(sourceBpm)) {
    return 1;
  }

  return clamp(targetBpm / sourceBpm, MIN_TEMPO_RATIO, MAX_TEMPO_RATIO);
}

export function resampleTempo(
  audioContext: AudioContext,
  sourceBuffer: AudioBuffer,
  tempoRatio: number,
  maxFrames = Infinity,
): AudioBuffer {
  const safeRatio = clamp(tempoRatio, MIN_TEMPO_RATIO, MAX_TEMPO_RATIO);

  const outputLength = Math.max(1, Math.min(
    Math.round(sourceBuffer.length / safeRatio), Math.floor(maxFrames),
  ));
  if (safeRatio === 1 && outputLength === sourceBuffer.length) return sourceBuffer;
  const outputBuffer = audioContext.createBuffer(
    sourceBuffer.numberOfChannels,
    outputLength,
    sourceBuffer.sampleRate,
  );

  for (let channel = 0; channel < sourceBuffer.numberOfChannels; channel += 1) {
    const input = sourceBuffer.getChannelData(channel);
    const output = outputBuffer.getChannelData(channel);

    if (safeRatio === 1) {
      output.set(input.subarray(0, outputLength));
      continue;
    }

    for (let i = 0; i < outputLength; i += 1) {
      const sourcePosition = i * safeRatio;
      const sourceIndex = Math.floor(sourcePosition);
      const nextIndex = Math.min(sourceIndex + 1, input.length - 1);
      const fraction = sourcePosition - sourceIndex;
      const current = input[sourceIndex] ?? 0;
      const next = input[nextIndex] ?? current;

      output[i] = current + (next - current) * fraction;
    }
  }

  return outputBuffer;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
