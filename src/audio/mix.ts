export function mixAudio(
  audioContext: AudioContext,
  originalBuffer: AudioBuffer,
  metronomeBuffer: AudioBuffer,
  masterGain: number,
  clickGain = 1,
): AudioBuffer {
  const length = originalBuffer.length;
  const channelCount = originalBuffer.numberOfChannels;
  const outputBuffer = audioContext.createBuffer(
    channelCount,
    length,
    originalBuffer.sampleRate,
  );
  const click = metronomeBuffer.getChannelData(0);
  const clampedMasterGain = clamp(masterGain, 0, 2);

  const clampedClickGain = clamp(clickGain, 0, 2);

  for (let channel = 0; channel < channelCount; channel += 1) {
    const input = originalBuffer.getChannelData(channel);
    const output = outputBuffer.getChannelData(channel);

    for (let i = 0; i < length; i += 1) {
      output[i] = clamp(
        (input[i] + (click[i] ?? 0) * clampedClickGain) * clampedMasterGain,
        -1,
        1,
      );
    }
  }

  return outputBuffer;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
