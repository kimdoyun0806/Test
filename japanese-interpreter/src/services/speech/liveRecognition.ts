/**
 * 실시간 번역용 연속 음성 인식 (ja-JP).
 * 휴대폰 브라우저는 말이 잠깐 멈추면 인식 세션을 스스로 끝내므로, 사용자가 끌 때까지
 * 세션을 자동으로 다시 시작하고, 세션마다 새로 확정된 부분만 조각으로 전달한다.
 */
import { getRecognitionCtor, type MinimalSpeechRecognition } from "./recognition";
import { sessionTranscript } from "../live/utterance";

export interface LiveRecognizerCallbacks {
  /** 새로 확정된 조각. confidence는 0~1, 알 수 없으면 null */
  onFragment: (text: string, confidence: number | null) => void;
  /** 말하는 중인 임시 결과 (빈 문자열 = 멈춤) */
  onInterim: (text: string) => void;
  /** 듣는 중 여부가 바뀜 (자동 재시작 사이의 짧은 공백은 알리지 않는다) */
  onListening: (listening: boolean) => void;
  /** fatal이면 인식을 멈춘 상태 */
  onError: (message: string, fatal: boolean) => void;
}

const FATAL_ERRORS: Record<string, string> = {
  "not-allowed": "마이크 권한이 거부되었습니다. 브라우저 설정에서 허용해 주세요.",
  "service-not-allowed": "이 브라우저에서는 음성 인식을 쓸 수 없습니다.",
  "audio-capture": "마이크를 찾을 수 없습니다.",
  "language-not-supported": "이 기기는 일본어 음성 인식을 지원하지 않습니다.",
};

/** 결과 없이 곧바로 끝난 세션이 이만큼 이어지면 포기한다 (무한 재시작 방지) */
const MAX_EMPTY_RESTARTS = 6;
const RESTART_DELAY_MS = 250;

export function createLiveRecognizer(callbacks: LiveRecognizerCallbacks): {
  start: () => void;
  stop: () => void;
} | null {
  const Ctor = getRecognitionCtor();
  if (!Ctor) return null;

  let wanted = false;
  let rec: MinimalSpeechRecognition | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let emptyRestarts = 0;

  const fail = (message: string) => {
    wanted = false;
    callbacks.onError(message, true);
    callbacks.onInterim("");
    callbacks.onListening(false);
  };

  const startSession = () => {
    if (!wanted) return;
    const session = new Ctor();
    session.lang = "ja-JP";
    session.interimResults = true;
    session.continuous = true;

    /** 이 세션에서 이미 조각으로 내보낸 확정 텍스트 */
    let emitted = "";
    let gotResult = false;
    let fatal: string | null = null;

    session.onresult = (event) => {
      gotResult = true;
      const { final, interim, confidence } = sessionTranscript(event.results);
      if (final && final !== emitted) {
        // 보통은 뒤에 덧붙은 부분만 새 조각. 앞부분이 고쳐졌으면 전체를 넘긴다
        // (조립 쪽의 appendFragment가 누적·중복을 걸러 낸다).
        const delta = final.startsWith(emitted) ? final.slice(emitted.length) : final;
        emitted = final;
        callbacks.onFragment(delta, confidence);
      }
      callbacks.onInterim(interim);
    };
    session.onerror = (event) => {
      // no-speech(침묵)·aborted는 실시간 모드에서 정상 — 조용히 다시 시작한다
      if (event.error === "no-speech" || event.error === "aborted") return;
      if (FATAL_ERRORS[event.error]) fatal = FATAL_ERRORS[event.error];
      else if (event.error === "network")
        callbacks.onError("음성 인식 서버 연결이 불안정합니다. 다시 연결하는 중…", false);
      else callbacks.onError(`음성 인식 오류: ${event.error}`, false);
    };
    session.onend = () => {
      if (rec === session) rec = null;
      callbacks.onInterim("");
      if (fatal) return fail(fatal);
      if (!wanted) return callbacks.onListening(false);
      emptyRestarts = gotResult ? 0 : emptyRestarts + 1;
      if (emptyRestarts >= MAX_EMPTY_RESTARTS) {
        return fail("음성 인식이 계속 끊깁니다. 마이크 버튼을 다시 눌러 주세요.");
      }
      restartTimer = setTimeout(startSession, RESTART_DELAY_MS);
    };

    rec = session;
    try {
      session.start();
    } catch {
      fail("음성 인식을 시작하지 못했습니다. 다시 시도해 주세요.");
    }
  };

  return {
    start: () => {
      if (wanted) return;
      wanted = true;
      emptyRestarts = 0;
      callbacks.onListening(true);
      startSession();
    },
    stop: () => {
      wanted = false;
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = null;
      if (rec) rec.stop();
      else callbacks.onListening(false);
    },
  };
}
