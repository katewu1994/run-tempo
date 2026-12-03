import { ZodError } from "zod";
import {
  OpenAISelectionPlanSchema,
  PlannerInputSchema,
  type CandidateScore,
  type OpenAISelectionPlan,
  type PlannerInput,
  type RunSegment,
} from "./schemas.js";

type SegmentPlan = OpenAISelectionPlan["segmentPlans"][number];
type TrackSelection = SegmentPlan["rankedTrackSelections"][number];

const REQUIRED_CLICK_STYLE: TrackSelection["metronomePreference"]["clickStyle"] =
  "sharp_beep";
const REQUIRED_ACCENT_EVERY: TrackSelection["metronomePreference"]["accentEvery"] = 4;

export class PlannerOutputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlannerOutputValidationError";
  }
}

export function parsePlannerInput(raw: unknown): PlannerInput {
  return PlannerInputSchema.parse(raw);
}

export function formatZodError(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "request";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

export function repairAndValidateOpenAISelectionPlan(
  raw: unknown,
  input: PlannerInput,
): OpenAISelectionPlan {
  if (!isRecord(raw)) {
    throw new PlannerOutputValidationError(
      "OpenAI did not return a JSON object.",
    );
  }

  const rankings = new Map<string, string[]>();
  for (const group of Array.isArray(raw.segmentPlans) ? raw.segmentPlans : []) {
    if (!isRecord(group) || typeof group.segmentId !== "string" ||
        !Array.isArray(group.trackIds)) continue;
    rankings.set(group.segmentId, [
      ...(rankings.get(group.segmentId) ?? []),
      ...group.trackIds.filter((id): id is string => typeof id === "string"),
    ]);
  }

  const candidatesBySegment = new Map(input.topCandidatesBySegment.map(
    (group) => [group.segmentId, group.topCandidates],
  ));
  const used = new Set<string>();
  const segments = input.runningPlan.segments.map((segment) => {
    const candidates = [...(candidatesBySegment.get(segment.segmentId) ?? [])]
      .sort((a, b) => b.totalScore - a.totalScore);
    const remaining = new Map(candidates.map((candidate) => [candidate.trackId, candidate]));
    const rankedTrackSelections: TrackSelection[] = [];
    const add = (trackId: string): boolean => {
      if (rankedTrackSelections.length >= input.rules.maxTracksPerSegment) {
        return false;
      }
      const candidate = remaining.get(trackId);
      if (!candidate || (!input.rules.allowTrackReuse && used.has(trackId))) return false;

      rankedTrackSelections.push({
        trackId,
        reason: getCandidateReason(candidate),
        selectedBpmInterpretation: candidate.interpretation,
        metronomePreference: getDefaultMetronomePreference(segment),
      });
      remaining.delete(trackId);
      used.add(trackId);
      return true;
    };

    return {
      plan: { segmentId: segment.segmentId, rankedTrackSelections },
      ranked: rankings.get(segment.segmentId) ?? [],
      candidates,
      add,
    };
  });

  // Reserve one choice for each segment before a long ranking or local fill
  // in an earlier segment consumes all available tracks when reuse is off.
  let hasAISelection = false;
  for (const { ranked, add } of segments) {
    if (ranked.some(add)) hasAISelection = true;
  }
  if (!hasAISelection) {
    throw new PlannerOutputValidationError("OpenAI returned no usable track selections.");
  }
  for (const { plan, candidates, add } of segments) {
    if (!plan.rankedTrackSelections.length && !candidates.some((item) => add(item.trackId))) {
      throw new PlannerOutputValidationError("OpenAI ranking left a segment without tracks.");
    }
  }
  for (const { ranked, add } of segments) {
    for (const id of ranked) add(id);
  }
  for (const { candidates, add } of segments) {
    for (const item of candidates) add(item.trackId);
  }

  const parsed = OpenAISelectionPlanSchema.safeParse({
    mixTitle: `${input.runningPlan.title} RunTempo mix`,
    segmentPlans: segments.map(({ plan }) => plan),
  });

  if (!parsed.success) {
    throw new PlannerOutputValidationError("OpenAI ranking failed validation.");
  }
  return parsed.data;
}

function getDefaultMetronomePreference(
  segment: RunSegment,
): TrackSelection["metronomePreference"] {
  return {
    clickStyle: REQUIRED_CLICK_STYLE,
    clickVolume: getSegmentClickVolume(segment),
    accentEvery: REQUIRED_ACCENT_EVERY,
  };
}

function getSegmentClickVolume(segment: RunSegment): number {
  if (
    segment.name === "warmup" ||
    segment.name === "recovery" ||
    segment.name === "cooldown"
  ) {
    return 0.25;
  }

  if (segment.name === "tempo" || segment.name === "finish") {
    return 0.38;
  }

  return 0.32;
}

function getCandidateReason(candidate: CandidateScore): string {
  return [
    `total ${formatScore(candidate.totalScore)}`,
    `BPM fit ${formatScore(candidate.cadenceFitScore)} at ${candidate.bestCandidateBpm.toFixed(1)} BPM`,
    `energy fit ${formatScore(candidate.energyFitScore)}`,
    `structure fit ${formatScore(candidate.structureFitScore)}`,
    `mood fit ${formatScore(candidate.moodFitScore)}`,
    `stretch ${candidate.requiredStretchPercent.toFixed(1)}%`,
  ].join("; ");
}

function formatScore(value: number): string {
  return Math.round(value).toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
