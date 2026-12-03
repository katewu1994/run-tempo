import { useEffect, useRef, useState } from "react";
import SiteHeader from "./SiteHeader";
import {
  ArrowDownToLine,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleDot,
  Headphones,
  Maximize2,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  SkipForward,
  Volume2,
  Waves,
  X,
} from "lucide-react";
import {
  FIXED_PRESET_ID,
  MIN_FIXED_CADENCE,
  MAX_FIXED_CADENCE,
  getSessionPosition,
  readSessionDraft,
  readPresetStages,
  SESSION_PRESETS,
  writeSessionDraft,
  type SessionDraft,
  type SessionStage,
  type SessionStyle,
} from "../domain/runSession";
import { MAX_MULTI_TRACK_DURATION_MIN } from "../domain/runningPlanBuilder";
import { useRunPlayer } from "../session/useRunPlayer";
import { RunArtwork } from "./RunArtwork";
import "./run-player.css";

const TWO = (n: number) => String(n).padStart(2, "0");
const time = (s: number) => Math.floor(s / 60) + ":" + TWO(Math.floor(s % 60));
const soundNames: Record<SessionStyle, string> = {
  pulse: "Pulse",
  drift: "Drift",
  drive: "Drive",
};
const soundCopy = {
  pulse: "Plucked synths and a four-on-the-floor kick.",
  drift: "Electric piano over warm, sustained chords.",
  drive: "Syncopated bass with crisp hi-hats.",
};

function Pattern({ id }: { id: string }) {
  const values =
    id === FIXED_PRESET_ID
      ? [16, 16, 16, 16, 16]
      : id === "intervals"
        ? [8, 25, 12, 25, 12]
        : id === "progression"
          ? [7, 12, 17, 23, 28]
          : [10, 17, 17, 17, 10];
  return (
    <svg
      className="rp-pattern"
      width="40"
      height="32"
      viewBox="0 0 40 32"
      aria-hidden="true"
    >
      {values.map((v, i) => (
        <rect
          key={i}
          x={2 + i * 8}
          y={30 - v}
          width="5"
          height={v}
          rx="1"
          fill="currentColor"
        />
      ))}
    </svg>
  );
}

function FixedTempoForm({
  bpm,
  minutes,
  busy,
  regenerate,
}: {
  bpm: number;
  minutes: number;
  busy: boolean;
  regenerate: (bpm: number, minutes: number) => Promise<boolean>;
}) {
  const [value, setValue] = useState(String(bpm));
  useEffect(() => setValue(String(bpm)), [bpm]);
  const [durationInput, setDurationInput] = useState(String(minutes));
  useEffect(() => setDurationInput(String(minutes)), [minutes]);
  const pending = Number(value) !== bpm || Number(durationInput) !== minutes;
  return (
    <form
      className="rp-tempo-form"
      onSubmit={async (event) => {
        event.preventDefault();
        await regenerate(Number(value), Number(durationInput));
      }}
    >
      <div className="rp-tempo-controls">
        <div className="rp-fixed-field">
          <label htmlFor="run-target-bpm">Target BPM</label>
          <input
            id="run-target-bpm"
            name="targetBpm"
            type="number"
            inputMode="numeric"
            min={MIN_FIXED_CADENCE}
            max={MAX_FIXED_CADENCE}
            step="1"
            required
            value={value}
            disabled={busy}
            aria-describedby="run-target-hint"
            onChange={(event) => setValue(event.target.value)}
          />
        </div>
        <div className="rp-fixed-field">
          <label htmlFor="run-minutes">Duration (min)</label>
          <input
            id="run-minutes"
            type="number"
            inputMode="numeric"
            required
            min={1}
            max={MAX_MULTI_TRACK_DURATION_MIN}
            step={1}
            value={durationInput}
            disabled={busy}
            aria-describedby="run-target-hint"
            onChange={(event) => setDurationInput(event.target.value)}
          />
        </div>
        <button className="rp-save" type="submit" disabled={busy}>
          {busy ? "Generating…" : "Regenerate"}
        </button>
      </div>
      <span id="run-target-hint" role="status">
        {pending
          ? `Current audio is ${minutes} min at ${bpm} BPM. Regenerate to apply changes.`
          : `The full run plays at ${bpm} BPM.`}
      </span>
    </form>
  );
}

