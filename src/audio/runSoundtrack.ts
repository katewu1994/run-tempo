// All note, drum and noise samples are synthesized locally. Each bar can be
// reproduced independently for transport restarts and offline export.
export type RunSoundStyle = "pulse" | "drift" | "drive";

type Chord = readonly [bass: number, low: number, mid: number, high: number];
type Note = readonly [beat: number, duration: number, chordTone: 1 | 2 | 3];

const CHORDS: Record<RunSoundStyle, readonly Chord[]> = {
  pulse: [[45, 64, 69, 72], [43, 62, 67, 71], [38, 62, 66, 69], [41, 60, 65, 69]],
  drift: [[38, 61, 66, 69], [35, 62, 66, 69], [43, 62, 66, 71], [33, 61, 64, 71]],
  drive: [[40, 64, 67, 71], [36, 64, 67, 72], [43, 62, 67, 71], [38, 62, 66, 69]],
};

const MOTIFS: Record<RunSoundStyle, readonly Note[]> = {
  pulse: [[0.5, 0.43, 1], [1.25, 0.62, 3], [2.5, 0.43, 2], [3, 0.32, 1], [3.5, 0.44, 2]],
  drift: [[0, 1.55, 2], [1.5, 1.3, 1], [3, 0.96, 3]],
  drive: [[0.75, 0.39, 1], [1.5, 0.46, 2], [2.25, 0.34, 1], [2.75, 0.45, 3], [3.5, 0.44, 2]],
};

const TABLE_SIZE = 2048;
const TABLE_MASK = TABLE_SIZE - 1;

function makeWave(harmonics: readonly number[]): Float32Array {
  const table = new Float32Array(TABLE_SIZE);
  const scale = 1 / harmonics.reduce((sum, h) => sum + Math.abs(h), 0);
  for (let i = 0; i < TABLE_SIZE; i++) {
    const phase = 2 * Math.PI * i / TABLE_SIZE;
    for (let h = 0; h < harmonics.length; h++) {
      table[i] += scale * harmonics[h] * Math.sin((h + 1) * phase);
    }
  }
  return table;
}

const SINE = makeWave([1]);
const BASS = makeWave([1, 0.36, 0.11]);
const KEYS = makeWave([1, 0.12, 0.31, 0.04]);
const PLUCK = makeWave([1, 0.42, 0.24, 0.16, 0.09]);
const REED = makeWave([1, 0.09, 0.58, 0.06, 0.19]);

function addTone(
  samples: Float32Array, rate: number, start: number, end: number,
  midi: number, gain: number, wave: Float32Array, decay: number, attackSec: number,
): void {
  const count = Math.min(end, samples.length) - start;
  if (count < 2) return;
  const step = TABLE_SIZE * 440 * 2 ** ((midi - 69) / 12) / rate;
  const attack = 1 / Math.max(1, attackSec * rate);
  const release = 1 / Math.max(1, Math.min(0.025 * rate, count / 4));
  const falloff = Math.exp(-decay / count);
  let level = gain;
  let phase = 0;
  for (let i = 0; i < count; i++) {
    const envelope = Math.min(1, i * attack, (count - 1 - i) * release);
    samples[start + i] += wave[Math.floor(phase) & TABLE_MASK] * level * envelope;
    level *= falloff;
    phase += step;
  }
}

function addKick(samples: Float32Array, rate: number, start: number, gain: number): void {
  const count = Math.min(samples.length - start, Math.round(0.16 * rate));
  const bassStep = TABLE_SIZE * 51 / rate;
  let pitchSweep = TABLE_SIZE * 108 / rate;
  const pitchDecay = Math.exp(-1 / (0.024 * rate));
  const levelDecay = Math.exp(-1 / (0.043 * rate));
  let level = gain;
  let phase = 0;
  for (let i = 0; i < count; i++) {
    const ramp = Math.min(1, i / (0.002 * rate), (count - 1 - i) / (0.009 * rate));
    samples[start + i] += SINE[Math.floor(phase) & TABLE_MASK] * ramp * level;
    phase += bassStep + pitchSweep;
    pitchSweep *= pitchDecay;
    level *= levelDecay;
  }
}

