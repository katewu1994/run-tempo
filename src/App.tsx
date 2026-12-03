import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ShieldCheck,
  Square,
} from "lucide-react";
import { analyzeSingleTrackBpm } from "./audio/analyzeSingleTrackBpm";
import { estimateAutoBeatSync } from "./audio/autoBeatSync";
import {
  getClickTempoBpm,
  getClickTempoOptions,
  getRecommendedClickSetup,
  getSingleTrackBpmDecision,
  type BpmCandidateSource,
  type ClickTempoRelation,
} from "./audio/bpmCandidates";
import { decodeAudioFile } from "./audio/decodeAudio";
import { extractRawEnergyFeatures } from "./audio/extractEnergyFeatures";
import {
  encodeWav,
  createWavFileName,
  type WavMetadata,
} from "./audio/exportWav";
import { createMetronomeBuffer } from "./audio/metronome";
import { mixAudio } from "./audio/mix";
import { getTempoRatio, resampleTempo } from "./audio/tempo";
import type { SingleTrackBpmAnalysis } from "./audio/singleTrackBpmTypes";
import type { LoadedAudio, MetronomeSettings } from "./audio/types";
import type { RunningPlanSettings } from "./domain/runningPlanBuilder";
import { BpmPanel } from "./components/BpmPanel";
import { ExportPanel } from "./components/ExportPanel";
import {
  MultiTrackPlanner,
} from "./components/MultiTrackPlanner";
import { PreviewPanel } from "./components/PreviewPanel";
import { UploadPanel } from "./components/UploadPanel";
import { WorkflowGuide, type FlowStep } from "./components/WorkflowGuide";
import SiteHeader from "./components/SiteHeader";
import { APP_COPY, type AppCopy } from "./i18n";
import { downloadBlob } from "./utils/downloadBlob";
import {
  loadSingleTrackSessionSettings,
  saveSingleTrackSessionSettings,
} from "./utils/singleTrackSessionSettings";

type AnalysisStatus = "idle" | "loading" | "analyzing" | "complete" | "failed";
type PlaybackMode = "idle" | "mix";
type ErrorKey = keyof AppCopy["errors"];
type AppMode = "single" | "multi";

type PlaybackHandle = {
  sources: AudioBufferSourceNode[];
  songGainNode?: GainNode;
  metronomeGainNode?: GainNode;
};

const PREVIEW_SECONDS = 30;
const BPM_AUDITION_SONG_GAIN = 0.28;
const BPM_AUDITION_CLICK_GAIN = 0.9;
const DECODE_TIMEOUT_ERROR = "decode-timeout";
const ANALYSIS_TIMEOUT_ERROR = "analysis-timeout";
const ANALYSIS_TIMEOUT_MS = 120000;