function StageEditor({
  stage,
  maxMinutes,
  save,
  close,
}: {
  stage: SessionStage;
  maxMinutes: number;
  save: (minutes: number, cadence: number) => void;
  close: () => void;
}) {
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    first.current?.focus();
  }, []);
  return (
    <form
      className="rp-stage-form"
      aria-label={"Edit " + stage.label}
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        save(
          Number(data.get("minutes")),
          Number(data.get("cadence") ?? stage.cadence),
        );
      }}
    >
      <label>
        Minutes
        <input
          ref={first}
          name="minutes"
          type="number"
          required
          step="1"
          min="1"
          max={maxMinutes}
          defaultValue={stage.minutes}
        />
      </label>
      <label>
        Steps per minute
        <input
          name="cadence"
          type="number"
          required
          step="1"
          min="80"
          max="220"
          defaultValue={stage.cadence}
        />
      </label>
      <button className="rp-save" type="submit">
        Save stage
      </button>
      <button
        type="button"
        className="rp-icon"
        aria-label="Cancel edit"
        onClick={close}
      >
        <X size={18} />
      </button>
    </form>
  );
}

export default function RunPlayer({ openStudio }: {
  openStudio: (draft: SessionDraft, currentBpm: number) => void;
}) {
  const [draft, setDraft] = useState<SessionDraft>(readSessionDraft);
  const engine = useRunPlayer();
  const display = useRef<HTMLDialogElement>(null);
  const [savedStages, setSavedStages] = useState(
    () =>
      Object.fromEntries(
        SESSION_PRESETS.map((p) => [p.id, readPresetStages(p.id) ?? p.stages]),
      ) as Record<string, SessionStage[]>,
  );
  const [volume, setVolume] = useState(80);
  const [edit, setEdit] = useState<string | null>(null);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  const presetIndex = SESSION_PRESETS.findIndex((p) => p.id === draft.presetId);
  const preset = SESSION_PRESETS[presetIndex];
  const isFixed = draft.presetId === FIXED_PRESET_ID;
  const generating = engine.status === "generating";
  const totalMinutes = draft.stages.reduce((sum, s) => sum + s.minutes, 0);
  const duration = totalMinutes * 60;
  const at = getSessionPosition(draft.stages, engine.elapsed);
  const current = draft.stages[at.stageIndex];
  const isPlaying = engine.status === "playing" || engine.status === "starting";
  const enterStudio = () => {
    const position = getSessionPosition(draft.stages, engine.latestPosition());
    if (isPlaying || generating) engine.pause();
    engine.cancelExport();
    openStudio(draft, draft.stages[position.stageIndex].cadence);
  };
  const changed = draft.stages.some(
    (stage, i) =>
      stage.minutes !== preset.stages[i]?.minutes ||
      stage.cadence !== preset.stages[i]?.cadence,
  );
  const [storageFailed, setStorageFailed] = useState(false);
  useEffect(() => {
    // No audio or playback position is persisted.
    setStorageFailed(!writeSessionDraft(draft));
    setSavedStages((prev) => ({ ...prev, [draft.presetId]: draft.stages }));
  }, [draft]);

  const replacePlan = (next: SessionDraft) => {
    engine.rewind();
    engine.cancelExport();
    setEdit(null);
    setDraft(next);
  };
  const changeStyle = (style: SessionStyle) => {
    if (draft.style === style) return;
    if (generating) engine.rewind(engine.latestPosition());
    const next = { ...draft, style };
    engine.cancelExport();
    setDraft(next);
    if (isPlaying) void engine.play(next, engine.latestPosition());
  };
  const regenerateFixedTempo = async (bpm: number, minutes: number) => {
    const next = {
      ...draft,
      stages: [{ ...current, cadence: bpm, minutes }],
    };
    if (!(await engine.regenerate(next))) return false;
    setDraft(next);
    const elapsed = engine.latestPosition();
    if (elapsed >= minutes * 60) engine.rewind();
    if (isPlaying)
      void engine.play(next, elapsed >= minutes * 60 ? 0 : elapsed);
    return true;
  };
  const seek = (to: number) => {
    if (isPlaying && to < duration) void engine.play(draft, to);
    else engine.rewind(to);
  };
  const closeEditor = () => {
    if (edit) editButtons.current.get(edit)?.focus();
    setEdit(null);
  };
  const title =
    "RunTempo - " +
    preset.name +
    (isFixed ? " - " + current.cadence + " BPM" : "") +
    " - " +
    totalMinutes +
    "min - " +
    soundNames[draft.style];
  const playLabel = isPlaying
    ? "Pause run"
    : engine.status === "finished" || engine.elapsed >= duration
      ? "Replay run"
      : engine.status === "paused"
        ? "Resume run"
        : "Start run";
  const exportButton = (
    <button
      className="rp-export"
      disabled={generating}
      onClick={() =>
        engine.progress !== null
          ? engine.cancelExport()
          : void engine.saveAudio(draft, title)
      }
    >
      {engine.progress !== null ? (
        <X size={16} />
      ) : (
        <ArrowDownToLine size={16} />
      )}
      {engine.progress !== null ? "Cancel export" : "Export WAV"}
    </button>
  );
  const exportProgress = engine.progress !== null && (
    <div className="rp-export-progress">
      <progress
        value={engine.progress}
        max="1"
        aria-label="WAV export progress"
      />
      <span>Preparing WAV · {Math.round(engine.progress * 100)}%</span>
    </div>
  );
  const restorePreset = changed && (
    <button
      onClick={() =>
        replacePlan({
          ...draft,
          stages: preset.stages.map((s) => ({ ...s })),
        })
      }
    >
      Restore preset
    </button>
  );
  let from = 0;
  return (
    <main className="rp">
      <SiteHeader
        current="player"
        onNavigate={(page) => page === "studio" && enterStudio()}
      />
      <div className="rp-width rp-main">
        <div className="rp-intro">
          <div className="rp-page-title">
            <h1 id="run-player-title" tabIndex={-1}>
              Run player<span aria-hidden="true">.</span>
            </h1>
          </div>
          {isFixed && (
            <FixedTempoForm
              bpm={current.cadence}
              minutes={totalMinutes}
              busy={generating}
              regenerate={regenerateFixedTempo}
            />
          )}
        </div>
        <div className="rp-deck">
          <section className="rp-player" aria-label="Session player">
            <div className={"rp-cover rp-cover-" + preset.id}>
              <RunArtwork
                presetId={preset.id}
                progress={Math.min(1, engine.elapsed / duration)}
              />
              <div className="rp-cover-content">
                <span className="rp-series">
                  <i /> {preset.name}
                </span>
                <h2>
                  {isFixed ? (
                    <>
                      {current.cadence}
                      <small> BPM</small>
                    </>
                  ) : (
                    preset.name
                  )}
                </h2>
                <div className="rp-cover-stats">
                  <span>
                    <b>{totalMinutes}</b> MIN
                  </span>
                  {!isFixed && (
                    <span>
                      <b>{TWO(draft.stages.length)}</b> STAGES
                    </span>
                  )}
                </div>
              </div>
            </div>
            <div className="rp-transport">
              <div className="rp-now">
                <div>
                  <span className={"rp-light" + (isPlaying ? " on" : "")} />
                  {engine.status === "finished"
                    ? "Run complete"
                    : current.label}
                  <span className="rp-track-divider">/</span>
                  <span className="rp-now-style">
                    {soundNames[draft.style]}
                  </span>
                </div>
                <span>
                  {current.cadence} {isFixed ? "BPM" : "SPM"}
                </span>
              </div>
              <label className="rp-scrub">
                <span className="sr-only">Session position in seconds</span>
                <input
                  type="range"
                  min="0"
                  max={duration}
                  step="1"
                  value={Math.floor(engine.elapsed)}
                  aria-valuetext={
                    time(engine.elapsed) + " of " + time(duration)
                  }
                  style={{
                    backgroundSize:
                      (engine.elapsed / duration) * 100 + "% 100%",
                  }}
                  onChange={(e) => seek(Number(e.target.value))}
                />
              </label>
              <div className="rp-times">
                <span>{time(engine.elapsed)}</span>
                <span>{time(duration)}</span>
              </div>
              <div
                className={
                  isFixed ? "rp-playrow rp-fixed-playrow" : "rp-playrow"
                }
              >
                <button
                  className="rp-play"
                  disabled={generating}
                  onClick={() =>
                    isPlaying ? engine.pause() : void engine.play(draft)
                  }
                >
                  {isPlaying ? (
                    <Pause size={16} fill="currentColor" />
                  ) : (
                    <Play size={16} fill="currentColor" />
                  )}
                  {playLabel}
                </button>
                {isFixed && exportButton}
                <button
                  className="rp-icon"
                  aria-label="Restart run"
                  title="Restart run"
                  disabled={!isPlaying && !engine.elapsed}
                  onClick={() => seek(0)}
                >
                  <RotateCcw size={18} />
                </button>
                {!isFixed && (
                  <button
                    className="rp-icon"
                    aria-label="Next stage"
                    title="Next stage"
                    disabled={at.stageIndex >= draft.stages.length - 1}
                    onClick={() => seek(at.stageEndSec)}
                  >
                    <SkipForward size={18} />
                  </button>
                )}
                <button
                  className="rp-icon rp-display-toggle"
                  aria-label="Run display"
                  title="Run display"
                  onClick={() => display.current?.showModal()}
                >
                  <Maximize2 size={17} />
                </button>
                <label className="rp-volume">
                  <Volume2 size={17} />
                  <span className="sr-only">Playback volume</span>
                  <input
                    aria-valuetext={volume + "%"}
                    type="range"
                    min="0"
                    max="100"
                    value={volume}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      setVolume(v);
                      engine.setVolume(v / 100);
                    }}
                  />
                </label>
              </div>
              {isFixed && exportProgress}
              <span className="sr-only" role="status">
                {engine.status === "finished"
                  ? "Run complete"
                  : (isPlaying ? "Playing " : "") + current.label}
              </span>
            </div>
          </section>
          <aside className="rp-library" aria-label="Run settings">
            <div className="rp-panel-title">
              <h2>Sessions</h2>
            </div>
            <div className="rp-presets">
              {SESSION_PRESETS.map((p, i) => (
                <button
                  key={p.id}
                  aria-label={p.name}
                  aria-pressed={p.id === preset.id}
                  onClick={() => {
                    if (p.id !== preset.id)
                      replacePlan({
                        presetId: p.id,
                        style: draft.style,
                        stages: savedStages[p.id].map((s) => ({ ...s })),
                      });
                  }}
                >
                  <span className={"rp-pattern-box p" + i}>
                    <Pattern id={p.id} />
                  </span>
                  <span className="rp-preset-info">
                    <strong>{p.name}</strong>
                    <small>
                      {p.id === preset.id
                        ? totalMinutes
                        : savedStages[p.id].reduce(
                            (n, s) => n + s.minutes,
                            0,
                          )}{" "}
                      min ·{" "}
                      {p.id === FIXED_PRESET_ID
                        ? savedStages[p.id][0].cadence + " BPM"
                        : p.stages.length + " stages"}
                    </small>
                  </span>
                  {p.id === preset.id ? (
                    <span className="rp-choice">
                      <Check size={13} />
                    </span>
                  ) : (
                    <ChevronRight size={16} />
                  )}
                </button>
              ))}
            </div>
            <section className="rp-sounds" aria-labelledby="rp-sound-title">
              <div className="rp-panel-title">
                <h2 id="rp-sound-title">Sound</h2>
                <Headphones size={17} />
              </div>
              <div className="rp-sound-choices">
                {(["pulse", "drift", "drive"] as const).map((s, i) => {
                  const Icon = [CircleDot, Waves, ActivityBars][i];
                  return (
                    <button
                      key={s}
                      aria-label={soundNames[s]}
                      aria-pressed={draft.style === s}
                      onClick={() => changeStyle(s)}
                    >
                      <Icon size={16} />
                      {soundNames[s]}
                    </button>
                  );
                })}
              </div>
              <p>{soundCopy[draft.style]}</p>
            </section>
          </aside>
        </div>
        <dialog
          ref={display}
          className="rp-display"
          aria-labelledby="rp-display-heading"
        >
          <div className="rp-display-inner">
            <div className="rp-display-top">
              <h2 id="rp-display-heading">Run display</h2>
              <form method="dialog">
                <button
                  autoFocus
                  aria-label="Close run display"
                  className="rp-icon"
                >
                  <X size={24} />
                </button>
              </form>
            </div>
            <div className="rp-display-center">
              <p className="rp-display-marker">
                {preset.name}
                {!isFixed &&
                  ` · Stage ${at.stageIndex + 1} of ${draft.stages.length}`}
              </p>
              <p className="rp-display-stage" role="status">
                {engine.status === "finished" ? "Run complete" : current.label}
              </p>
              <div className="rp-digits">{current.cadence}</div>
              <p className="rp-display-unit">Steps per minute</p>
              <p className="rp-countdown">
                {time(Math.max(0, Math.ceil(at.stageEndSec - engine.elapsed)))}{" "}
                <small>{isFixed ? "remaining" : "left in stage"}</small>
              </p>
            </div>
            {engine.error && <p role="alert">{engine.error}</p>}
            <div className="rp-display-actions">
              <button
                className="rp-play"
                disabled={generating}
                onClick={() =>
                  isPlaying ? engine.pause() : void engine.play(draft)
                }
              >
                {isPlaying ? <Pause size={20} /> : <Play size={20} />}{" "}
                {playLabel}
              </button>
              {!isFixed && (
                <button
                  className="rp-skip"
                  disabled={at.stageIndex >= draft.stages.length - 1}
                  onClick={() => seek(at.stageEndSec)}
                >
                  <SkipForward size={20} /> Next stage
                </button>
              )}
            </div>
          </div>
        </dialog>
        {engine.error && (
          <p role="alert" className="rp-error">
            {engine.error}
          </p>
        )}
        {isFixed ? (
          (storageFailed || changed) && (
            <div className="rp-footnote">
              {storageFailed && <span>Settings available for this visit.</span>}
              {restorePreset}
            </div>
          )
        ) : (
          <section className="rp-stages" aria-labelledby="rp-stage-title">
            <div className="rp-stages-head">
              <div>
                <h2 id="rp-stage-title">Stage schedule</h2>
              </div>
              {exportButton}
            </div>
            {exportProgress}
            <p className="rp-schedule-desc">{preset.description}</p>
            <ol className="rp-stage-list">
              {draft.stages.map((stage, i) => {
                const start = from;
                from += stage.minutes * 60;
                return (
                  <li
                    key={stage.id}
                    className={i === at.stageIndex ? "current" : ""}
                  >
                    <div className="rp-stage-row">
                      <button
                        className="rp-stage-jump"
                        aria-label={"Go to " + stage.label}
                        onClick={() => seek(start)}
                      >
                        <span className="rp-number">{TWO(i + 1)}</span>
                        <strong>{stage.label}</strong>
                      </button>
                      <span className="rp-stage-time">
                        {time(start)} – {time(from)}
                      </span>
                      <span className="rp-stage-cadence">
                        <strong>{stage.cadence}</strong> SPM
                      </span>
                      <button
                        type="button"
                        aria-label={"Edit " + stage.label}
                        aria-expanded={edit === stage.id}
                        ref={(el) => {
                          if (el) editButtons.current.set(stage.id, el);
                          else editButtons.current.delete(stage.id);
                        }}
                        className="rp-icon"
                        onClick={() =>
                          setEdit(edit === stage.id ? null : stage.id)
                        }
                      >
                        <Pencil size={15} />
                      </button>
                    </div>
                    {edit === stage.id && (
                      <StageEditor
                        stage={stage}
                        maxMinutes={
                          MAX_MULTI_TRACK_DURATION_MIN -
                          totalMinutes +
                          stage.minutes
                        }
                        close={closeEditor}
                        save={(minutes, cadence) => {
                          closeEditor();
                          replacePlan({
                            ...draft,
                            stages: draft.stages.map((s) =>
                              s.id === stage.id
                                ? { ...s, minutes, cadence }
                                : s,
                            ),
                          });
                        }}
                      />
                    )}
                  </li>
                );
              })}
            </ol>
            <div className="rp-footnote">
              <span>
                {storageFailed
                  ? "Settings available for this visit."
                  : "Session settings saved on this device."}
              </span>
              {restorePreset}
            </div>
          </section>
        )}
        <footer className="rp-footer">
          <strong>Bring your own music</strong>
          <span>Match songs to your cadence or arrange a multi-track mix.</span>
          <button onClick={enterStudio}>
            Open music studio <ArrowUpRight size={15} />
          </button>
        </footer>
      </div>
    </main>
  );
}

function ActivityBars({ size }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M2 11 5 5v6l4-8v9l4-7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}
