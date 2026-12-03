import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { preview } from "vite";

// A 35-second synthetic pulse. No copyrighted fixtures or API key required.
function makeSong() {
  const rate = 12000;
  const frames = 35 * rate;
  const wav = Buffer.alloc(44 + 2 * frames);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(2 * rate, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(2 * frames, 40);
  for (let i = 0; i < frames; i++) {
    wav.writeInt16LE(Math.round(3500 * Math.sin(i * 0.2) * (1 - i % 4000 / 4000)), 44 + i * 2);
  }
  return wav;
}

// Read PCM chunks instead of assuming metadata-free, 44-byte headers.
function checkSoundtrack(wav, expectedSeconds) {
  let rate, channels, audio;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const id = wav.toString("ascii", offset, offset + 4);
    const bytes = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    assert.ok(start + bytes <= wav.length, "valid chunk boundary");
    if (id === "fmt ") {
      assert.equal(wav.readUInt16LE(start), 1, "PCM");
      channels = wav.readUInt16LE(start + 2);
      rate = wav.readUInt32LE(start + 4);
      assert.equal(wav.readUInt16LE(start + 14), 16);
    }
    if (id === "data") audio = wav.subarray(start, start + bytes);
    offset = start + bytes + (bytes % 2);
  }
  assert.ok(rate && channels && audio, "WAV headers and samples present");
  assert.equal(audio.length / (2 * rate * channels), expectedSeconds);
  for (let second = 1; second < expectedSeconds; second += 10) {
    let peak = 0;
    const startFrame = second * rate;
    for (let i = startFrame; i < startFrame + rate; i += 17) {
      peak = Math.max(peak, Math.abs(audio.readInt16LE(2 * i * channels)));
    }
    assert.ok(peak > 100, `non-silent audio near ${second}s`);
  }
  return { audio, rate, channels };
}

// Measure repeating attacks in actual PCM without reading tempo metadata.
// Compare the changing RMS energy in 1 ms windows across candidate beat periods.
function measureTempo(samples, rate) {
  const windows = Math.floor(samples.length * 1000 / rate);
  const onset = [];
  let previous = 0;
  for (let i = 0; i < windows; i++) {
    const first = Math.floor(i * rate / 1000);
    const end = Math.floor((i + 1) * rate / 1000);
    let energy = 0;
    for (let n = first; n < end; n++) energy += samples[n] ** 2;
    const rms = Math.sqrt(energy / (end - first));
    onset.push(Math.max(0, rms - previous));
    previous = rms;
  }
  let bestLag = 0;
  let best = 0;
  for (let lag = 260; lag <= 500; lag++) {
    let score = 0;
    for (let i = 500; i < onset.length; i++) score += onset[i] * onset[i - lag];
    if (score > best) {
      best = score;
      bestLag = lag;
    }
  }
  assert.ok(best > 0, "Rhythmic audio present");
  return { bpm: 60000 / bestLag, intervalMs: bestLag };
}

