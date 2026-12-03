import assert from "node:assert/strict";
import test from "node:test";
import {
  audioBufferToWavBlob,
  createWavFileName,
  encodeWav,
} from "../src/audio/exportWav";

test("export filename uses song title and target BPM", () => {
  assert.equal(createWavFileName("Idol", 180), "Idol_180bpm.wav");
  assert.equal(
    createWavFileName('  Night / Run: "Mix"  ', 172.45),
    "Night _ Run_ _Mix_172.5bpm.wav",
  );
});

test("WAV export includes RIFF INFO and ID3 artwork metadata", async () => {
  const audioBuffer = {
    numberOfChannels: 1,
    sampleRate: 44_100,
    length: 3,
    getChannelData: () => new Float32Array([0, 0.5, -0.5]),
  } as AudioBuffer;

  const blob = audioBufferToWavBlob(audioBuffer, {
    title: "Night Run",
    artist: "Test Artist",
    album: "Test Album",
    artwork: {
      data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      mimeType: "image/jpeg",
    },
  });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);

  assert.equal(ascii(bytes, 0, 4), "RIFF");
  assert.equal(ascii(bytes, 8, 4), "WAVE");
  assert.equal(view.getUint32(4, true), bytes.byteLength - 8);

  const chunks = readRiffChunks(bytes);
  assert.deepEqual(
    chunks.map((chunk) => chunk.id),
    ["fmt ", "data", "LIST", "id3 "],
  );

  const info = chunks.find((chunk) => chunk.id === "LIST");
  assert.ok(info);
  assert.equal(ascii(bytes, info.dataOffset, 4), "INFO");
  assert.ok(findAscii(bytes, "INAM") >= info.dataOffset);
  assert.ok(findAscii(bytes, "IART") >= info.dataOffset);
  assert.ok(findAscii(bytes, "IPRD") >= info.dataOffset);

  const id3 = chunks.find((chunk) => chunk.id === "id3 ");
  assert.ok(id3);
  assert.equal(ascii(bytes, id3.dataOffset, 3), "ID3");
  assert.ok(findAscii(bytes, "TIT2") >= id3.dataOffset);
  assert.ok(findAscii(bytes, "TPE1") >= id3.dataOffset);
  assert.ok(findAscii(bytes, "TALB") >= id3.dataOffset);
  assert.ok(findAscii(bytes, "APIC") >= id3.dataOffset);
});

test("plain WAV export keeps the original minimal chunk set", async () => {
  const audioBuffer = {
    numberOfChannels: 2,
    sampleRate: 48_000,
    length: 1,
    getChannelData: () => new Float32Array([0]),
  } as AudioBuffer;

  const bytes = new Uint8Array(
    await audioBufferToWavBlob(audioBuffer).arrayBuffer(),
  );

  assert.deepEqual(
    readRiffChunks(bytes).map((chunk) => chunk.id),
    ["fmt ", "data"],
  );
});

function readRiffChunks(bytes: Uint8Array): Array<{
  id: string;
  dataOffset: number;
  size: number;
}> {
  const view = new DataView(bytes.buffer);
  const chunks = [];
  let offset = 12;

  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset + 4, true);
    chunks.push({ id: ascii(bytes, offset, 4), dataOffset: offset + 8, size });
    offset += 8 + size + (size % 2);
  }

  return chunks;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function findAscii(bytes: Uint8Array, value: string): number {
  const needle = new TextEncoder().encode(value);

  for (let offset = 0; offset <= bytes.byteLength - needle.byteLength; offset += 1) {
    if (needle.every((byte, index) => bytes[offset + index] === byte)) {
      return offset;
    }
  }

  return -1;
}