function App({ active, playerBpm, playerPlan, onReturn }: {
  active: boolean;
  playerBpm: number;
  playerPlan: RunningPlanSettings;
  onReturn: () => void;
}) {
  const studioTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (active) studioTitle.current?.focus({ preventScroll: true });
  }, [active]);
  const audioContextRef = useRef<AudioContext | null>(null);
  const playbackRequestRef = useRef(0);
  const playbackRef = useRef<PlaybackHandle | null>(null);
  const songGainNodeRef = useRef<GainNode | null>(null);
  const metronomeGainNodeRef = useRef<GainNode | null>(null);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const analysisRequestIdRef = useRef(0);
  const decodeRequestRef = useRef(0);
  const [decoding, setDecoding] = useState(false);
  const [sessionSettings] = useState(loadSingleTrackSessionSettings);
  const targetBpmRef = useRef(playerBpm);
  const [appMode, setAppMode] = useState<AppMode>("single");
  const [multiVisited, setMultiVisited] = useState(false);
  const [loadedAudio, setLoadedAudio] = useState<LoadedAudio | null>(null);
  const [analysisStatus, setAnalysisStatus] = useState<AnalysisStatus>("idle");
  const [bpmAnalysis, setBpmAnalysis] = useState<SingleTrackBpmAnalysis | null>(null);
  const [manualBpm, setManualBpm] = useState<number | null>(null);
  const [selectedDetector, setSelectedDetector] =
    useState<BpmCandidateSource | null>(null);
  const [preferredDetector, setPreferredDetector] =
    useState<BpmCandidateSource | null>(
      sessionSettings.preferredDetector,
    );
  const [patternOverride, setPatternOverride] = useState<ClickTempoRelation | null>(null);
  const [clickRelation, setClickRelation] =
    useState<ClickTempoRelation>("1:1");
  const [targetBpm, setTargetBpm] = useState(playerBpm);
  const [masterGain, setMasterGain] = useState(
    sessionSettings.masterGain,
  );
  const [autoOffsetMs, setAutoOffsetMs] = useState<number | null>(null);
  const [metronomeSettings, setMetronomeSettings] = useState<MetronomeSettings>({
    targetBpm: playerBpm,
    volume: sessionSettings.clickVolume,
    clickStyle: sessionSettings.clickStyle,
    accentEvery: sessionSettings.accentEvery,
    offsetMs: 0,
  });
  const [playbackMode, setPlaybackMode] = useState<PlaybackMode>("idle");
  const [errorKey, setErrorKey] = useState<ErrorKey | null>(null);
  const [currentStep, setCurrentStep] = useState(1);
  const previousStep = useRef(1);
  const stepTitleRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    if (appMode === "single" && previousStep.current !== currentStep) {
      if (active) stepTitleRef.current?.focus();
      previousStep.current = currentStep;
    }
  }, [active, appMode, currentStep]);

  const copy = APP_COPY;
  const error = errorKey ? copy.errors[errorKey] : null;
  const bpmDecision = useMemo(
    () => {
      const decision = getSingleTrackBpmDecision(bpmAnalysis);
      if (manualBpm !== null) {
        decision.detectors.push({
          source: "manual",
          bpm: manualBpm,
          comparisonScore: null,
          recommended: false,
        });
      }
      return decision;
    },
    [bpmAnalysis, manualBpm],
  );
  const selectedDetectorOption = useMemo(
    () =>
      bpmDecision.detectors.find(
        (detector) => detector.source === selectedDetector,
      ) ?? null,
    [bpmDecision.detectors, selectedDetector],
  );
  const baseDetectedBpm = selectedDetectorOption?.bpm ?? null;
  const clickBpm = getClickTempoBpm(baseDetectedBpm, clickRelation);
  const tempoRatio = getTempoRatio(clickBpm, targetBpm);
  const matchedClickBpm = clickBpm
    ? Math.round(clickBpm * tempoRatio * 10) / 10
    : null;
  const clickTempoOptions = useMemo(
    () => getClickTempoOptions(baseDetectedBpm, targetBpm),
    [baseDetectedBpm, targetBpm],
  );
  const canExport = loadedAudio !== null && clickBpm !== null;
  const flowSteps = useMemo(
    () =>
      getFlowSteps({
        hasAudio: loadedAudio !== null && !decoding,
        hasSourceBpm: clickBpm !== null && !decoding,
        playbackMode,
        canExport: canExport && !decoding,
        copy,
      }),
    [canExport, clickBpm, copy, decoding, loadedAudio, playbackMode],
  );
  const isSingleTrackPlaying = playbackMode !== "idle";
  const isActivePlayback =
    appMode === "single"
      ? isSingleTrackPlaying
      : false;
  const isStepUnlocked = useCallback(
    (stepNumber: number) => {
      const step = flowSteps.find((item) => item.number === stepNumber);
      return step ? step.state !== "locked" : false;
    },
    [flowSteps],
  );
  const canGoNext = currentStep < flowSteps.length && isStepUnlocked(currentStep + 1);

  useEffect(() => {
    document.documentElement.lang = "en";
  }, []);

  useEffect(() => {
    saveSingleTrackSessionSettings({
      preferredDetector,
      masterGain,
      clickVolume: metronomeSettings.volume,
      clickStyle: metronomeSettings.clickStyle,
      accentEvery: metronomeSettings.accentEvery,
    });
  }, [
    masterGain,
    metronomeSettings.accentEvery,
    metronomeSettings.clickStyle,
    metronomeSettings.volume,
    preferredDetector,
  ]);

  useEffect(() => {
    setLiveGain(songGainNodeRef.current, masterGain);
  }, [masterGain]);

  useEffect(() => {
    setLiveGain(
      metronomeGainNodeRef.current,
      metronomeSettings.volume * masterGain,
    );
  }, [masterGain, metronomeSettings.volume]);

  const applyAutoBeatSync = useCallback(
    (
      audioBuffer: AudioBuffer,
      nextTempoRatio: number,
      nextClickBpm: number,
      songBpm: number,
    ) => {
      const sync = estimateAutoBeatSync(
        audioBuffer,
        nextTempoRatio,
        nextClickBpm,
        songBpm,
      );

      setAutoOffsetMs(sync?.offsetMs ?? null);
      setMetronomeSettings((settings) => ({
        ...settings,
        targetBpm: nextClickBpm,
        offsetMs: sync?.offsetMs ?? 0,
      }));
    },
    [],
  );

  const getAudioContext = useCallback(async () => {
    if (!audioContextRef.current) {
      const AudioContextClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      audioContextRef.current = new AudioContextClass();
    }

    if (audioContextRef.current.state === "suspended") {
      // Some browsers leave resume() pending; don't let it block decoding.
      // Decoding works on a suspended context, and playback re-resumes anyway.
      await Promise.race([
        audioContextRef.current.resume(),
        new Promise((resolve) => window.setTimeout(resolve, 1500)),
      ]);
    }

    return audioContextRef.current;
  }, []);

  const stopPlayback = useCallback(() => {
    playbackRequestRef.current += 1;
    const playback = playbackRef.current;

    if (playback) {
      playback.sources.forEach((source) => {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // Already stopped.
        }
        disconnectNode(source);
      });
      disconnectNode(playback.songGainNode);
      disconnectNode(playback.metronomeGainNode);
      playbackRef.current = null;
    }

    songGainNodeRef.current = null;
    metronomeGainNodeRef.current = null;
    setPlaybackMode("idle");
  }, []);

  useEffect(() => () => {
    decodeRequestRef.current += 1;
    analysisRequestIdRef.current += 1;
    analysisAbortRef.current?.abort();
    stopPlayback();
    const ctx = audioContextRef.current;
    audioContextRef.current = null;
    if (ctx && ctx.state !== "closed") void ctx.close().catch(() => {});
  }, [stopPlayback]);

  function goToStep(stepNumber: number) {
    if (stepNumber !== currentStep && isStepUnlocked(stepNumber)) {
      stopPlayback();
      if (errorKey === "playbackFailed" || errorKey === "decodeTimeout" || errorKey === "unableDecode" || errorKey === "replacementFailed") {
        setErrorKey(null);
      }
      setCurrentStep(stepNumber);
    }
  }

  const playLayeredBuffers = useCallback(
    (
      audioContext: AudioContext,
      songBuffer: AudioBuffer,
      metronomeBuffer: AudioBuffer,
      mode: PlaybackMode,
      nextSongGain: number,
      nextMetronomeGain: number,
    ) => {
      const songSource = audioContext.createBufferSource();
      const metronomeSource = audioContext.createBufferSource();
      const songGainNode = audioContext.createGain();
      const metronomeGainNode = audioContext.createGain();

      songSource.buffer = songBuffer;
      metronomeSource.buffer = metronomeBuffer;
      songGainNode.gain.value = clampVolume(nextSongGain);
      metronomeGainNode.gain.value = clampVolume(nextMetronomeGain);

      songSource.connect(songGainNode);
      songGainNode.connect(audioContext.destination);
      metronomeSource.connect(metronomeGainNode);
      metronomeGainNode.connect(audioContext.destination);

      const playback: PlaybackHandle = {
        sources: [songSource, metronomeSource],
        songGainNode,
        metronomeGainNode,
      };
      let endedCount = 0;

      const handleEnded = (source: AudioBufferSourceNode) => {
        source.onended = null;
        disconnectNode(source);
        endedCount += 1;

        if (endedCount < playback.sources.length || playbackRef.current !== playback) {
          return;
        }

        disconnectNode(songGainNode);
        disconnectNode(metronomeGainNode);
        playbackRef.current = null;
        songGainNodeRef.current = null;
        metronomeGainNodeRef.current = null;
        setPlaybackMode("idle");
      };

      songSource.onended = () => handleEnded(songSource);
      metronomeSource.onended = () => handleEnded(metronomeSource);

      const startTime = audioContext.currentTime;
      playbackRef.current = playback;
      songGainNodeRef.current = songGainNode;
      metronomeGainNodeRef.current = metronomeGainNode;
      setPlaybackMode(mode);
      songSource.start(startTime);
      metronomeSource.start(startTime);
    },
    [],
  );

  const handleFileSelect = useCallback(
    async (file: File) => {
      const decodeRequest = ++decodeRequestRef.current;
      stopPlayback();
      setErrorKey(null);
      setDecoding(true);
      if (!loadedAudio) setAnalysisStatus("loading");

      let decoded: LoadedAudio;

      try {
        const audioContext = await getAudioContext();
        if (decodeRequest !== decodeRequestRef.current) return;
        decoded = await withTimeout(
          decodeAudioFile(file, audioContext),
          30000,
          DECODE_TIMEOUT_ERROR,
        );
      } catch (decodeError) {
        if (decodeRequest !== decodeRequestRef.current) return;
        setDecoding(false);
        if (loadedAudio) {
          setErrorKey("replacementFailed");
        } else {
          setAnalysisStatus("failed");
          setErrorKey(
            decodeError instanceof Error && decodeError.message === DECODE_TIMEOUT_ERROR
              ? "decodeTimeout" : "unableDecode",
          );
        }
        return;
      }

      if (decodeRequest !== decodeRequestRef.current) return;
      // Commit only a successfully decoded replacement. A rejected file leaves
      // the current song, its analysis, manual edits and export metadata intact.
      const requestId = ++analysisRequestIdRef.current;
      analysisAbortRef.current?.abort();
      const analysisController = new AbortController();
      analysisAbortRef.current = analysisController;
      setDecoding(false);
      setErrorKey(null);
      setManualBpm(null);
      setBpmAnalysis(null);
      setPatternOverride(null);
      setSelectedDetector(null);
      setAutoOffsetMs(null);
      setMetronomeSettings((settings) => ({ ...settings, offsetMs: 0 }));
      setLoadedAudio(decoded);
      setAnalysisStatus("analyzing");
      setCurrentStep(2);
      await new Promise((resolve) => window.requestAnimationFrame(resolve));

      try {
        if (analysisController.signal.aborted) return;
        const analysis = await withTimeout(
          analyzeSingleTrackBpm(decoded.audioBuffer, analysisController.signal),
          ANALYSIS_TIMEOUT_MS,
          ANALYSIS_TIMEOUT_ERROR,
        );

        if (requestId !== analysisRequestIdRef.current) {
          return;
        }

        const decision = getSingleTrackBpmDecision(analysis);
        const recommendation = getRecommendedClickSetup(
          decision.detectors,
          targetBpmRef.current,
        );
        const defaultDetector =
          recommendation?.source ?? decision.recommendedDetector;
        const nextDetector = decision.detectors.some(
          (detector) => detector.source === preferredDetector,
        )
          ? preferredDetector
          : defaultDetector;
        const nextBaseBpm =
          decision.detectors.find(
            (detector) => detector.source === nextDetector,
          )?.bpm ?? null;
        const nextRelation =
          getClickTempoOptions(nextBaseBpm, targetBpmRef.current).find(
            (option) => option.recommended,
          )?.relation ?? "1:1";
        const nextClickBpm = getClickTempoBpm(nextBaseBpm, nextRelation);
        const defaultTempoRatio = getTempoRatio(
          nextClickBpm,
          targetBpmRef.current,
        );
        const defaultMatchedClickBpm = nextClickBpm
          ? Math.round(nextClickBpm * defaultTempoRatio * 10) / 10
          : null;

        setBpmAnalysis(analysis);
        setSelectedDetector(nextDetector);
        setClickRelation(nextRelation);
        setAnalysisStatus(defaultMatchedClickBpm ? "complete" : "failed");

        if (defaultMatchedClickBpm !== null && nextBaseBpm !== null) {
          applyAutoBeatSync(
            decoded.audioBuffer,
            defaultTempoRatio,
            defaultMatchedClickBpm,
            nextBaseBpm,
          );
        }

        if (!defaultMatchedClickBpm) {
          setErrorKey("bpmInconclusive");
        }
      } catch (analysisError) {
        analysisController.abort();

        if (
          requestId !== analysisRequestIdRef.current ||
          (analysisError instanceof DOMException && analysisError.name === "AbortError")
        ) {
          return;
        }

        setBpmAnalysis(null);
        setSelectedDetector(null);
        setClickRelation("1:1");
        setAnalysisStatus("failed");
        setErrorKey("bpmInconclusive");
      } finally {
        if (requestId === analysisRequestIdRef.current) {
          analysisAbortRef.current = null;
        }
      }
    },
    [
      applyAutoBeatSync,
      getAudioContext,
      preferredDetector,
      loadedAudio,
      stopPlayback,
    ],
  );

  const applyClickTempo = useCallback(
    (nextSourceClickBpm: number, songBpm: number, nextTargetBpm = targetBpm) => {
      stopPlayback();

      const nextTempoRatio = getTempoRatio(nextSourceClickBpm, nextTargetBpm);
      const nextClickBpm = Math.round(
        nextSourceClickBpm * nextTempoRatio * 10,
      ) / 10;

      if (loadedAudio) {
        applyAutoBeatSync(
          loadedAudio.audioBuffer,
          nextTempoRatio,
          nextClickBpm,
          songBpm,
        );
        return;
      }

      setMetronomeSettings((settings) => ({
        ...settings,
        targetBpm: nextClickBpm,
        offsetMs: 0,
      }));
    },
    [
      applyAutoBeatSync,
      loadedAudio,
      stopPlayback,
      targetBpm,
    ],
  );

  const handleDetectorChange = useCallback(
    (source: BpmCandidateSource) => {
      const detector = bpmDecision.detectors.find(
        (option) => option.source === source,
      );
      if (!detector) {
        return;
      }

      const recommendation = getRecommendedClickSetup([detector], targetBpm);
      const relation = recommendation?.relation ?? "1:1";
      const nextClickBpm = recommendation?.clickBpm ?? detector.bpm;

      setSelectedDetector(source);
      setPatternOverride(null);
      setClickRelation(relation);
      if (source !== "manual") setPreferredDetector(source);
      applyClickTempo(nextClickBpm, detector.bpm);
    },
    [applyClickTempo, bpmDecision.detectors, targetBpm],
  );

  function handleManualBpm(value: number) {
    if (!Number.isFinite(value) || value < 40 || value > 240) return;
    const options = getClickTempoOptions(value, targetBpm);
    const pattern = options.find((option) => option.relation === patternOverride)
      ?? options.find((option) => option.recommended);
    if (!pattern) return;
    analysisRequestIdRef.current += 1;
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    setAnalysisStatus("complete");
    setErrorKey(null);
    if (pattern.relation !== patternOverride) setPatternOverride(null);
    setManualBpm(value);
    setSelectedDetector("manual");
    setClickRelation(pattern.relation);
    applyClickTempo(pattern.bpm, value);
  }

  const handleClickRelationChange = useCallback(
    (override: ClickTempoRelation | null) => {
      const pattern = clickTempoOptions.find((option) =>
        override === null ? option.recommended : option.relation === override,
      );
      if (!pattern || !baseDetectedBpm) {
        return;
      }

      setPatternOverride(override);
      setClickRelation(pattern.relation);
      applyClickTempo(pattern.bpm, baseDetectedBpm);
    },
    [applyClickTempo, baseDetectedBpm, clickTempoOptions],
  );

  const handleTargetBpmChange = useCallback(
    (value: number) => {
      if (!Number.isFinite(value) || value < 40 || value > 240) return;
      const clamped = Math.round(value * 10) / 10;
      if (clamped === targetBpmRef.current) return;
      targetBpmRef.current = clamped;
      setTargetBpm(clamped);

      const recommendation = getRecommendedClickSetup(
        selectedDetectorOption ? [selectedDetectorOption] : bpmDecision.detectors,
        clamped,
      );
      if (!recommendation) {
        return;
      }

      const pinned = getClickTempoOptions(recommendation.baseBpm, clamped)
        .find((option) => option.relation === patternOverride);
      if (!pinned) setPatternOverride(null);
      setSelectedDetector(recommendation.source);
      setClickRelation(pinned?.relation ?? recommendation.relation);
      applyClickTempo(pinned?.bpm ?? recommendation.clickBpm, recommendation.baseBpm, clamped);
    },
    [applyClickTempo, bpmDecision.detectors, selectedDetectorOption, patternOverride],
  );

  useEffect(() => {
    if (!loadedAudio && targetBpmRef.current !== playerBpm) {
      handleTargetBpmChange(playerBpm);
    }
  }, [loadedAudio, playerBpm, handleTargetBpmChange]);

  const handleMetronomeSettingsChange = useCallback(
    (nextSettings: MetronomeSettings) => {
      setMetronomeSettings(nextSettings);
    },
    [],
  );

  const previewGainRef = useRef({ masterGain, volume: metronomeSettings.volume });
  useEffect(() => {
    previewGainRef.current = { masterGain, volume: metronomeSettings.volume };
  }, [masterGain, metronomeSettings.volume]);

  async function playMixPreview(audition: boolean) {
    if (!loadedAudio) return;
    if (playbackMode === "mix") {
      stopPlayback();
      return;
    }

    const requestId = ++playbackRequestRef.current;
    setPlaybackMode("mix");
    setErrorKey(null);
    try {
      const audioContext = await getAudioContext();
      if (requestId !== playbackRequestRef.current) return;
      if (audioContext.state !== "running") throw new Error("Audio unavailable");

      const song = resampleTempo(
        audioContext,
        loadedAudio.audioBuffer,
        tempoRatio,
        PREVIEW_SECONDS * loadedAudio.sampleRate,
      );
      const click = createMetronomeBuffer(audioContext, song.duration, song.sampleRate, {
        ...metronomeSettings,
        volume: 1,
      });
      const gain = previewGainRef.current;
      playLayeredBuffers(
        audioContext,
        song,
        click,
        "mix",
        audition ? BPM_AUDITION_SONG_GAIN : gain.masterGain,
        audition ? BPM_AUDITION_CLICK_GAIN : gain.volume * gain.masterGain,
      );
    } catch {
      if (requestId !== playbackRequestRef.current) return;
      stopPlayback();
      setErrorKey("playbackFailed");
    }
  }

  const handleExport = useCallback(async (metadata: WavMetadata, signal: AbortSignal) => {
    if (!loadedAudio || signal.aborted) return;
    const audioContext = await getAudioContext();
    if (signal.aborted) return;
    const tempoAdjustedSong = resampleTempo(
      audioContext,
      loadedAudio.audioBuffer,
      tempoRatio,
    );
    const metronome = createMetronomeBuffer(
      audioContext,
      tempoAdjustedSong.duration,
      tempoAdjustedSong.sampleRate,
      { ...metronomeSettings, volume: 1 },
    );
    const mixed = mixAudio(
      audioContext,
      tempoAdjustedSong,
      metronome,
      masterGain,
      metronomeSettings.volume,
    );
    const blob = await encodeWav(mixed, {
      ...metadata,
      runTempo: metronomeSettings.volume > 0 ? {
        version: 1,
        cadenceBpm: metronomeSettings.targetBpm,
        clickEmbedded: true,
        clickStyle: metronomeSettings.clickStyle,
        accentEvery: metronomeSettings.accentEvery,
        clickVolume: metronomeSettings.volume,
        rawEnergyFeatures: extractRawEnergyFeatures(loadedAudio.audioBuffer),
      } : undefined,
    }, signal);
    if (signal.aborted) return;
    downloadBlob(
      blob,
      createWavFileName(
        metadata.title || getBaseFileName(loadedAudio.fileName),
        metronomeSettings.targetBpm,
      ),
    );
  }, [
    getAudioContext,
    loadedAudio,
    metronomeSettings,
    masterGain,
    tempoRatio,
  ]);

  const handleClickVolumeChange = useCallback((volume: number) => {
    setMetronomeSettings((settings) => ({ ...settings, volume }));
  }, []);

  const stepHint =
    copy.stepHints[currentStep as keyof AppCopy["stepHints"]] ?? copy.stepHints[1];

  return (
    <main className="app-shell">
      <SiteHeader
        current="studio"
        onNavigate={(page) => {
          if (page !== "player") return;
          stopPlayback();
          onReturn();
        }}
      >
        {isActivePlayback ? (
          <button
            type="button"
            className="transport-stop"
            onClick={() => {
              stopPlayback();
            }}
          >
            <Square size={11} aria-hidden="true" />
            Stop
          </button>
        ) : null}
      </SiteHeader>

      <section className="product-intro site-width" aria-labelledby="product-title">
        <div>
          <h1 id="product-title" ref={studioTitle} tabIndex={-1}>
            Music studio<span aria-hidden="true">.</span>
          </h1>
          <p className="app-tagline">Match a song to your steps, or turn your library into a full workout mix.</p>
        </div>
        <div className="mode-switcher" role="group" aria-label={copy.modes.ariaLabel}>
          <button
            type="button"
            className={appMode === "single" ? "active" : ""}
            aria-pressed={appMode === "single"}
            onClick={() => {
              setAppMode("single");
            }}
          >
            {copy.modes.single}
          </button>
          <button
            type="button"
            className={appMode === "multi" ? "active" : ""}
            aria-pressed={appMode === "multi"}
            onClick={() => {
              stopPlayback();
              setMultiVisited(true);
              setAppMode("multi");
            }}
          >
            {copy.modes.multi}
          </button>
        </div>
      </section>

      <section className="workspace" aria-label="RunTempo cadence studio">
        <div hidden={appMode !== "single"}>
          <div className="studio-layout">
            <aside className="workflow-sidebar">
              <div className="workflow-heading">
                <span>Workflow</span>
                <strong>{currentStep} of {flowSteps.length}</strong>
              </div>
              <WorkflowGuide
                steps={flowSteps}
                currentStep={currentStep}
                ariaLabel={copy.flow.ariaLabel}
                onSelect={goToStep}
              />
              <div className="workflow-local-processing">
                <span className="workflow-local-processing-icon" aria-hidden="true">
                  <ShieldCheck size={15} strokeWidth={2.1} />
                </span>
                <span>
                  <strong>On-device</strong>
                  <small>Audio processing stays in your browser</small>
                </span>
              </div>
            </aside>

            <div className="stage">
              <div className="stage-intro">
                <span>Step {currentStep}</span>
                <h2 className="stage-title" tabIndex={-1} ref={stepTitleRef}>{stepHint.title}</h2>
                <p className="stage-hint">
                  {typeof stepHint.hint === "function" ? stepHint.hint(targetBpm) : stepHint.hint}
                </p>
                {targetBpm !== playerBpm && loadedAudio && (
                  <button type="button" className="secondary-action" onClick={() => {
                    goToStep(2);
                    handleTargetBpmChange(playerBpm);
                  }}>
                    Use player tempo · {playerBpm} BPM
                  </button>
                )}
              </div>

            <div className="stage-panel">
              {currentStep === 1 ? (
                <UploadPanel
                  loadedAudio={loadedAudio}
                  isLoading={decoding}
                  error={error}
                  copy={copy.upload}
                  locale={copy.locale}
                  onFileSelect={handleFileSelect}
                />
              ) : null}

              <div role="alert">
                {currentStep > 1 && error ? <p className="error-text">{error}</p> : null}
                {currentStep === 4 && masterGain === 0 ? (
                  <p className="error-text">{copy.errors.silentMix}</p>
                ) : null}
              </div>
              {currentStep === 2 ? (
                <BpmPanel
                  status={analysisStatus}
                  detectors={bpmDecision.detectors}
                  selectedDetector={selectedDetector}
                  baseDetectedBpm={baseDetectedBpm}
                  clickOptions={clickTempoOptions}
                  selectedRelation={clickRelation}
                  patternOverride={patternOverride}
                  clickBpm={matchedClickBpm}
                  targetBpm={targetBpm}
                  tempoRatio={tempoRatio}
                  copy={copy.bpm}
                  onDetectorChange={handleDetectorChange}
                  onRelationChange={handleClickRelationChange}
                  onTargetBpmChange={handleTargetBpmChange}
                  isAuditioning={playbackMode === "mix"}
                  onAudition={() => void playMixPreview(true)}
                  onManualBpm={handleManualBpm}
                />
              ) : null}

              {currentStep === 3 ? (
                <PreviewPanel
                  playbackMode={playbackMode}
                  disabled={!loadedAudio}
                  masterGain={masterGain}
                  metronomeVolume={metronomeSettings.volume}
                  copy={copy.preview}
                  metronomeCopy={copy.metronome}
                  autoOffsetMs={autoOffsetMs}
                  metronomeSettings={metronomeSettings}
                  onMasterGainChange={setMasterGain}
                  onClickVolumeChange={handleClickVolumeChange}
                  onMetronomeSettingsChange={handleMetronomeSettingsChange}
                  onPlayMixPreview={() => void playMixPreview(false)}
                  onStop={stopPlayback}
                />
              ) : null}

              {canExport ? (
                <ExportPanel
                  active={active && appMode === "single" && currentStep === 4}
                  disabled={masterGain === 0}
                  defaultTitle={getBaseFileName(loadedAudio?.fileName ?? "")}
                  targetBpm={metronomeSettings.targetBpm}
                  copy={copy.exportPanel}
                  onExport={handleExport}
                />
              ) : null}
            </div>

            <nav className="stage-nav" aria-label={copy.nav.ariaLabel}>
              {currentStep > 1 ? (
                <button
                  type="button"
                  className="secondary-action"
                  onClick={() => goToStep(currentStep - 1)}
                >
                  <ChevronLeft size={18} aria-hidden="true" />
                  {copy.nav.back}
                </button>
              ) : null}
              <span className="stage-progress">
                {currentStep} / {flowSteps.length}
              </span>
              {currentStep < flowSteps.length ? (
                <button
                  type="button"
                  className="primary-action"
                  disabled={!canGoNext}
                  onClick={() => goToStep(currentStep + 1)}
                >
                  {copy.nav.next}
                  <ChevronRight size={18} aria-hidden="true" />
                </button>
              ) : null}
            </nav>
            </div>
          </div>
        </div>
        {multiVisited && (
          <div hidden={appMode !== "multi"}>
            <MultiTrackPlanner
              active={active && appMode === "multi"}
              playerPlan={playerPlan}
              copy={copy.multiTrack}
              navCopy={copy.nav}
              statusCopy={copy.flow.statuses}
            />
          </div>
        )}
      </section>
    </main>
  );
}

