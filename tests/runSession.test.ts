import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FIXED_PRESET_ID, getSessionPosition, getStudioPlanSettings, readPresetStages, readSessionDraft,
  SESSION_PRESETS, writeSessionDraft,
} from "../src/domain/runSession";
import { buildRunningPlanFromSettings } from "../src/domain/runningPlanBuilder";

test("studio plans use the applied player cadence and duration, including the fixed tempo limits", () => {
  for (const cadence of [40, 172, 240]) {
    const settings = getStudioPlanSettings({
      presetId: FIXED_PRESET_ID, style: "drive", stages: [{ id: "run", label: "Run", cadence, minutes: 37 }],
    });
    const plan = buildRunningPlanFromSettings(settings);
    assert.equal(settings.mode, "constant");
    assert.equal(plan.segments[0].targetCadence, cadence);
    assert.equal(plan.totalDurationSec, 37 * 60);
  }
});

test("a studio workout preserves every edited player stage in order", () => {
  for (const preset of SESSION_PRESETS.filter(({ id }) => id !== FIXED_PRESET_ID)) {
    const stages = preset.stages.map((stage, i) => ({ ...stage, cadence: 156 + i, minutes: i + 1 }));
    const settings = getStudioPlanSettings({ presetId: preset.id, style: "pulse", stages });
    assert.equal(settings.mode, "custom");
    const { segments } = buildRunningPlanFromSettings(settings);
    assert.deepEqual(segments.map(s => [s.targetCadence, s.endSec - s.startSec]),
      stages.map(s => [s.cadence, s.minutes * 60]));
  }
});

test("session progression starts a fresh beat grid at each boundary and ends on the final beat", () => {
  const stages = SESSION_PRESETS.find((preset) => preset.id === "steady")!.stages;
  assert.deepEqual(getSessionPosition(stages, -10), {
    stageIndex: 0, stageStartSec: 0, stageEndSec: 240, beatIndex: 0, finished: false,
  });
  assert.equal(getSessionPosition(stages, 239.99).beatIndex, 599);
  assert.deepEqual(getSessionPosition(stages, 240), {
    stageIndex: 1, stageStartSec: 240, stageEndSec: 960, beatIndex: 0, finished: false,
  });
  assert.deepEqual(getSessionPosition(stages, 1220), {
    stageIndex: 2, stageStartSec: 960, stageEndSec: 1200, beatIndex: 599, finished: true,
  });
  assert.equal(getSessionPosition([], 3).finished, true);
});

test("presets are ready to use, with unique stage IDs and bounded lengths", () => {
  assert.deepEqual(SESSION_PRESETS.map((preset) => preset.id), [FIXED_PRESET_ID, "steady", "intervals", "progression"]);
  for (const { stages } of SESSION_PRESETS) {
    assert.equal(new Set(stages.map((stage) => stage.id)).size, stages.length);
    const minutes = stages.reduce((sum, stage) => sum + stage.minutes, 0);
    assert.ok(minutes >= 10 && minutes <= 25);
  }
});

function withStoredDrafts(run: (stored: Map<string, string>) => void) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
    },
  });
  try {
    run(stored);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

const oldKey = "run-tempo:run-session:v1";
const currentKey = "run-tempo:run-session:v2";

test("new sessions start at a fixed 180, with independently editable stages", () => {
  withStoredDrafts(() => {
    const draft = readSessionDraft();
    assert.deepEqual(draft, {
      presetId: FIXED_PRESET_ID,
      style: "pulse",
      stages: [{ id: "run", label: "Run", cadence: 180, minutes: 20 }],
    });
    draft.stages[0].cadence = 40;
    assert.equal(SESSION_PRESETS[0].stages[0].cadence, 180);
    for (const cadence of [40, 192, 240]) {
      draft.stages[0].cadence = cadence;
      draft.stages[0].minutes = 37;
      assert.equal(writeSessionDraft(draft), true);
      assert.deepEqual(readSessionDraft(), draft);
    }
    for (const cadence of [39, 240.5, 241, NaN]) {
      draft.stages[0].cadence = cadence;
      assert.equal(writeSessionDraft(draft), false);
      assert.equal(readSessionDraft().stages[0].cadence, 240);
    }
  });
});

test("upgrade opens fixed tempo and retains both historical draft layouts", () => {
  withStoredDrafts((stored) => {
    const steady = {
      presetId: "steady", style: "drive" as const,
      stages: [{ id: "warmup", label: "Warm-up", cadence: 153, minutes: 2 }],
    };
    const intervals = {
      presetId: "intervals", style: "pulse" as const,
      stages: [{ id: "effort-1", label: "First effort", cadence: 201, minutes: 5 }],
    };
    stored.set(oldKey, JSON.stringify(steady));
    stored.set(oldKey + ":intervals", JSON.stringify(intervals));

    const first = readSessionDraft();
    assert.equal(first.presetId, FIXED_PRESET_ID);
    assert.equal(first.stages[0].cadence, 180);
    assert.equal(first.style, "drive");
    assert.equal(writeSessionDraft(first), true);
    assert.deepEqual(readPresetStages("steady"), steady.stages);
    assert.deepEqual(readPresetStages("intervals"), intervals.stages);

    const edited = { ...steady, stages: [{ ...steady.stages[0], cadence: 160 }] };
    assert.equal(writeSessionDraft(edited), true);
    assert.deepEqual(readSessionDraft(), edited, "An explicit v2 selection survives reload");
    assert.equal(writeSessionDraft(intervals), true);
    assert.deepEqual(readPresetStages("steady"), edited.stages, "v2 edits take priority over v1");
    assert.deepEqual(readPresetStages(FIXED_PRESET_ID), first.stages);
  });
});

test("draft storage restores only editable settings and tolerates corruption or denial", () => {
  withStoredDrafts((stored) => {
    const draft = readSessionDraft();
    draft.stages[0].cadence = 160;
    draft.style = "drift";
    assert.equal(writeSessionDraft(Object.assign(draft, { playing: true, elapsedSec: 100 })), true);
    assert.equal(readSessionDraft().style, "drift");
    assert.doesNotMatch(stored.get(currentKey)!, /playing|elapsedSec/);

    for (const invalid of [
      "corrupt", '{"presetId":"unknown"}',
      JSON.stringify({ ...draft, stages: [] }),
      JSON.stringify({ ...draft, style: "noise" }),
      JSON.stringify({ ...draft, stages: [draft.stages[0], draft.stages[0]] }),
      JSON.stringify({ ...draft, stages: [{ ...draft.stages[0], id: "other" }] }),
      JSON.stringify({ ...draft, stages: [{ ...draft.stages[0], cadence: 400 }] }),
      JSON.stringify({ ...draft, stages: [{ ...draft.stages[0], minutes: 61 }] }),
    ]) {
      stored.set(currentKey, invalid);
      assert.deepEqual(readSessionDraft().stages, SESSION_PRESETS[0].stages);
    }
    Object.defineProperty(globalThis, "window", {
      configurable: true, value: { get localStorage() { throw Error("disabled"); } },
    });
    assert.equal(writeSessionDraft(draft), false);
    assert.equal(readSessionDraft().presetId, FIXED_PRESET_ID);
  });
});