function addNoise(
  samples: Float32Array, rate: number, start: number, durationSec: number, gain: number, seed: number,
): void {
  const count = Math.min(samples.length - start, Math.round(durationSec * rate));
  let level = gain;
  const falloff = Math.exp(-5 / Math.max(1, count));
  let previous = 0;
  for (let i = 0; i < count; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const noise = seed / 0x80000000 - 1;
    const ramp = Math.min(1, i / (0.001 * rate), (count - 1 - i) / (0.003 * rate));
    samples[start + i] += (noise - previous) * 0.5 * level * ramp;
    previous = noise;
    level *= falloff;
  }
}

export function createRunBar(
  context: BaseAudioContext,
  cadence: number,
  style: RunSoundStyle,
  barIndex: number,
): AudioBuffer {
  if (!Number.isFinite(cadence) || cadence < 40 || cadence > 240) {
    throw new RangeError("Cadence must be between 40 and 240 steps per minute.");
  }
  if (!Number.isSafeInteger(barIndex) || barIndex < 0) {
    throw new RangeError("Bar index must be a non-negative integer.");
  }
  const rate = context.sampleRate;
  const samplesPerBeat = rate * 60 / cadence;
  const firstFrame = Math.round(4 * barIndex * samplesPerBeat);
  const frame = (beat: number) => Math.round((4 * barIndex + beat) * samplesPerBeat) - firstFrame;
  const buffer = context.createBuffer(1, frame(4), rate);
  const samples = buffer.getChannelData(0);
  const chord = CHORDS[style][Math.floor(barIndex / 2) % 4];
  const responseBar = barIndex % 2 === 1;
  const drift = style === "drift";
  const drive = style === "drive";

  for (let beat = 0; beat < 4; beat++) {
    const downbeat = beat % 2 === 0;
    const start = frame(beat);
    const seed = (barIndex % 8) * 23 + beat * 7;
    if (downbeat || style === "pulse") {
      addKick(samples, rate, start, downbeat ? 0.47 : 0.31);
    }
    if (!downbeat) {
      addNoise(samples, rate, start, drift ? 0.06 : 0.12, drift ? 0.15 : 0.32, seed + 1);
      addTone(samples, rate, start, start + Math.round(0.08 * rate), 54, 0.15, SINE, 4, 0.0015);
    }
    addNoise(samples, rate, start, 0.042, drift ? 0.09 : 0.14, seed + 2);
    addNoise(samples, rate, frame(beat + 0.5), drive ? 0.09 : 0.045, drift ? 0.06 : 0.13, seed + 3);
    if (drive && beat === 3 && responseBar) {
      addNoise(samples, rate, frame(3.75), 0.032, 0.16, seed + 4);
    }

    if (downbeat || !drift) {
      const midi = chord[0] + (beat === 3 && responseBar ? 7 : 0);
      const duration = drift ? 1.8 : drive ? 0.58 : 0.81;
      addTone(samples, rate, start, frame(beat + duration), midi, 0.29, BASS, 1.25, 0.006);
    }
    if (drive && downbeat) {
      addTone(samples, rate, frame(beat + 0.75), frame(beat + 0.98), chord[0] + 12, 0.18, REED, 1.8, 0.003);
    }
  }

  if (drift) {
    // Quiet sustained voicing under a sparse, higher electric-piano melody.
    for (const tone of chord.slice(1)) {
      addTone(samples, rate, 0, frame(4), tone - 12, 0.085, KEYS, 0.65, 0.13);
    }
  }
  for (const [beat, duration, chordTone] of MOTIFS[style]) {
    const tone = responseBar && beat >= 3 ? chord[1] + 12 : chord[chordTone];
    const wave = drift ? KEYS : drive ? REED : PLUCK;
    addTone(samples, rate, frame(beat), frame(beat + duration), tone,
      drift ? 0.24 : 0.19, wave, drift ? 2.4 : 2.0, drift ? 0.011 : 0.004);
  }
  return buffer;
}
