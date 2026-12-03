<div align="center">
  <img src="./public/runtempo-mark.svg" width="84" height="84" alt="" />
  <h1>RunTempo</h1>
  <p><strong>Pick a run. Press play. Let the music set the cadence.</strong></p>
  <p><a href="https://run-tempo-public-964755108831.asia-northeast1.run.app">Open the public demo</a> · <a href="#run-it-locally">Run it locally</a></p>
</div>

RunTempo makes a soundtrack for the run you plan. Open the player and start listening immediately, or enter the music studio to work with your own songs. The run player works without uploads, an account or an API key. The hosted demo may run an earlier version.

![RunTempo player set to a fixed 180 BPM](./docs/run-player.png)

## Play a run

1. Press **Start run** to play at a fixed **180 BPM**. Set **Target BPM** (40–240) and **Duration (min)** (1–60), then choose **Regenerate** to apply them. The player remembers the applied tempo and uses it for the WAV. Choose **Steady run**, **Intervals** or **Progression** for a workout with tempo changes.
2. Try **Pulse**, **Drift** or **Drive** while listening. Each uses an original eight-bar instrumental loop with a distinct bass line, percussion and melody. Your browser synthesizes the music locally.
3. Use the expand button (**Run display**) for a large cadence readout and stage countdown. Pause, resume or skip a stage without leaving the display.
4. In a multi-stage session, use the pencil in **Stage schedule** to change a stage’s minutes or steps per minute. The player keeps each preset's settings on this device. Returning to a session starts it stopped.
5. Select **Export WAV** to take the full soundtrack with you. Live playback in a locked browser depends on your device. For a screen-off run, download the file and play it in your usual music app.

## Use your own music

Open **Music studio** from the run player. **Single track** starts at the current stage’s BPM and fits one song to that pace. **Multi-track planner** takes the whole workout, including each stage’s BPM and duration.

Switch between the player and either editor to continue where you left off. If you change the player settings after editing a song or generating a mix, choose **Use player tempo** or **Use player plan** in the studio to apply them to your work. Imported files and studio edits stay in this tab until you reload or close it.

**BPM** is the number of music beats per minute. **Cadence** is the number of steps per minute. A 90 BPM song can guide a 180-step rhythm with two clicks per beat and no change in playback speed. Choose the cadence that suits your run.

1. In **Single track**, choose an MP3, WAV, M4A or AAC file.
2. Set your target cadence. Compare the tempo estimates, or enter the original song tempo yourself. Choose a click pattern to keep that relationship when you change cadence, or use automatic selection.
3. Listen to the mix. Adjust the click sound, volume, accent and timing.
4. Name the track, choose a cover and export. The WAV includes the click and RunTempo metadata so you can use it again in a workout.

## Build a workout

Try a 20-minute session with five minutes of warm-up, ten minutes at a steady cadence and five minutes of cool-down.

1. In **Multi-track planner**, choose files or a folder. Review the tempo estimates, correct the original BPM where needed, and confirm whether flagged tracks already contain a click.
2. Choose **Constant**, **Intervals** or **Customize**. Set each stage's duration and cadence. Check which stages your library can cover.
3. Choose **Create on device**, or enable **Use AI to rank tracks**. Compare the balanced, energy and variety arrangements. Reorder songs and decide whether to trim the last song to the workout length.
4. Listen to a 20-second excerpt at the start or around a track change. Choose a file name and cover, then export one continuous WAV.

Tracks may repeat to fill the workout. If a stage has no matches, add music near its cadence or adjust the stage. Tracks with a confirmed click allow up to 5% speed adjustment and get no extra click. Unprocessed songs can stretch further, with a warning above 15%.

## What leaves your device?

| Action | What is shared |
| --- | --- |
| Mix local files, preview, generate a cover or export | Music and artwork stay in the browser. The app downloads analysis models as needed. |
| Request AI ranking | RunTempo sends the workout, temporary track IDs, candidate features and scores through its server to OpenAI. Local filenames, folder paths and audio stay on your device. |
| Search for an album cover | The server looks up the artist and album using MusicBrainz and Cover Art Archive. |
| Import from YouTube | The server retrieves and converts audio from the URL you provide. Only import audio you have permission to use. |

AI ranking is optional and only offered when at least one stage has multiple candidates. The browser calculates timing and renders the audio in either mode. If the AI service fails, RunTempo creates the arrangement locally and tells you.

## Before a long run

- Speed changes also change pitch. An estimated beat can drift on live recordings or songs with changing tempo. Listen before exporting.
- Workout plans are limited to 60 minutes. Letting the last song finish can extend the output. Long mixes use substantial browser memory. An hour of stereo 48 kHz audio produces about 691 MB of 16-bit WAV data.
- Export is WAV only. Transfer the file to a player that supports WAV for offline listening. Cover display and input codec support vary by player and browser.
- Download your mix before closing the tab. RunTempo does not provide cloud project storage.

## Run it locally

Use Node.js 22 and npm. From the repository root, run

```sh
npm ci
npm ci --prefix backend
npm run dev
```

Open [localhost:5173](http://localhost:5173). For local files only, `npm run dev:frontend` also works.

- To enable AI, set `OPENAI_API_KEY` in `backend/.env` and restart the backend. The default is [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol). An existing `OPENAI_MODEL` overrides it. Never put the key in a frontend variable.
- For optional YouTube imports, install Python 3 and FFmpeg and run `npm run setup:youtube`.
- Run `npm run check` for the tests and both production builds. With Chrome installed, follow with `npm run test:browser` to exercise the run player, export its soundtrack, and check the music studio export and reimport flow. Pull requests run both commands without paid API calls.

See the [deployment guide](./docs/openai-cloud-run.md) for Docker, Cloud Run and AI usage controls.

## License

Original source code is [MIT licensed](./LICENSE). Bundled models and other third-party assets have separate terms, including AGPL-3.0 and CC BY-NC-SA 4.0. Review the [third-party notices](./THIRD_PARTY_NOTICES.md) before redistribution or commercial use.
