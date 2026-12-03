import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRunningPlanFromSettings, DEFAULT_RUNNING_PLAN_SETTINGS } from "../src/domain/runningPlanBuilder";
import type { TrackFeature } from "../src/domain/mixTypes";
import { HttpMixPlannerClient, type PlannerInput } from "../src/planning/plannerClient";
import { getTopCandidatesBySegment } from "../src/planning/scoreCandidates";

const runningPlan = buildRunningPlanFromSettings({ ...DEFAULT_RUNNING_PLAN_SETTINGS, mode: "constant" });
const track: TrackFeature = {
  trackId: "private-song-1", fileName: "private-song.mp3", importKey: "private-key",
  relativePath: "private-folder/private-song.mp3", sourceKind: "raw",
  embeddedCadenceBpm: null, durationSec: 180, detectedBpm: 180,
  bpmCandidates: [{ interpretation: "1:1", bpm: 180 }],
  beatConfidence: null, tempoStability: null, rawEnergyFeatures: null, normalizedEnergyScore: 63,
};
const input: PlannerInput = {
  runningPlan,
  tracks: [track, { ...track, trackId: "private-unused" }],
  topCandidatesBySegment: getTopCandidatesBySegment([track], runningPlan, 10),
  rules: {
    allowTrackReuse: true, allowLoop: true, preferStableCadenceGrid: true,
    minRepeatGapTracks: 3, maxTracksPerSegment: 10, preferFolderVariety: true,
  },
};

function plan(...ids: string[]) {
  return {
    mixTitle: "Run",
    segmentPlans: [{
      segmentId: runningPlan.segments[0].segmentId,
      rankedTrackSelections: ids.map((trackId) => ({
        trackId,
        selectedBpmInterpretation: "1:1",
        reason: "Cadence fit",
        metronomePreference: { clickStyle: "sharp_beep", clickVolume: 0.36, accentEvery: 4 },
      })),
    }],
  };
}

test("AI requests omit unused tracks and identifying fields, and rankings recover local IDs", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const body = String(options.body);
    assert.doesNotMatch(body, /private|relativePath|importKey/);
    const sent = JSON.parse(body);
    assert.equal(sent.tracks.length, 1);
    assert.equal(sent.tracks[0].trackId, sent.topCandidatesBySegment[0].topCandidates[0].trackId);
    assert.equal(sent.tracks[0].normalizedEnergyScore, 63);
    return Response.json(plan(sent.tracks[0].trackId));
  });
  const result = await new HttpMixPlannerClient("").createSelectionPlan(input);
  assert.equal(result.segmentPlans[0].rankedTrackSelections[0].trackId, track.trackId);
});

test("invalid AI rankings are rejected for local fallback", async (t) => {
  for (const body of [{}, plan(), plan("unknown"), plan("track-1", "track-1")]) {
    const stub = t.mock.method(globalThis, "fetch", async () => Response.json(body));
    await assert.rejects(new HttpMixPlannerClient("").createSelectionPlan(input), /invalid ranking/);
    stub.mock.restore();
  }
});

test("cancelling planning aborts the request, even while reading the body", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => ({
    ok: true,
    json: () => {
      controller.abort();
      assert.equal(options.signal?.aborted, true);
      throw new DOMException("Cancelled", "AbortError");
    },
  }));
  await assert.rejects(
    new HttpMixPlannerClient("").createSelectionPlan(input, controller.signal),
    { name: "AbortError" },
  );
});
