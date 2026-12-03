import type {
  CandidateScore,
  ExecutableMixPlan,
  GlobalSequenceRules,
  MixPlanStrategy,
  MixPlanVariant,
  OpenAISelectionPlan,
  RunningPlan,
  TrackFeature,
} from "../domain/mixTypes";

import { buildSegmentBlocks, DEFAULT_MIX_CROSSFADE_SEC } from "./buildExecutableMixPlan";
import { summarizePlayback } from "./editSelectionPlan";

const STRATEGIES: MixPlanStrategy[] = ["balanced", "energy", "variety"];

export function createMixPlanVariants(args: {
  runningPlan: RunningPlan;
  tracks: TrackFeature[];
  candidateGroups: Array<{
    segmentId: string;
    topCandidates: CandidateScore[];
  }>;
  rules: GlobalSequenceRules;
  preferredSelectionPlan?: OpenAISelectionPlan | null;
}): MixPlanVariant[] {
  return STRATEGIES.map((strategy) =>
    createVariant({ ...args, strategy }),
  );
}

function createVariant(args: {
  strategy: MixPlanStrategy;
  runningPlan: RunningPlan;
  tracks: TrackFeature[];
  candidateGroups: Array<{
    segmentId: string;
    topCandidates: CandidateScore[];
  }>;
  rules: GlobalSequenceRules;
  preferredSelectionPlan?: OpenAISelectionPlan | null;
}): MixPlanVariant {
  const tracksById = new Map(args.tracks.map((track) => [track.trackId, track]));
  const candidatesBySegmentId = new Map(
    args.candidateGroups.map((group) => [group.segmentId, group.topCandidates]),
  );
  const preferredRank = createPreferredRank(args.preferredSelectionPlan);
  const played: ExecutableMixPlan["blocks"] = [];
  const usageCount = new Map<string, number>();
  const history: string[] = [];
  const gap = Math.max(0, args.rules.minRepeatGapTracks);
  const segmentPlans = args.runningPlan.segments.map((segment) => {
    const available = [...(candidatesBySegmentId.get(segment.segmentId) ?? [])];
    const selections: OpenAISelectionPlan["segmentPlans"][number]["rankedTrackSelections"] = [];
    const recent = history.slice(-Math.max(1, gap));

    const schedule = (allowLoop: boolean) => buildSegmentBlocks({
      segment, selections, tracksById, crossfadeSec: DEFAULT_MIX_CROSSFADE_SEC, allowLoop, trim: true,
    });
    let blocks: ExecutableMixPlan["blocks"] = [];
    while (available.length && selections.length < args.rules.maxTracksPerSegment) {
      const previous = tracksById.get(recent[recent.length - 1]);
      const ranked = available.map((candidate) => {
        const track = tracksById.get(candidate.trackId);
        const lastPlayed = recent.lastIndexOf(candidate.trackId);
        const distance = lastPlayed < 0 ? gap : recent.length - 1 - lastPlayed;
        const score = getStrategyScore({
          candidate, strategy: args.strategy, segmentName: segment.name, track,
          useCount: usageCount.get(candidate.trackId) ?? 0,
          preferredRank: preferredRank.get(`${segment.segmentId}:${candidate.trackId}`),
          previousTrack: previous, preferFolderVariety: args.rules.preferFolderVariety,
        });
        // Within the requested gap, the least recently played track wins.
        // All tracks outside it compete on musical fit.
        return { candidate, gapScore: Math.min(gap, distance), score };
      }).sort((a, b) => b.gapScore - a.gapScore || b.score - a.score);
      const { candidate } = ranked[0];
      available.splice(available.indexOf(candidate), 1);
      selections.push({
        trackId: candidate.trackId,
        selectedBpmInterpretation: candidate.interpretation,
        metronomePreference: {
          clickStyle: "sharp_beep",
          clickVolume: segment.name === "tempo" || segment.name === "finish" ? 0.38 : 0.3,
          accentEvery: 4,
        },
        reason: createReason(args.strategy, candidate),
      });
      blocks = schedule(false);
      recent.push(candidate.trackId);
      if (blocks[blocks.length - 1]?.mixEndSec === segment.endSec) break;
    }

    if (selections.length && blocks[blocks.length - 1]?.mixEndSec !== segment.endSec) {
      blocks = schedule(true);
    }
    for (const block of blocks) {
      played.push(block);
      history.push(block.trackId);
      usageCount.set(block.trackId, (usageCount.get(block.trackId) ?? 0) + 1);
    }
    return { segmentId: segment.segmentId, rankedTrackSelections: selections };
  });

  return {
    variantId: args.strategy,
    selectionPlan: {
      mixTitle: `${args.runningPlan.title} · ${capitalize(args.strategy)}`,
      segmentPlans,
    },
    summary: summarizePlayback(played, args.candidateGroups),
  };
}

