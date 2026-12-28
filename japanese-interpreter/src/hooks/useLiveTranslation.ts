import { useCallback, useEffect, useRef, useState } from "react";
import Anthropic from "@anthropic-ai/sdk";
import {
  apiOptsFrom,
  describeApiError,
  streamLiveTranslation,
  type LiveContextLine,
} from "../api/claude";
import { createLiveRecognizer } from "../services/speech/liveRecognition";
import { isRecognitionSupported } from "../services/speech/recognition";
import { UtteranceAssembler, type AssembledLine } from "../services/live/utterance";
import { hasCredentials, type AppSettings } from "../services/storage/settings";

export interface LiveLine {
  id: string;
  ja: string;
  ko: string;
  status: "translating" | "done" | "error";
  /** 문장이 끝난 것으로 확정됐는지 (false면 아직 말이 이어질 수 있다) */
  committed: boolean;
  /** 음성 인식 확신도가 낮았는지 */
  uncertain: boolean;
  errorMessage?: string;
  /** 인식 확정 → 번역 첫 글자까지 (ms) */
  firstMs?: number;
  /** 인식 확정 → 번역 완료까지 (ms) */
  totalMs?: number;
}

/** 말이 멈춘 뒤 문장을 끝내기까지 기다리는 시간 선택지 */
export const PAUSE_OPTIONS = [
  { ms: 1500, label: "짧게" },
  { ms: 2500, label: "보통" },
  { ms: 4000, label: "길게" },
] as const;

const PAUSE_KEY = "zenji-live-pause-ms";
const DEFAULT_PAUSE_MS = 2500;
/** 문맥으로 함께 보내는 직전 발화 수 */
const CONTEXT_LINES = 3;

function loadPauseMs(): number {
  try {
    const n = Number(localStorage.getItem(PAUSE_KEY));
    return PAUSE_OPTIONS.some((o) => o.ms === n) ? n : DEFAULT_PAUSE_MS;
  } catch {
    return DEFAULT_PAUSE_MS;
  }
}

/**
 * 실시간 번역: 일본어로 말하는 대로 한국어 번역 줄이 쌓인다.
 * 말이 멈춰도 허용 시간 안에 이어 말하면 같은 줄로 묶어 다시 번역한다.
 */
