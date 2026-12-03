import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import RunPlayer from "./components/RunPlayer";
import { getStudioPlanSettings, type SessionDraft } from "./domain/runSession";

const MusicStudio = lazy(() => import("./App"));

export default function Workspace() {
  const [studio, setStudio] = useState(false);
  const [run, setRun] = useState<{ draft: SessionDraft; currentBpm: number } | null>(null);
  const draft = run?.draft;
  const playerPlan = useMemo(() => draft && getStudioPlanSettings(draft), [draft]);
  useEffect(() => {
    if (!run) return;
    window.scrollTo(0, 0);
    if (!studio) document.getElementById("run-player-title")?.focus({ preventScroll: true });
  }, [studio, run]);
  return (
    <>
      <div hidden={studio}>
        <RunPlayer openStudio={(draft, currentBpm) => {
          setRun({ draft, currentBpm });
          setStudio(true);
        }} />
      </div>
      {run && playerPlan && (
        <div hidden={!studio}>
          <Suspense fallback={<p role="status" style={{ padding: "2rem" }}>Opening music studio…</p>}>
            <MusicStudio
              active={studio}
              playerBpm={run.currentBpm}
              playerPlan={playerPlan}
              onReturn={() => setStudio(false)}
            />
          </Suspense>
        </div>
      )}
    </>
  );
}