const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  browser = await chromium.launch({ channel: "chrome" });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  // Observe the real live Web Audio graph. Headless Chrome has no speaker,
  // but still schedules decoded sample buffers after the playback gesture.
  await page.addInitScript(() => {
    window.playedAudio = [];
    const nativeStart = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      const samples = this.buffer?.getChannelData(0);
      if (samples && this.context instanceof AudioContext) {
        window.lastLiveSource = this;
        window.playedAudio.push({
          offset: args[1] || 0,
          peak: samples.subarray(0, 8192).reduce((peak, v) => Math.max(peak, Math.abs(v)), 0),
        });
      }
      return nativeStart.apply(this, args);
    };
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/**", (route) => {
    errors.push("Unexpected network call: " + route.request().url());
    return route.abort();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const importWav = (buffer, scope = ".workspace") => page.locator(scope).locator('.stage:visible input[type="file"]').first()
    .setInputFiles({ name: "pulse.wav", mimeType: "audio/wav", buffer });
  async function downloadWav(expectedName) {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 90_000 }), button("Export WAV").click()]);
    if (expectedName) assert.match(download.suggestedFilename(), expectedName);
    const wav = await readFile(await download.path());
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(4), wav.length - 8);
    return wav;
  }

  await page.goto("http://127.0.0.1:" + server.httpServer.address().port);
  await page.getByRole("heading", { name: /^Run player\.?$/ }).waitFor();
  const target = page.getByRole("spinbutton", { name: "Target BPM" });
  const cadenceHeading = bpm => page.getByRole("heading", { name: bpm + " BPM", exact: true });
  async function measureLive() {
    const { samples, rate } = await page.evaluate(() => {
      const source = window.lastLiveSource;
      const buffer = source.buffer;
      return {
        samples: Array.from(buffer.getChannelData(0).subarray(0, 8 * buffer.sampleRate)),
        rate: buffer.sampleRate * source.playbackRate.value * 2 ** (source.detune.value / 1200),
      };
    });
    return measureTempo(samples, rate);
  }

  assert.equal(await button("Fixed tempo").getAttribute("aria-pressed"), "true");
  assert.equal(await target.inputValue(), "180");
  await cadenceHeading(180).waitFor();
  const duration = page.getByRole("spinbutton", { name: "Duration (min)", exact: true });
  const stageSchedule = page.getByRole("heading", { name: "Stage schedule", exact: true });
  const position = page.getByRole("slider", { name: "Session position in seconds" });
  assert.equal(await stageSchedule.count(), 0);
  assert.equal(await button("Next stage").count(), 0);
  const initialLength = await position.getAttribute("max");
  for (const invalid of ["0", "61", "1.5"]) {
    await duration.fill(invalid);
    await button("Regenerate").click();
    assert.equal(await duration.evaluate(input => input.validity.valid), false);
    assert.equal(await position.getAttribute("max"), initialLength);
  }
  await duration.fill("1");
  assert.equal(await position.getAttribute("max"), initialLength, "Unsubmitted duration preserves the current audio");
  await button("Regenerate").click();
  await page.waitForFunction(() => document.querySelector(".rp-scrub input")?.max === "60");

  for (const invalid of ["", "39", "241", "172.5"]) {
    await target.fill(invalid);
    await button("Regenerate").click();
    assert.equal(await target.evaluate(input => input.validity.valid), false);
    await cadenceHeading(180).waitFor();
  }
  await target.fill("172");
  await cadenceHeading(180).waitFor();
  await button("Start run").click();
  await page.waitForFunction(() => window.playedAudio.length > 0);
  const original = await measureLive();
  assert.ok(Math.abs(original.bpm - 180) < 1, "Unsubmitted input preserves 180 BPM playback");
  const originalCount = await page.evaluate(() => window.playedAudio.length);
  // Regenerate during playback. The next source must use the new tempo.
  await button("Regenerate").click();
  await cadenceHeading(172).waitFor();
  await page.waitForFunction(before => window.playedAudio.length > before, originalCount);
  const live = await measureLive();
  assert.ok(Math.abs(live.bpm - 172) < 1, `Live beat interval ${live.intervalMs} ms`);
  await button("Run display").click();
  const fixedDisplay = page.getByRole("dialog", { name: "Run display", exact: true });
  await fixedDisplay.waitFor();
  assert.match(await fixedDisplay.innerText(), /\b172\b/);
  assert.equal(await fixedDisplay.getByRole("button", { name: "Next stage" }).count(), 0);
  await page.keyboard.press("Escape");
  await fixedDisplay.waitFor({ state: "hidden" });
  await button("Pause run").click();

  await target.fill("174");
  await duration.fill("2");
  await cadenceHeading(172).waitFor();
  const fixed = checkSoundtrack(await downloadWav(/172 BPM.*\.wav$/i), 60);
  const exported = [0, 26, 52].map(second => {
    const samples = new Float32Array(8 * fixed.rate);
    for (let i = 0; i < samples.length; i++) {
      const offset = (second * fixed.rate + i) * fixed.channels * 2;
      samples[i] = fixed.audio.readInt16LE(offset) / 32768;
    }
    const measured = measureTempo(samples, fixed.rate);
    assert.ok(Math.abs(measured.bpm - 172) < 1, `WAV beat interval ${measured.intervalMs} ms near ${second}s`);
    return measured.intervalMs;
  });
  await page.reload();
  await cadenceHeading(172).waitFor();
  assert.equal(await target.inputValue(), "172", "Only the committed tempo survives reload");
  assert.equal(await duration.inputValue(), "1", "Only the committed duration survives reload");
  assert.equal(await button("Fixed tempo").getAttribute("aria-pressed"), "true");
  console.log(`Fixed tempo: measured ${original.intervalMs} ms before regeneration, ${live.intervalMs} ms live and ${exported.join("/")} ms across the 172 BPM WAV.`);

  await button("Music studio").click();
  await button("Single track").click();
  await importWav(makeSong());
  assert.equal(await page.getByLabel("Custom target BPM").inputValue(), "172",
    "Single-track cadence comes from the fixed run");
  await page.getByText("Enter the song tempo manually").click();
  await page.locator('[name="songBpm"]').fill("180");
  await button(/use this tempo/i).click();
  await page.getByText("Fine-tune click pattern", { exact: true }).click();
  const onePerBeat = button(/^1:1 /);
  await onePerBeat.click();
  const studioTarget = page.getByLabel("Custom target BPM");
  await studioTarget.fill("90");
  await studioTarget.press("Enter");
  assert.equal(await onePerBeat.getAttribute("aria-pressed"), "true",
    "An explicit click pattern survives a cadence that would recommend half time");
  await studioTarget.fill("172");
  await studioTarget.press("Enter");
  await button("Next").click();
  await button(/Preview current mix/).click();
  await button("Stop preview").waitFor();
  await button("Next").click();
  await page.getByRole("textbox", { name: "Song title", exact: true }).fill("Pace demo");
  const single = await downloadWav(/^Pace demo_172bpm\.wav$/i);
  assert.ok(single.includes('"cadenceBpm":172'));
  const singleWorkflow = page.getByRole("navigation", { name: "Workflow", exact: true });
  await singleWorkflow.getByRole("button", { name: /^Load song\b/ }).click();
  await page.locator('.upload-panel input[type="file"]').setInputFiles({
    name: "damaged.wav", mimeType: "audio/wav", buffer: Buffer.from("invalid audio"),
  });
  await page.getByText(/Couldn’t open the new file/).waitFor();
  assert.equal(await page.locator(".loaded-audio-heading strong").innerText(), "pulse.wav");
  await singleWorkflow.getByRole("button", { name: /^Export\b/ }).click();
  assert.equal(await page.getByRole("textbox", { name: "Song title", exact: true }).inputValue(), "Pace demo");

  await button("Multi-track planner").click();
  await importWav(single, ".multi-track-planner");
  await page.getByText("Confirm imported tracks", { exact: true }).first().waitFor();
  await button("Next").click();
  const planFields = page.locator(".multi-track-planner .plan-fields input");
  await planFields.first().waitFor();
  assert.deepEqual(await planFields.evaluateAll(inputs => inputs.map(input => input.value)),
    ["1", "172"], "The planner uses both committed fixed-run settings");
  assert.ok(await page.getByLabel("Use AI to rank tracks").isDisabled());
  await button("Create on device").click();
  await button("Next").click();
  await page.locator("#mix-excerpt-point").selectOption("1");
  await page.waitForFunction(() => document.querySelector(".multi-track-planner audio")?.readyState >= 1);
  assert.ok(Math.abs(await page.locator(".multi-track-planner audio").evaluate((el) => el.duration) - 20) < 0.01);
  // Both editors must retain their audio and current step. Accessing the
  // completed exports again must not require a second file picker or analysis.
  await button("Single track").click();
  const songAgain = await downloadWav(/^Pace demo_172bpm\.wav$/i);
  assert.ok(songAgain.includes('"cadenceBpm":172'));
  await button("Multi-track planner").click();
  await button("Export WAV").waitFor();
  await button("Run player").click();
  await cadenceHeading(172).waitFor();
  await target.fill("180");
  await duration.fill("2");
  await button("Regenerate").click();
  await cadenceHeading(180).waitFor();
  await button("Music studio").click();
  await button("Multi-track planner").click();
  const workout = await downloadWav();
  assert.equal(workout.toString("ascii", 36, 40), "data");
  assert.equal(workout.readUInt32LE(40) / workout.readUInt32LE(28), 60,
    "Returning with a two-minute player session preserves the existing one-minute studio mix");
  await button("Single track").click();
  assert.ok((await downloadWav(/^Pace demo_172bpm\.wav$/i)).includes('"cadenceBpm":172'));
  await button(/Use player tempo.*180 BPM/i).click();
  assert.equal(await page.getByLabel("Custom target BPM").inputValue(), "180");
  await button("Next").click();
  await button("Next").click();
  assert.ok((await downloadWav(/^Pace demo_180bpm\.wav$/i)).includes('"cadenceBpm":180'),
    "Applying the new cadence keeps the imported song and edited title");
  await button("Multi-track planner").click();
  await button(/Use player plan.*2 min.*180 BPM/i).click();
  await planFields.first().waitFor();
  assert.deepEqual(await planFields.evaluateAll(inputs => inputs.map(input => input.value)),
    ["2", "180"], "Applying the new plan returns to workout settings");
  await button("Create on device").click();
  await button("Next").click();
  const rebuiltWorkout = await downloadWav();
  assert.equal(rebuiltWorkout.readUInt32LE(40) / rebuiltWorkout.readUInt32LE(28), 120,
    "The new two-minute mix uses the existing library");
  await button("Run player").click();
  await cadenceHeading(180).waitFor();
  await button("Steady run").click();
  assert.equal(await target.count(), 0, "Stage presets use stage-specific cadences");
  assert.equal(await duration.count(), 0);
  await stageSchedule.waitFor();
  await button("Next stage").waitFor();
  for (const preset of ["Intervals", "Progression", "Steady run"]) {
    await button(preset).click();
  }
  for (const [label, cadence] of [["Warm-up", "156"], ["Steady", "165"], ["Cool-down", "150"]]) {
    await button(`Edit ${label}`).click();
    await page.getByLabel("Minutes", { exact: true }).fill("1");
    await page.getByLabel("Steps per minute", { exact: true }).fill(cadence);
    await button("Save stage").click();
  }
  await button("Intervals").click();
  await button("Steady run").click();
  await button("Edit Warm-up").click();
  assert.equal(await page.getByLabel("Minutes", { exact: true }).inputValue(), "1");
  assert.equal(await page.getByLabel("Steps per minute", { exact: true }).inputValue(), "156");
  await button("Cancel edit").click();
  await button("Start run").click();
  await button("Pause run").waitFor();
  await page.waitForFunction(() => window.playedAudio.some((source) => source.peak > 0.01));
  const displayButton = button("Run display");
  await displayButton.click();
  const display = page.getByRole("dialog", { name: "Run display", exact: true });
  await display.getByRole("heading", { name: "Run display", exact: true }).waitFor();
  assert.ok(await display.evaluate((dialog) => dialog.matches("dialog:modal")));
  assert.match(await display.innerText(), /\b156\b/, "The run display shows the edited cadence");
  await page.waitForFunction(() => Number(document.querySelector(".rp-scrub input")?.value) >= 1);
  await display.getByRole("button", { name: "Pause run", exact: true }).click();
  await display.getByRole("button", { name: "Resume run", exact: true }).click();
  await display.getByRole("button", { name: "Pause run", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await display.waitFor({ state: "hidden" });
  assert.ok(await displayButton.evaluate((trigger) => document.activeElement === trigger));
  await button("Pause run").waitFor();
  await button("Next stage").click();
  const clock = page.getByRole("slider", { name: "Session position in seconds" });
  await page.waitForFunction(() => Number(document.querySelector(".rp-scrub input")?.value) >= 60);
  const playedBeforeStyle = await page.evaluate(() => window.playedAudio.length);
  await button("Drift").click();
  await page.waitForFunction((before) => window.playedAudio.length > before, playedBeforeStyle);
  await button("Pause run").click();
  assert.ok(Number(await clock.inputValue()) >= 60, "Changing style preserves the playback position");
  await button("Resume run").click();
  await button("Pause run").waitFor();
  await page.reload();
  await button("Start run").waitFor();
  assert.equal(await button("Drift").getAttribute("aria-pressed"), "true");
  await button("Edit Warm-up").click();
  assert.equal(await page.getByLabel("Minutes", { exact: true }).inputValue(), "1");
  assert.equal(await page.getByLabel("Steps per minute", { exact: true }).inputValue(), "156");
  await button("Save stage").click();

  const sessionDownloads = [];
  page.on("download", (download) => sessionDownloads.push(download));
  // Fast devices may finish the local export between two Playwright clicks.
  // Switch style on the first DOM update that exposes the cancel control.
  await page.evaluate(() => {
    const switchStyle = new MutationObserver(() => {
      const buttons = [...document.querySelectorAll("button")];
      if (!buttons.some((item) => (item.ariaLabel || item.textContent).trim() === "Cancel export")) return;
      const drive = buttons.find((item) => (item.ariaLabel || item.textContent).trim() === "Drive");
      if (drive) {
        switchStyle.disconnect();
        drive.click();
      }
    });
    switchStyle.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  });
  await button("Export WAV").click();
  await page.waitForFunction(() => [...document.querySelectorAll('button[aria-pressed="true"]')]
    .some((item) => (item.ariaLabel || item.textContent).trim() === "Drive"));
  await button("Export WAV").waitFor();
  const soundtrack = await downloadWav();
  checkSoundtrack(soundtrack, 180);
  assert.equal(sessionDownloads.length, 1, "Only the current soundtrack should download");
  assert.match(sessionDownloads[0].suggestedFilename(), /Drive.*\.wav$/i);
  console.log("Run player passed on mobile: presets, playback, style change, draft restore and three-minute WAV.");

  await button("Music studio").click();
  await button("Multi-track planner").click();
  await importWav(single, ".multi-track-planner");
  await page.getByText("Confirm imported tracks", { exact: true }).first().waitFor();
  await button("Next").click();
  await page.locator(".custom-plan-part").first().waitFor();
  assert.deepEqual(await page.locator(".custom-plan-part").evaluateAll(parts =>
    parts.map(part => Array.from(part.querySelectorAll("input"), input => input.value))),
    [["1", "156"], ["1", "165"], ["1", "150"]],
    "All edited stages were handed to the planner in workout order");
  assert.deepEqual(errors, []);
  console.log("Studio passed fixed-run and stage handoff, single/multi editing, return navigation, preview and WAV export.");
} finally {
  await browser?.close();
  await server.close();
}
