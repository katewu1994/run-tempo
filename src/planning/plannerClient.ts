import { getTrackTempo } from "./trackTempo";
import type {
  CandidateScore,
  OpenAISelectionPlan,
  RunningPlan,
  TrackFeature,
} from "../domain/mixTypes";

export type PlannerInput = {
  runningPlan: RunningPlan;
  tracks: TrackFeature[];
  topCandidatesBySegment: Array<{
    segmentId: string;
    topCandidates: CandidateScore[];
  }>;
  rules: {
    allowTrackReuse: boolean;
    allowLoop: boolean;
    maxTracksPerSegment: number;
    preferStableCadenceGrid: boolean;
    minRepeatGapTracks: number;
    preferFolderVariety: boolean;
  };
};

// Same-origin in production and through Vite's /api proxy during development.
export const PLANNER_API_BASE_URL =
  import.meta.env?.VITE_PLANNER_API_BASE_URL?.trim() ?? "";

// Only candidates can be ranked. Local IDs can contain filenames, so use
// request-scoped aliases in both the feature list and the score matrix.
function prepareRequest(input: PlannerInput) {
  const aliases = new Map<string, string>();
  const localIds = new Map<string, string>();
  const topCandidatesBySegment = input.topCandidatesBySegment.map((group) => ({
    segmentId: group.segmentId,
    topCandidates: group.topCandidates.map((candidate) => {
      const trackId = aliases.get(candidate.trackId) ?? `track-${aliases.size + 1}`;
      aliases.set(candidate.trackId, trackId);
      localIds.set(trackId, candidate.trackId);
      return { ...candidate, trackId };
    }),
  }));
  const tracks = input.tracks.flatMap((track) => {
    const trackId = aliases.get(track.trackId);
    if (!trackId) return [];
    // Explicit allowlist keeps paths, import keys and future local-only fields off the wire.
    return [{
      trackId,
      fileName: trackId,
      sourceKind: track.sourceKind,
      embeddedCadenceBpm: track.embeddedCadenceBpm,
      durationSec: track.durationSec,
      detectedBpm: getTrackTempo(track),
      bpmCandidates: track.bpmCandidates,
      beatConfidence: track.beatConfidence,
      tempoStability: track.tempoStability,
      rawEnergyFeatures: null,
      normalizedEnergyScore: track.normalizedEnergyScore,
      musicalKey: track.musicalKey,
      mood: track.mood,
      energyStructure: track.energyStructure,
    }];
  });
  const payload = {
    runningPlan: input.runningPlan,
    tracks,
    topCandidatesBySegment,
    rules: { ...input.rules, preferFolderVariety: false },
  };
  return { payload, localIds };
}

function restorePlan(
  result: OpenAISelectionPlan,
  { payload, localIds }: ReturnType<typeof prepareRequest>,
): OpenAISelectionPlan {
  const invalid = new Error("The planner returned an invalid ranking.");
  if (
    !result?.mixTitle?.trim() ||
    !Array.isArray(result.segmentPlans) ||
    result.segmentPlans.length !== payload.topCandidatesBySegment.length
  ) throw invalid;

  const segmentPlans = payload.topCandidatesBySegment.map(({ segmentId, topCandidates }) => {
    const ranked = result.segmentPlans.find((plan) => plan.segmentId === segmentId)
      ?.rankedTrackSelections;
    if (!Array.isArray(ranked) || !ranked.length || ranked.length > payload.rules.maxTracksPerSegment) {
      throw invalid;
    }
    const seen = new Set<string>();
    const rankedTrackSelections = ranked.map((selection) => {
      const trackId = localIds.get(selection.trackId);
      const candidate = topCandidates.find((item) => item.trackId === selection.trackId);
      if (
        !trackId || seen.has(trackId) || !candidate ||
        selection.selectedBpmInterpretation !== candidate.interpretation
      ) throw invalid;
      seen.add(trackId);
      return { ...selection, trackId };
    });
    return { segmentId, rankedTrackSelections };
  });
  return { mixTitle: result.mixTitle, segmentPlans };
}

export class HttpMixPlannerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 70_000,
  ) {}

  async createSelectionPlan(input: PlannerInput, signal?: AbortSignal): Promise<OpenAISelectionPlan> {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    const request = prepareRequest(input);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timeout = setTimeout(abort, this.timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });

    try {
      const response = await fetch(buildPlannerUrl(this.baseUrl, "/api/openai/mix-plan"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request.payload),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`AI planner returned HTTP ${response.status}.`);
      const result: OpenAISelectionPlan = await response.json();
      return restorePlan(result, request);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }
}

function buildPlannerUrl(baseUrl: string, path: string): string {
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
  return normalizedBaseUrl ? `${normalizedBaseUrl}${path}` : path;
}