function getStrategyScore(args: {
  candidate: CandidateScore;
  strategy: MixPlanStrategy;
  segmentName: RunningPlan["segments"][number]["name"];
  track: TrackFeature | undefined;
  previousTrack: TrackFeature | undefined;
  useCount: number;
  preferredRank: number | undefined;
  preferFolderVariety: boolean;
}): number {
  const preferredBonus = args.preferredRank === undefined
    ? 0
    : Math.max(
        0,
        (args.strategy === "balanced" ? 14 : 7) - args.preferredRank * 2,
      );
  const noveltyBonus = args.strategy === "variety" ? 24 / (args.useCount + 1) : 0;
  const energy = args.track?.normalizedEnergyScore ?? 50;
  const isHighEnergySegment =
    args.segmentName === "tempo" || args.segmentName === "finish";
  const energyDirectionScore = isHighEnergySegment ? energy : 100 - energy;
  const energyBonus =
    args.strategy === "energy"
      ? args.candidate.energyFitScore * 0.25 + energyDirectionScore * 0.15
      : 0;
  const folderBonus =
    args.preferFolderVariety &&
    args.previousTrack?.relativePath &&
    args.track?.relativePath &&
    getParentPath(args.previousTrack.relativePath) !== getParentPath(args.track.relativePath)
      ? 5
      : 0;
  const transitionBonus = getTransitionBonus(
    args.previousTrack,
    args.track,
    args.strategy,
  );

  return (
    args.candidate.totalScore +
    preferredBonus +
    noveltyBonus +
    energyBonus +
    folderBonus +
    transitionBonus -
    args.useCount * (args.strategy === "variety" ? 18 : 8)
  );
}

function getTransitionBonus(
  previous: TrackFeature | undefined,
  next: TrackFeature | undefined,
  strategy: MixPlanStrategy,
): number {
  if (!previous || !next) return 0;
  const keyScore = getKeyCompatibilityScore(
    previous.musicalKey ?? null,
    next.musicalKey ?? null,
  );
  const structureScore = previous.energyStructure && next.energyStructure
    ? 100 - Math.abs(
        previous.energyStructure.closingEnergy - next.energyStructure.openingEnergy,
      )
    : 50;
  const moodScore = getMoodContinuityScore(previous, next);
  const energyScore = previous.normalizedEnergyScore !== null &&
      next.normalizedEnergyScore !== null
    ? 100 - Math.abs(previous.normalizedEnergyScore - next.normalizedEnergyScore)
    : 50;
  const weight = strategy === "balanced" ? 0.1 : 0.07;

  return (
    (keyScore - 50) * weight +
    (structureScore - 50) * 0.06 +
    (moodScore - 50) * 0.05 +
    (energyScore - 50) * 0.04
  );
}

function getMoodContinuityScore(
  previous: TrackFeature,
  next: TrackFeature,
): number {
  const left = previous.mood?.scores;
  const right = next.mood?.scores;
  if (!left || !right) return 50;
  const labels = ["calm", "focused", "uplifting", "intense"] as const;
  const meanDifference = labels.reduce(
    (total, label) => total + Math.abs(left[label] - right[label]),
    0,
  ) / labels.length;
  return Math.max(0, 100 - meanDifference);
}

function createPreferredRank(
  selectionPlan: OpenAISelectionPlan | null | undefined,
): Map<string, number> {
  const result = new Map<string, number>();

  for (const segmentPlan of selectionPlan?.segmentPlans ?? []) {
    segmentPlan.rankedTrackSelections.forEach((selection, index) => {
      result.set(`${segmentPlan.segmentId}:${selection.trackId}`, index);
    });
  }

  return result;
}

function createReason(strategy: MixPlanStrategy, candidate: CandidateScore): string {
  return `${capitalize(strategy)} sequence · score ${Math.round(candidate.totalScore)} · cadence ${Math.round(candidate.cadenceFitScore)} · energy ${Math.round(candidate.energyFitScore)} · structure ${Math.round(candidate.structureFitScore)} · mood ${Math.round(candidate.moodFitScore)} · stretch ${candidate.requiredStretchPercent.toFixed(1)}%`;
}

export function getKeyCompatibilityScore(
  previous: TrackFeature["musicalKey"] | null,
  next: TrackFeature["musicalKey"] | null,
): number {
  if (!previous || !next) return 50;
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const left = names.indexOf(previous.tonic);
  const right = names.indexOf(next.tonic);
  if (left < 0 || right < 0) return 50;
  if (left === right && previous.mode === next.mode) return 100;
  if (previous.mode !== next.mode) {
    const major = previous.mode === "major" ? left : right;
    const minor = previous.mode === "minor" ? left : right;
    if ((major + 9) % 12 === minor) return 95;
  }
  const distance = Math.min((right - left + 12) % 12, (left - right + 12) % 12);
  if (distance === 5) return previous.mode === next.mode ? 88 : 78;
  if (distance <= 2) return 72;
  return 45;
}

function getParentPath(relativePath: string): string {
  const parts = relativePath.split(/[\\/]/);
  return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
