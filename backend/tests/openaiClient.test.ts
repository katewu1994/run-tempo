import assert from "node:assert/strict";
import test from "node:test";
import {
  checkOpenAIConnection,
  createOpenAISelectionPlan,
  extractStructuredOutput,
  getOpenAIModelStatusUrl,
} from "../src/openaiClient.js";
import {
  parsePlannerInput,
  PlannerOutputValidationError,
  repairAndValidateOpenAISelectionPlan,
} from "../src/validate.js";

test("extracts structured JSON from the Responses API output shape", () => {
  const parsed = extractStructuredOutput({
    id: "resp_test",
    object: "response",
    output: [
      {
        type: "reasoning",
        id: "rs_test",
      },
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: '{"mixTitle":"Morning run",',
          },
          {
            type: "output_text",
            text: '"segmentPlans":[]}',
          },
        ],
      },
    ],
  });

  assert.deepEqual(parsed, {
    mixTitle: "Morning run",
    segmentPlans: [],
  });
});

test("keeps top-level output_text compatibility", () => {
  assert.deepEqual(
    extractStructuredOutput({
      output_text: '{"mixTitle":"Tempo run","segmentPlans":[]}',
    }),
    {
      mixTitle: "Tempo run",
      segmentPlans: [],
    },
  );
});

test("rejects response objects without Responses API output text", () => {
  assert.throws(
    () => extractStructuredOutput({ candidates: [] }),
    (error: unknown) =>
      error instanceof PlannerOutputValidationError &&
      error.message === "OpenAI response did not contain JSON text.",
  );
});

test("builds the model status URL from the configured Responses endpoint", () => {
  const previousBaseUrl = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = "https://example.test/openai/v1/responses?ignored=1";

  try {
    assert.equal(
      getOpenAIModelStatusUrl("gpt-test/model"),
      "https://example.test/openai/v1/models/gpt-test%2Fmodel",
    );
  } finally {
    restoreEnvironmentVariable("OPENAI_BASE_URL", previousBaseUrl);
  }
});

test("reports connected only when the configured model is accessible", async () => {
  const previousApiKey = process.env.OPENAI_API_KEY;
  const previousModel = process.env.OPENAI_MODEL;
  const previousBaseUrl = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_API_KEY = "test-key";
  process.env.OPENAI_MODEL = "gpt-test";
  delete process.env.OPENAI_BASE_URL;

  try {
    const result = await checkOpenAIConnection((async (input, init) => {
      assert.equal(input, "https://api.openai.com/v1/models/gpt-test");
      assert.equal(
        new Headers(init?.headers).get("Authorization"),
        "Bearer test-key",
      );
      return new Response(null, { status: 200 });
    }) as typeof fetch);

    assert.deepEqual(result, { status: "connected", model: "gpt-test" });
  } finally {
    restoreEnvironmentVariable("OPENAI_API_KEY", previousApiKey);
    restoreEnvironmentVariable("OPENAI_MODEL", previousModel);
    restoreEnvironmentVariable("OPENAI_BASE_URL", previousBaseUrl);
  }
});

test("reports unavailable without exposing a missing API key", async () => {
  const previousApiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;

  try {
    const result = await checkOpenAIConnection();
    assert.equal(result.status, "unavailable");
  } finally {
    restoreEnvironmentVariable("OPENAI_API_KEY", previousApiKey);
  }
});

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }

  process.env[name] = value;
}

function makeInput() {
  const segments = ["warmup", "finish"].map((name, index) => ({
    segmentId: name, name, startSec: index * 120, endSec: (index + 1) * 120,
    targetCadence: 160, targetEnergyRange: { min: 20, max: 80 }, maxStretchPercent: 10,
  }));
  const tracks = ["track-1", "track-2"].map((trackId) => ({
    trackId, fileName: "private-name.mp3", durationSec: 180,
    detectedBpm: 80, bpmCandidates: [{ bpm: 160, interpretation: "2:1" }],
    beatConfidence: null, tempoStability: null, rawEnergyFeatures: null, normalizedEnergyScore: null,
  }));
  return parsePlannerInput({
    runningPlan: { planId: "test", title: "Test", totalDurationSec: 240, segments },
    tracks,
    rules: {
      allowTrackReuse: true, allowLoop: true, maxTracksPerSegment: 2,
      preferStableCadenceGrid: true, minRepeatGapTracks: 1, preferFolderVariety: false,
    },
    topCandidatesBySegment: segments.map(({ segmentId }) => ({
      segmentId,
      topCandidates: tracks.map(({ trackId }, index) => ({
        segmentId, trackId, bestCandidateBpm: 160, interpretation: "2:1",
        cadenceFitScore: 100, energyFitScore: 50, stabilityScore: 50, structureFitScore: 50,
        moodFitScore: 50, stretchRiskScore: 100, totalScore: 75 + index, requiredStretchPercent: 0,
      })),
    })),
  });
}

const ranking = {
  segmentPlans: [{
    segmentId: "warmup",
    trackIds: ["unknown", "track-1", "track-1", "track-2"],
  }],
};