test("chunked stereo export preserves samples across the boundary and supports cancellation", async () => {
  const left = new Float32Array(65537).fill(1);
  const right = new Float32Array(65537).fill(-1);
  left[65536] = 0.5;
  const audio = {
    numberOfChannels: 2, sampleRate: 48000, length: left.length,
    getChannelData: (index: number) => index ? right : left,
  } as AudioBuffer;
  const controller = new AbortController();
  const file = await encodeWav(audio, {}, controller.signal);
  const view = new DataView(await file.arrayBuffer());
  assert.equal(view.getUint32(40, true), left.length * 4);
  assert.equal(view.getInt16(44, true), 32767);
  assert.equal(view.getInt16(44 + 65536 * 4, true), 16383);
  assert.equal(view.getInt16(46 + 65536 * 4, true), -32768);
  controller.abort();
  await assert.rejects(encodeWav(audio, {}, controller.signal), { name: "AbortError" });
});

test("session preparation reuses eight-bar loops and preserves fractional beat timing", async (t) => {
  const { prepareRunArrangement } = await import("../src/audio/runArrangement");
  class TestOfflineAudioContext {
    constructor(_channels: number, _length: number, readonly sampleRate: number) {}
    createBuffer(numberOfChannels: number, length: number, sampleRate: number) {
      const samples = new Float32Array(length);
      return { numberOfChannels, length, sampleRate, getChannelData: () => samples };
    }
  }
  const existing = Object.getOwnPropertyDescriptor(globalThis, "OfflineAudioContext");
  Object.defineProperty(globalThis, "OfflineAudioContext", { configurable: true, value: TestOfflineAudioContext });
  t.after(() => {
    if (existing) Object.defineProperty(globalThis, "OfflineAudioContext", existing);
    else Reflect.deleteProperty(globalThis, "OfflineAudioContext");
  });

  const stages = [171, 155, 171].map((cadence, i) => ({
    cadence, label: "test", id: String(i), minutes: 1,
  }));
  const controller = new AbortController();
  const plan = await prepareRunArrangement(stages, "drift", controller.signal);
  assert.equal(plan.durationSec, 180);
  assert.deepEqual(plan.segments.map(({ startSec, endSec }) => [startSec, endSec]),
    [[0, 60], [60, 120], [120, 180]]);
  const [first, second, last] = plan.segments;
  assert.equal(first.loop, last.loop);
  assert.notEqual(first.loop, second.loop);
  assert.equal(first.loop.length, Math.round(32 * 24000 * 60 / 171));
  assert.ok(first.loop.getChannelData(0).some((x) => x !== 0));
  controller.abort();
  await assert.rejects(prepareRunArrangement(stages, "drift", controller.signal), { name: "AbortError" });
});

test("soundtrack WAV repeats source samples, resets phase and fades at exact stage boundaries", async () => {
  const { exportRunArrangement } = await import("../src/audio/runArrangement");
  const rate = 24000;
  const samples = Float32Array.from({ length: 1021 }, (_, i) => (i % 7 - 3) / 4);
  const loop = {
    sampleRate: rate, length: samples.length, numberOfChannels: 1, getChannelData: () => samples,
  } as AudioBuffer;
  const segments = [{ startSec: 0, endSec: 1, loop }, { startSec: 1, endSec: 2, loop }];
  const arrangement = { durationSec: 2, segments };
  const controller = new AbortController();
  const progress: number[] = [];
  const file = await exportRunArrangement(arrangement, "Morning", controller.signal, (n) => progress.push(n));
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const pcm = readRiffChunks(bytes).find((part) => part.id === "data")!;
  assert.equal(file.type, "audio/wav");
  assert.equal(pcm.size, 2 * rate * 2);
  assert.equal(view.getUint32(24, true), rate);
  assert.ok(findAscii(bytes, "Morning") >= 0);
  assert.equal(view.getUint32(4, true), bytes.length - 8);
  assert.deepEqual(progress, [0, 0.5, 1]);
  for (let i = 0; i < 2 * rate; i++) {
    const frame = i % rate;
    const source = samples[frame % samples.length];
    const gain = Math.min(1, frame / 288, (rate - frame) / 288);
    assert.equal(view.getInt16(pcm.dataOffset + i * 2, true),
      Math.trunc(source * gain * (source < 0 ? 32768 : 32767)) || 0);
  }
  await assert.rejects(exportRunArrangement(arrangement, "", controller.signal, (n) => {
    if (n > 0) controller.abort();
  }), { name: "AbortError" });
});
