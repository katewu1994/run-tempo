import { useCallback, useEffect, useRef, useState } from "react";
import {
  prepareRunArrangement,
  exportRunArrangement,
  RUN_STAGE_FADE_SEC,
  type RunArrangement,
} from "../audio/runArrangement";
import type { SessionDraft } from "../domain/runSession";
import { downloadBlob } from "../utils/downloadBlob";

type PlayState =
  | "ready"
  | "generating"
  | "starting"
  | "playing"
  | "paused"
  | "finished";
type ActiveRun = {
  origin: number;
  initial: number;
  end: number;
  nodes: AudioBufferSourceNode[];
};

export function useRunPlayer() {
  const context = useRef<AudioContext | null>(null);
  const output = useRef<GainNode | null>(null);
  const run = useRef<ActiveRun | null>(null);
  const prep = useRef<AbortController | null>(null);
  const exporting = useRef<AbortController | null>(null);
  const position = useRef(0);
  const [elapsed, showElapsed] = useState(0);
  const [status, setStatus] = useState<PlayState>("ready");
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState("");
  const volume = useRef(0.8);
  // A completed arrangement is immutable. Seeking and resuming can reuse
  // its eight-bar AudioBuffers instead of synthesizing the same notes again.
  const cached = useRef<{
    draft: SessionDraft;
    arrangement: RunArrangement;
  } | null>(null);
  const prepare = useCallback(
    async (draft: SessionDraft, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (cached.current?.draft === draft) return cached.current.arrangement;
      const arrangement = await prepareRunArrangement(
        draft.stages,
        draft.style,
        signal,
      );
      signal.throwIfAborted();
      cached.current = { draft, arrangement };
      return arrangement;
    },
    [],
  );
  const latestPosition = useCallback(() => {
    const active = run.current;
    if (!active || !context.current) return position.current;
    return Math.min(
      active.end,
      active.initial + Math.max(0, context.current.currentTime - active.origin),
    );
  }, []);

  const stopAudio = useCallback(() => {
    prep.current?.abort();
    prep.current = null;
    const old = run.current;
    run.current = null;
    old?.nodes.forEach((node) => {
      node.onended = null;
      try {
        node.stop();
      } catch {
        /* Already ended. */
      }
      node.disconnect();
    });
    output.current?.disconnect();
    output.current = null;
  }, []);

  const pause = useCallback(() => {
    const at = latestPosition();
    stopAudio();
    position.current = at;
    showElapsed(at);
    setStatus("paused");
  }, [latestPosition, stopAudio]);

  const cancelExport = useCallback(() => {
    exporting.current?.abort();
    exporting.current = null;
    setProgress(null);
  }, []);

  const rewind = useCallback(
    (at = 0) => {
      stopAudio();
      position.current = at;
      showElapsed(at);
      setStatus(at ? "paused" : "ready");
      setError("");
    },
    [stopAudio],
  );

  const regenerate = async (draft: SessionDraft) => {
    const at = latestPosition();
    rewind(at);
    cancelExport();
    const token = new AbortController();
    prep.current = token;
    setStatus("generating");
    try {
      await prepare(draft, token.signal);
      token.signal.throwIfAborted();
      setStatus(at ? "paused" : "ready");
      return true;
    } catch {
      if (!token.signal.aborted) {
        setStatus(at ? "paused" : "ready");
        setError("Could not generate this tempo. Please try again.");
      }
      return false;
    }
  };

  const play = useCallback(
    async (draft: SessionDraft, start = position.current) => {
      stopAudio();
      setError("");
      const token = new AbortController();
      prep.current = token;
      const end = draft.stages.reduce(
        (sum, stage) => sum + stage.minutes * 60,
        0,
      );
      const at = start >= end ? 0 : Math.max(0, start);
      position.current = at;
      showElapsed(at);
      setStatus("starting");
      try {
        const ctx = context.current ?? new AudioContext();
        context.current = ctx;
        // Resume directly in the user's gesture, before preparing any audio.
        const [, arrangement] = await Promise.all([
          ctx.resume(),
          prepare(draft, token.signal),
        ]);
        if (token.signal.aborted) return;
        const master = ctx.createGain();
        master.gain.value = volume.current;
        master.connect(ctx.destination);
        output.current = master;
        const origin = ctx.currentTime + 0.04;
        const active: ActiveRun = { origin, initial: at, end, nodes: [] };
        run.current = active;
        for (const segment of arrangement.segments) {
          if (segment.endSec <= at) continue;
          const from = Math.max(at, segment.startSec);
          const begin = origin + from - at;
          const finish = origin + segment.endSec - at;
          const fade = Math.min(RUN_STAGE_FADE_SEC, (finish - begin) / 2);
          const src = ctx.createBufferSource();
          src.buffer = segment.loop;
          src.loop = true;
          const envelope = ctx.createGain();
          envelope.gain.setValueAtTime(0, begin);
          envelope.gain.linearRampToValueAtTime(1, begin + fade);
          envelope.gain.setValueAtTime(1, finish - fade);
          envelope.gain.linearRampToValueAtTime(0, finish);
          src.connect(envelope);
          envelope.connect(master);
          active.nodes.push(src);
          src.start(begin, (from - segment.startSec) % segment.loop.duration);
          src.stop(finish);
          src.onended = () => {
            src.disconnect();
            envelope.disconnect();
            if (
              src === active.nodes[active.nodes.length - 1] &&
              run.current === active
            ) {
              stopAudio();
              position.current = end;
              showElapsed(end);
              setStatus("finished");
            }
          };
        }
        ctx.onstatechange = () => {
          if (run.current && ctx.state !== "running") pause();
        };
        setStatus("playing");
      } catch {
        if (token.signal.aborted) return;
        stopAudio();
        setStatus(at ? "paused" : "ready");
        setError(
          "Audio could not start. Check your browser’s audio settings and try again.",
        );
      }
    },
    [stopAudio, pause, prepare],
  );

  useEffect(() => {
    if (status !== "playing") return;
    const timer = window.setInterval(() => showElapsed(latestPosition()), 170);
    return () => clearInterval(timer);
  }, [status, latestPosition]);

  const setVolume = (value: number) => {
    volume.current = value;
    if (context.current && output.current) {
      output.current.gain.setTargetAtTime(
        value,
        context.current.currentTime,
        0.015,
      );
    }
  };
  const saveAudio = async (draft: SessionDraft, title: string) => {
    cancelExport();
    const token = new AbortController();
    exporting.current = token;
    setProgress(0);
    setError("");
    try {
      const arrangement = await prepare(draft, token.signal);
      const wav = await exportRunArrangement(
        arrangement,
        title,
        token.signal,
        (ratio) => {
          if (!token.signal.aborted) setProgress(ratio);
        },
      );
      if (!token.signal.aborted) downloadBlob(wav, title + ".wav");
    } catch {
      if (!token.signal.aborted)
        setError(
          "Could not export this run. Try shortening a stage or freeing some memory.",
        );
    } finally {
      if (exporting.current === token) cancelExport();
    }
  };
  useEffect(
    () => () => {
      stopAudio();
      exporting.current?.abort();
      if (context.current) {
        context.current.onstatechange = null;
        void context.current.close().catch(() => {});
        context.current = null;
      }
    },
    [stopAudio],
  );

  return {
    elapsed,
    status,
    error,
    progress,
    play,
    pause,
    rewind,
    regenerate,
    latestPosition,
    setVolume,
    saveAudio,
    cancelExport,
  };
}
