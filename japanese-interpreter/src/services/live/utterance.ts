/**
 * 실시간 번역용 발화 조립 — 학습자의 더듬는 말(중간 멈춤·간투사·끊긴 조각)을
 * 한 문장 단위로 묶는 순수 로직. 브라우저 API에 의존하지 않는다.
 */

/** 일본어 조각 사이에 음성 인식이 끼워 넣는 공백을 없앤다 (라틴 문자끼리의 공백은 유지) */
export function compactJa(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .replace(/ ?([^\x00-\x7F]) ?/g, "$1")
    .trim();
}

/**
 * 앞 조각 뒤에 새 조각을 잇는다. 기기에 따라 음성 인식이 "지금까지 전체"를 다시
 * 보내거나(누적형) 같은 조각을 두 번 보내므로, 그런 경우는 이어 붙이지 않는다.
 */
export function appendFragment(base: string, next: string): string {
  const a = compactJa(base);
  const b = compactJa(next);
  if (!b) return a;
  if (!a) return b;
  if (b.startsWith(a)) return b;
  if (a.endsWith(b)) return a;
  return a + b;
}

const FILLER_RE =
  /^(?:え+ー*っ?と+ー*ね?|あ+の+ー*う?ね?|そ+の+ー*|う+ー*ん+と?|ん+ー+|え+ー+|あ+ー+|う+ー+|ま+ー*あ+|なんか|なんだっけ|[、。,.!?！？…・ー\s])+$/;

/** 「えーと」「あのー」처럼 뜻 없이 말을 고르는 소리만 있는 조각인지 */
export function isFillerOnly(text: string): boolean {
  const t = compactJa(text);
  return t.length > 0 && FILLER_RE.test(t);
}

/** Web Speech 결과 한 건의 최소 형태 */
export interface RecognitionResultLike {
  isFinal: boolean;
  0: { transcript: string; confidence?: number };
}

/**
 * 한 인식 세션의 결과 목록 전체에서 확정 텍스트와 임시 텍스트를 계산한다.
 * confidence는 마지막 확정 결과의 확신도 (제공하지 않거나 0이면 null = 알 수 없음).
 */
export function sessionTranscript(results: ArrayLike<RecognitionResultLike>): {
  final: string;
  interim: string;
  confidence: number | null;
} {
  let final = "";
  let interim = "";
  let confidence: number | null = null;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.isFinal) {
      final = appendFragment(final, r[0].transcript);
      const c = r[0].confidence;
      confidence = typeof c === "number" && c > 0 ? c : null;
    } else {
      interim = appendFragment(interim, r[0].transcript);
    }
  }
  return { final, interim, confidence };
}

export interface AssembledLine {
  id: string;
  ja: string;
  /** true면 문장이 끝난 것으로 확정 — 이후 조각은 새 줄이 된다 */
  committed: boolean;
  /** 인식 확신도가 낮은 조각이 섞였는지 */
  uncertain: boolean;
}

export interface AssemblerOptions {
  /** 말이 멈춘 뒤 이 시간(ms) 동안 더 말하지 않으면 문장을 끝낸다 */
  pauseMs: () => number;
  onLine: (line: AssembledLine) => void;
  newId?: () => string;
}

/**
 * 음성 인식 조각을 문장으로 묶는다.
 * - 확정 조각이 오면 현재 줄에 이어 붙이고 바로 알린다 (번역은 기다리지 않고 시작).
 * - 멈춤 허용 시간 안에 다시 말하면 같은 줄에 계속 이어진다.
 * - 임시 결과나 간투사가 들리는 동안은 "아직 말하는 중"으로 보고 문장을 끝내지 않는다.
 */
export class UtteranceAssembler {
  private current: AssembledLine | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;

  constructor(private readonly opts: AssemblerOptions) {}

  /** 확정된 인식 조각 */
  finalFragment(text: string, confidence: number | null = null): void {
    const t = compactJa(text);
    if (!t) return;
    if (isFillerOnly(t)) {
      // 간투사만 들렸다: 번역할 내용은 아니지만, 말을 잇는 중이라는 신호다
      if (this.current) this.armTimer();
      return;
    }
    const uncertain = confidence !== null && confidence < 0.5;
    if (!this.current) {
      this.current = { id: this.nextId(), ja: t, committed: false, uncertain };
    } else {
      const ja = appendFragment(this.current.ja, t);
      if (ja === this.current.ja) {
        this.armTimer();
        return;
      }
      this.current = { ...this.current, ja, uncertain: this.current.uncertain || uncertain };
    }
    this.opts.onLine(this.current);
    this.armTimer();
  }

  /** 임시(말하는 중) 인식 결과. 빈 문자열이면 말이 멈춘 것 */
  interim(text: string): void {
    if (!this.current) return;
    if (compactJa(text)) this.clearTimer();
    else if (!this.timer) this.armTimer();
  }

  /** 지금 문장을 끝낸다 (멈춤 시간 경과 또는 사용자가 직접) */
  commit(): void {
    this.clearTimer();
    if (!this.current) return;
    const line = { ...this.current, committed: true };
    this.current = null;
    this.opts.onLine(line);
  }

  /** 진행 중인 줄이 있는지 */
  get pending(): boolean {
    return this.current !== null;
  }

  dispose(): void {
    this.clearTimer();
    this.current = null;
  }

  private nextId(): string {
    return this.opts.newId ? this.opts.newId() : `u${++this.seq}`;
  }

  private armTimer(): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.commit();
    }, this.opts.pauseMs());
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
