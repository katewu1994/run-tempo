import { getBpmCandidates, normalizeBpm } from "../audio/bpmCandidates";
import type { BpmCandidate, TrackFeature } from "../domain/mixTypes";

export function createPlanningBpmCandidates(detectedBpm: number | null): BpmCandidate[] {
  if (detectedBpm === null || !Number.isFinite(detectedBpm)) {
    return [];
  }

  return getBpmCandidates(detectedBpm).map((candidate) => ({
    bpm: candidate.value,
    interpretation: candidate.relation,
  }));
}

/** Original song pulse, before interpreting it as half-, double- or cross-time. */
export function getTrackTempo(track: TrackFeature): number | null {
  return track.embeddedCadenceBpm ?? track.manualBpm ?? track.detectedBpm ?? track.filenameBpm ?? null;
}

export function setManualTrackBpm(track: TrackFeature, bpm: number | null): TrackFeature {
  if (track.sourceKind !== "raw") return track;
  if (bpm !== null && (!Number.isFinite(bpm) || bpm < 40 || bpm > 240)) return track;
  const manualBpm = bpm === null ? null : normalizeBpm(bpm);
  return {
    ...track,
    manualBpm,
    bpmCandidates: createPlanningBpmCandidates(getTrackTempo({ ...track, manualBpm })),
  };
}