export function useLiveTranslation(settings: AppSettings) {
  const [lines, setLines] = useState<LiveLine[]>([]);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pauseMs, setPauseMsState] = useState(loadPauseMs);

  const pauseRef = useRef(pauseMs);
  pauseRef.current = pauseMs;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const linesRef = useRef<LiveLine[]>([]);
  linesRef.current = lines;
  const aborters = useRef(new Map<string, AbortController>());
  const recognizerRef = useRef<ReturnType<typeof createLiveRecognizer>>(null);
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);

  const patchLine = useCallback((id: string, patch: Partial<LiveLine>) => {
    setLines((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  }, []);

  const translate = useCallback(
    async (id: string, ja: string) => {
      aborters.current.get(id)?.abort();
      const controller = new AbortController();
      aborters.current.set(id, controller);

      const s = settingsRef.current;
      if (s.mockMode) {
        patchLine(id, { ko: `(체험 모드) ${ja}`, status: "done" });
        return;
      }
      if (!hasCredentials(s)) {
        patchLine(id, {
          status: "error",
          errorMessage: "사이트에 API 프록시가 아직 연결되지 않았습니다.",
        });
        return;
      }

      // 문맥: 이 줄보다 먼저 끝난 최근 발화 (lines는 최신이 앞)
      const context: LiveContextLine[] = linesRef.current
        .filter((l) => l.id !== id && l.committed && l.status === "done" && l.ko)
        .slice(0, CONTEXT_LINES)
        .reverse()
        .map((l) => ({ ja: l.ja, ko: l.ko }));

      const startedAt = performance.now();
      let first: number | undefined;
      try {
        const ko = await streamLiveTranslation(
          ja,
          context,
          apiOptsFrom(s),
          (soFar) => {
            if (controller.signal.aborted || !soFar) return;
            first ??= Math.round(performance.now() - startedAt);
            patchLine(id, { ko: soFar, firstMs: first });
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        patchLine(id, {
          ko,
          status: "done",
          firstMs: first,
          totalMs: Math.round(performance.now() - startedAt),
        });
      } catch (e) {
        // 같은 줄을 다시 번역하려고 직접 취소한 요청은 오류가 아니다
        if (controller.signal.aborted || e instanceof Anthropic.APIUserAbortError) return;
        patchLine(id, { status: "error", errorMessage: describeApiError(e) });
      } finally {
        if (aborters.current.get(id) === controller) aborters.current.delete(id);
      }
    },
    [patchLine],
  );

  const handleLine = useCallback(
    (line: AssembledLine) => {
      const existing = linesRef.current.find((l) => l.id === line.id);
      const jaChanged = !existing || existing.ja !== line.ja;
      setLines((prev) => {
        if (!prev.some((l) => l.id === line.id)) {
          return [{ ...line, ko: "", status: "translating" }, ...prev];
        }
        return prev.map((l) =>
          l.id === line.id
            ? {
                ...l,
                ja: line.ja,
                committed: line.committed,
                uncertain: line.uncertain,
                ...(jaChanged ? { status: "translating" as const, errorMessage: undefined } : {}),
              }
            : l,
        );
      });
      // 말이 이어져 원문이 바뀐 경우에만 다시 번역한다 (문장 확정만으로는 호출하지 않음)
      if (jaChanged) void translate(line.id, line.ja);
    },
    [translate],
  );
  const handleLineRef = useRef(handleLine);
  handleLineRef.current = handleLine;

  const assemblerRef = useRef<UtteranceAssembler | null>(null);
  if (!assemblerRef.current) {
    assemblerRef.current = new UtteranceAssembler({
      pauseMs: () => pauseRef.current,
      onLine: (line) => handleLineRef.current(line),
      newId: () => crypto.randomUUID(),
    });
  }

  const releaseWakeLock = useCallback(() => {
    void wakeLockRef.current?.release().catch(() => undefined);
    wakeLockRef.current = null;
  }, []);

  const stop = useCallback(() => {
    recognizerRef.current?.stop();
    recognizerRef.current = null;
    // 끄는 순간까지 말한 내용은 문장으로 확정한다
    assemblerRef.current?.commit();
    setListening(false);
    setInterim("");
    releaseWakeLock();
  }, [releaseWakeLock]);

  const start = useCallback(() => {
    if (recognizerRef.current) return;
    setError(null);
    // 껐다가 바로 다시 켜면 앞선 인식기의 종료 알림이 늦게 온다 — 지금 인식기 것만 반영한다
    const isCurrent = () => recognizerRef.current === recognizer;
    const recognizer = createLiveRecognizer({
      onFragment: (text, confidence) => {
        setError(null);
        assemblerRef.current?.finalFragment(text, confidence);
      },
      onInterim: (text) => {
        if (!isCurrent()) return;
        setInterim(text);
        assemblerRef.current?.interim(text);
      },
      onListening: (on) => {
        if (!isCurrent()) return;
        setListening(on);
        if (!on) {
          recognizerRef.current = null;
          assemblerRef.current?.commit();
          releaseWakeLock();
        }
      },
      onError: (message) => {
        if (isCurrent()) setError(message);
      },
    });
    if (!recognizer) return;
    recognizerRef.current = recognizer;
    recognizer.start();
    // 말하는 동안 화면이 꺼지면 인식이 끊기므로 화면을 켜 둔다 (지원 브라우저만)
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
    };
    void nav.wakeLock
      ?.request("screen")
      .then((lock) => {
        if (isCurrent()) wakeLockRef.current = lock;
        else void lock.release().catch(() => undefined);
      })
      .catch(() => undefined);
  }, [releaseWakeLock]);

  const toggle = useCallback(() => {
    if (recognizerRef.current) stop();
    else start();
  }, [start, stop]);

  /** 멈춤을 기다리지 않고 지금 문장을 끝낸다 */
  const endSentence = useCallback(() => assemblerRef.current?.commit(), []);

  const setPauseMs = useCallback((ms: number) => {
    setPauseMsState(ms);
    try {
      localStorage.setItem(PAUSE_KEY, String(ms));
    } catch {
      // 저장 불가 환경 — 이번 세션에만 적용
    }
  }, []);

  const clear = useCallback(() => {
    for (const c of aborters.current.values()) c.abort();
    aborters.current.clear();
    assemblerRef.current?.dispose();
    setLines([]);
  }, []);

  const retry = useCallback(
    (id: string) => {
      const line = linesRef.current.find((l) => l.id === id);
      if (!line) return;
      patchLine(id, { status: "translating", errorMessage: undefined });
      void translate(id, line.ja);
    },
    [patchLine, translate],
  );

  // 화면이 가려지면(다른 앱·잠금) 마이크를 끈다 — 휴대폰은 어차피 인식이 끊긴다
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden && recognizerRef.current) stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [stop]);

  useEffect(
    () => () => {
      recognizerRef.current?.stop();
      assemblerRef.current?.dispose();
      for (const c of aborters.current.values()) c.abort();
    },
    [],
  );

  return {
    supported: isRecognitionSupported(),
    lines,
    listening,
    interim,
    error,
    pauseMs,
    /** 아직 끝나지 않은(말이 이어질 수 있는) 줄이 있는지 */
    hasOpenLine: lines.some((l) => !l.committed),
    start,
    stop,
    toggle,
    endSentence,
    setPauseMs,
    clear,
    retry,
  };
}
