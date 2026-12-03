import type {
  CandidateScore,
  ExecutableMixPlan,
  MixPlanVariant,
  OpenAISelectionPlan,
} from "../domain/mixTypes";

type CandidateGroup = {
  segmentId: string;
  topCandidates: CandidateScore[];
};

export function summarizePlayback(
  blocks: ExecutableMixPlan["blocks"],
  candidateGroups: CandidateGroup[],
): MixPlanVariant["summary"] {
  const candidateScoreByKey = new Map<string, number>();

  for (const group of candidateGroups) {
    for (const candidate of group.topCandidates) {
      candidateScoreByKey.set(
        `${group.segmentId}:${candidate.trackId}`,
        candidate.totalScore,
      );
    }
  }

  const uniqueTrackIds = new Set<string>();
  let totalScore = 0;
  let scoreCount = 0;
  for (const block of blocks) {
    uniqueTrackIds.add(block.trackId);
    const score = candidateScoreByKey.get(`${block.segmentId}:${block.trackId}`);
    if (score !== undefined) {
      totalScore += score;
      scoreCount++;
    }
  }
  return {
    uniqueTrackCount: uniqueTrackIds.size,
    selectionCount: blocks.length,
    repeatCount: blocks.length - uniqueTrackIds.size,
    averageCandidateScore: scoreCount ? totalScore / scoreCount : 0,
  };
}

export function moveSelection(
  plan: OpenAISelectionPlan,
  segmentId: string,
  fromIndex: number,
  toIndex: number,
): OpenAISelectionPlan {
  return {
    ...plan,
    segmentPlans: plan.segmentPlans.map((segmentPlan) => {
      if (segmentPlan.segmentId !== segmentId) {
        return segmentPlan;
      }

      const selections = [...segmentPlan.rankedTrackSelections];

      if (
        fromIndex < 0 ||
        fromIndex >= selections.length ||
        toIndex < 0 ||
        toIndex >= selections.length
      ) {
        return segmentPlan;
      }

      const [moved] = selections.splice(fromIndex, 1);
      selections.splice(toIndex, 0, moved);

      return { ...segmentPlan, rankedTrackSelections: selections };
    }),
  };
}