test("requests compact ID rankings from Sol and repairs partial rankings", async (t) => {
  const previousApiKey = process.env.OPENAI_API_KEY;
  const previousModel = process.env.OPENAI_MODEL;
  process.env.OPENAI_API_KEY = "test-key";
  delete process.env.OPENAI_MODEL;
  t.after(() => {
    restoreEnvironmentVariable("OPENAI_API_KEY", previousApiKey);
    restoreEnvironmentVariable("OPENAI_MODEL", previousModel);
  });

  const input = makeInput();
  const original = structuredClone(input);
  const result = await createOpenAISelectionPlan(input, undefined, async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "gpt-6.2-sol");
    assert.equal(body.store, false);
    assert.equal(body.reasoning.effort, "low");
    assert.equal(body.max_output_tokens, 1184);
    const schema = body.text.format.schema;
    assert.deepEqual(Object.keys(schema.properties), ["segmentPlans"]);
    assert.deepEqual(Object.keys(schema.properties.segmentPlans.items.properties), ["segmentId", "trackIds"]);
    assert.equal(body.text.format.strict, true);
    assert.equal(body.input[0].role, "developer");
    assert.equal(body.input[1].role, "user");
    assert.doesNotMatch(body.input[1].content, /private-name|fileName/);
    assert.equal(JSON.parse(body.input[1].content).tracks.length, 2);
    return Response.json({ status: "completed", output_text: JSON.stringify(ranking) });
  });
  assert.deepEqual(input, original);
  assert.equal(result.mixTitle, "Test RunTempo mix");
  const [warmup, finish] = result.segmentPlans;
  assert.deepEqual(warmup.rankedTrackSelections.map((item) => item.trackId), ["track-1", "track-2"]);
  assert.deepEqual(warmup.rankedTrackSelections[0], {
    trackId: "track-1", selectedBpmInterpretation: "2:1",
    reason: "total 75; BPM fit 100 at 160.0 BPM; energy fit 50; structure fit 50; mood fit 50; stretch 0.0%",
    metronomePreference: { clickStyle: "sharp_beep", clickVolume: 0.25, accentEvery: 4 },
  });
  assert.equal(finish.rankedTrackSelections[0].trackId, "track-2");
});

test("reserves a choice for later segments before filling without reuse", () => {
  const input = makeInput();
  input.rules.allowTrackReuse = false;
  const plan = repairAndValidateOpenAISelectionPlan(ranking, input);
  assert.deepEqual(plan.segmentPlans.map((segment) =>
    segment.rankedTrackSelections.map((item) => item.trackId)
  ), [["track-1"], ["track-2"]]);
});

test("rejects invalid candidate references before requesting a ranking", () => {
  const input = makeInput();
  input.topCandidatesBySegment[0].topCandidates[0].trackId = "unknown";
  assert.throws(() => parsePlannerInput(input), /candidate reference/);
  input.topCandidatesBySegment.shift();
  assert.throws(() => parsePlannerInput(input), /Missing candidates/);
});

test("rejects refusals, incomplete output and rankings that are entirely local", () => {
  const output_text = JSON.stringify(ranking);
  for (const response of [
    { status: "incomplete", output_text },
    { output: [{ content: [{ type: "refusal" }] }], output_text },
  ]) {
    assert.throws(() => extractStructuredOutput(response), PlannerOutputValidationError);
  }
  assert.throws(
    () => repairAndValidateOpenAISelectionPlan({ segmentPlans: [] }, makeInput()),
    /no usable track selections/,
  );
});

test("does not echo upstream error or invalid response bodies", async (t) => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";
  t.after(() => restoreEnvironmentVariable("OPENAI_API_KEY", previous));
  for (const status of [200, 401]) {
    await assert.rejects(
      createOpenAISelectionPlan(makeInput(), undefined, async () =>
        new Response("private details", { status, statusText: "private details" })),
      (error: Error) => !error.message.includes("private"),
    );
  }
});

test("propagates client disconnect to the upstream fetch", async (t) => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";
  t.after(() => restoreEnvironmentVariable("OPENAI_API_KEY", previous));
  const controller = new AbortController();
  await assert.rejects(
    createOpenAISelectionPlan(makeInput(), controller.signal, async (_url, init) => {
      controller.abort();
      init?.signal?.throwIfAborted();
      return Response.json({});
    }),
    { name: "AbortError" },
  );
});

test("retains model overrides and caps large plans including reasoning", async (t) => {
  const previousApiKey = process.env.OPENAI_API_KEY;
  const previousModel = process.env.OPENAI_MODEL;
  process.env.OPENAI_API_KEY = "test-key";
  process.env.OPENAI_MODEL = "custom-model";
  t.after(() => {
    restoreEnvironmentVariable("OPENAI_API_KEY", previousApiKey);
    restoreEnvironmentVariable("OPENAI_MODEL", previousModel);
  });

  const input = makeInput();
  for (let i = 0; i < 80; i++) {
    const segmentId = `stage-${i}`;
    input.runningPlan.segments.push({
      ...input.runningPlan.segments[0], segmentId,
      startSec: input.runningPlan.totalDurationSec,
      endSec: input.runningPlan.totalDurationSec + 30,
    });
    input.runningPlan.totalDurationSec += 30;
    input.topCandidatesBySegment.push({
      segmentId,
      topCandidates: input.topCandidatesBySegment[0].topCandidates.map((item) => ({ ...item, segmentId })),
    });
  }
  await createOpenAISelectionPlan(input, undefined, async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "custom-model");
    assert.equal(body.reasoning.effort, "low");
    assert.equal(body.max_output_tokens, 4096);
    return Response.json({ output_text: JSON.stringify(ranking) });
  });
});