function getFlowSteps({
  hasAudio,
  hasSourceBpm,
  playbackMode,
  canExport,
  copy,
}: {
  hasAudio: boolean;
  hasSourceBpm: boolean;
  playbackMode: PlaybackMode;
  canExport: boolean;
  copy: AppCopy;
}): FlowStep[] {
  const cadenceReady = hasAudio && hasSourceBpm;
  const isPreviewing = playbackMode === "mix";

  return [
    {
      number: 1,
      label: copy.flow.labels.loadSong,
      status: hasAudio ? copy.flow.statuses.done : copy.flow.statuses.current,
      state: hasAudio ? "complete" : "current",
    },
    {
      number: 2,
      label: copy.flow.labels.setCadence,
      status: hasSourceBpm
        ? copy.flow.statuses.done
        : hasAudio
          ? copy.flow.statuses.current
          : copy.flow.statuses.locked,
      state: hasSourceBpm ? "complete" : hasAudio ? "current" : "locked",
    },
    {
      number: 3,
      label: copy.flow.labels.previewMix,
      status: isPreviewing
        ? copy.flow.statuses.playing
        : cadenceReady
          ? copy.flow.statuses.ready
          : copy.flow.statuses.locked,
      state: isPreviewing ? "current" : cadenceReady ? "ready" : "locked",
    },
    {
      number: 4,
      label: copy.flow.labels.export,
      status: canExport ? copy.flow.statuses.ready : copy.flow.statuses.locked,
      state: canExport ? "ready" : "locked",
    },
  ];
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.min(4, value));
}

function setLiveGain(gainNode: GainNode | null, value: number): void {
  if (!gainNode) {
    return;
  }

  const now = gainNode.context.currentTime;
  gainNode.gain.cancelScheduledValues(now);
  gainNode.gain.setTargetAtTime(clampVolume(value), now, 0.015);
}

function disconnectNode(node: AudioNode | null | undefined): void {
  if (!node) {
    return;
  }

  try {
    node.disconnect();
  } catch {
    // Already disconnected.
  }
}

export default App;

function getBaseFileName(fileName: string): string {
  return fileName.replace(/\.[^/.]+$/, "");
}
