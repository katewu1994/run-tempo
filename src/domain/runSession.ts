import {
  DEFAULT_RUNNING_PLAN_SETTINGS,
  MAX_FIXED_CADENCE,
  MAX_MULTI_TRACK_DURATION_MIN,
  MAX_RUNNING_BPM,
  MIN_FIXED_CADENCE,
  MIN_RUNNING_BPM,
  type RunningPlanSettings,
} from "./runningPlanBuilder";
import type { RunSegmentName } from "./mixTypes";

export { MIN_FIXED_CADENCE, MAX_FIXED_CADENCE } from "./runningPlanBuilder";

export type SessionStage = {
  id: string;
  label: string;
  cadence: number;
  minutes: number;
};
export type SessionPreset = {
  id: string;
  name: string;
  description: string;
  stages: SessionStage[];
};
export type SessionStyle = "pulse" | "drift" | "drive";
export type SessionDraft = {
  presetId: string;
  style: SessionStyle;
  stages: SessionStage[];
};

export const FIXED_PRESET_ID = "fixed";

const STAGE_SEGMENTS = new Map<string, RunSegmentName>([
  ["warmup", "warmup"],
  ["steady", "steady"],
  ["cooldown", "cooldown"],
  ["recovery", "recovery"],
  ["effort-1", "tempo"],
  ["effort-2", "tempo"],
  ["build", "steady"],
  ["tempo", "tempo"],
]);

export function getStudioPlanSettings(draft: SessionDraft): RunningPlanSettings {
  if (draft.presetId === FIXED_PRESET_ID) {
    const { cadence, minutes } = draft.stages[0];
    return {
      ...DEFAULT_RUNNING_PLAN_SETTINGS,
      mode: "constant",
      constant: { bpm: cadence, durationMin: minutes },
    };
  }

  return {
    ...DEFAULT_RUNNING_PLAN_SETTINGS,
    mode: "custom",
    custom: {
      parts: draft.stages.map(({ id, cadence, minutes }) => ({
        partId: id,
        name: STAGE_SEGMENTS.get(id) ?? "custom",
        durationMin: minutes,
        bpm: cadence,
      })),
    },
  };
}

export const SESSION_PRESETS: SessionPreset[] = [
  {
    id: FIXED_PRESET_ID,
    name: "Fixed tempo",
    description: "Keep one step rate for the whole run.",
    stages: [{ id: "run", label: "Run", cadence: 180, minutes: 20 }],
  },
  {
    id: "steady",
    name: "Steady run",
    description: "Ease in, settle into one cadence, then ease out.",
    stages: [
      { id: "warmup", label: "Warm-up", cadence: 150, minutes: 4 },
      { id: "steady", label: "Steady", cadence: 165, minutes: 12 },
      { id: "cooldown", label: "Cool-down", cadence: 150, minutes: 4 },
    ],
  },
  {
    id: "intervals",
    name: "Intervals",
    description: "Alternate two quicker efforts with a slower recovery.",
    stages: [
      { id: "warmup", label: "Warm-up", cadence: 148, minutes: 3 },
      { id: "effort-1", label: "First effort", cadence: 176, minutes: 3 },
      { id: "recovery", label: "Recovery", cadence: 152, minutes: 2 },
      { id: "effort-2", label: "Second effort", cadence: 176, minutes: 3 },
      { id: "cooldown", label: "Cool-down", cadence: 148, minutes: 3 },
    ],
  },
  {
    id: "progression",
    name: "Progression",
    description: "Raise the cadence in stages before a gentler finish.",
    stages: [
      { id: "warmup", label: "Warm-up", cadence: 146, minutes: 4 },
      { id: "build", label: "Build", cadence: 158, minutes: 6 },
      { id: "tempo", label: "Tempo", cadence: 172, minutes: 6 },
      { id: "cooldown", label: "Cool-down", cadence: 148, minutes: 4 },
    ],
  },
];

const STORAGE_KEY = "run-tempo:run-session:v2";
const LEGACY_STORAGE_KEY = "run-tempo:run-session:v1";

type SessionPosition = {
  stageIndex: number;
  stageStartSec: number;
  stageEndSec: number;
  /** Zero-based within the current stage. Its first beat lands at stageStartSec. */
  beatIndex: number;
  finished: boolean;
};

export function getSessionPosition(
  stages: SessionStage[],
  elapsedSec: number,
): SessionPosition {
  const elapsed = Number.isNaN(elapsedSec) ? 0 : Math.max(0, elapsedSec);
  let stageStartSec = 0;
  for (const [stageIndex, stage] of stages.entries()) {
    const stageEndSec = stageStartSec + stage.minutes * 60;
    if (elapsed < stageEndSec || stageIndex === stages.length - 1) {
      const finished = elapsed >= stageEndSec;
      const beatIndex = finished
        ? Math.ceil(stage.minutes * stage.cadence) - 1
        : Math.floor(((elapsed - stageStartSec) * stage.cadence) / 60);
      return { stageIndex, stageStartSec, stageEndSec, beatIndex, finished };
    }
    stageStartSec = stageEndSec;
  }
  return {
    stageIndex: -1,
    stageStartSec: 0,
    stageEndSec: 0,
    beatIndex: 0,
    finished: true,
  };
}

function defaultDraft(): SessionDraft {
  const preset = SESSION_PRESETS[0];
  return {
    presetId: preset.id,
    style: "pulse",
    stages: preset.stages.map((stage) => ({ ...stage })),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function integerWithin(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

// Copy only editable settings. Playback, timestamps and audio never enter a draft.
function parseDraft(value: unknown): SessionDraft | null {
  if (
    !isRecord(value) ||
    typeof value.presetId !== "string" ||
    !SESSION_PRESETS.some((preset) => preset.id === value.presetId) ||
    (value.style !== "drift" &&
      value.style !== "drive" &&
      value.style !== "pulse") ||
    !Array.isArray(value.stages) ||
    !value.stages.length ||
    value.stages.length > 20
  ) {
    return null;
  }
  const fixed = value.presetId === FIXED_PRESET_ID;
  if (fixed && value.stages.length !== 1) return null;
  const minCadence = fixed ? MIN_FIXED_CADENCE : MIN_RUNNING_BPM;
  const maxCadence = fixed ? MAX_FIXED_CADENCE : MAX_RUNNING_BPM;
  const ids = new Set<string>();
  const stages: SessionStage[] = [];
  let totalMinutes = 0;
  for (const stage of value.stages) {
    if (
      !isRecord(stage) ||
      typeof stage.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(stage.id) ||
      ids.has(stage.id) ||
      typeof stage.label !== "string" ||
      !stage.label.trim() ||
      stage.label.length > 80 ||
      (fixed && (stage.id !== "run" || stage.label !== "Run")) ||
      !integerWithin(stage.cadence, minCadence, maxCadence) ||
      !integerWithin(stage.minutes, 1, MAX_MULTI_TRACK_DURATION_MIN)
    ) {
      return null;
    }
    ids.add(stage.id);
    totalMinutes += stage.minutes;
    if (totalMinutes > MAX_MULTI_TRACK_DURATION_MIN) return null;
    stages.push({
      id: stage.id,
      label: stage.label.trim(),
      cadence: stage.cadence,
      minutes: stage.minutes,
    });
  }
  return { presetId: value.presetId, style: value.style, stages };
}

function readStoredDraft(key: string): SessionDraft | null {
  try {
    const stored = window.localStorage.getItem(key);
    return stored ? parseDraft(JSON.parse(stored)) : null;
  } catch {
    // Private browsing, disabled storage, or invalid JSON can all reach here.
    return null;
  }
}

export function readSessionDraft(): SessionDraft {
  const saved = readStoredDraft(STORAGE_KEY);
  if (saved) return saved;

  // First launch of the fixed-tempo player starts at 180, even for an older
  // installation. Keep its sound preference and leave its plans accessible.
  const draft = defaultDraft();
  const previous = readStoredDraft(LEGACY_STORAGE_KEY);
  if (previous) draft.style = previous.style;
  return draft;
}

export function readPresetStages(presetId: string): SessionStage[] | null {
  const keys = [STORAGE_KEY, STORAGE_KEY + ":" + presetId];
  if (presetId !== FIXED_PRESET_ID) {
    // The earliest version stored only the active draft. Later v1 builds
    // also stored drafts per preset. Reading both retains either layout.
    keys.push(LEGACY_STORAGE_KEY, LEGACY_STORAGE_KEY + ":" + presetId);
  }
  for (const key of keys) {
    const draft = readStoredDraft(key);
    if (draft?.presetId === presetId) return draft.stages;
  }
  return null;
}

export function writeSessionDraft(draft: SessionDraft): boolean {
  const settings = parseDraft(draft);
  if (!settings) return false;
  try {
    const json = JSON.stringify(settings);
    window.localStorage.setItem(STORAGE_KEY, json);
    window.localStorage.setItem(STORAGE_KEY + ":" + settings.presetId, json);
    return true;
  } catch {
    // The current session continues in memory if storage is full or unavailable.
    return false;
  }
}
