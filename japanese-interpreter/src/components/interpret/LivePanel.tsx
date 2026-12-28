import { PAUSE_OPTIONS, useLiveTranslation, type LiveLine } from "../../hooks/useLiveTranslation";
import type { AppSettings } from "../../services/storage/settings";
import { MicIcon, StopIcon } from "../common/Icons";
import { useEffect } from "react";

interface Props {
  settings: AppSettings;
  /** 이 화면이 보이는 중인지 — 가려지면 마이크를 끈다 */
  active: boolean;
  /** 한 줄을 기존 문장 분석 카드로 보낸다 */
  onAnalyze: (ja: string) => void;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}초`;
}

function LineRow({
  line,
  onAnalyze,
  onRetry,
}: {
  line: LiveLine;
  onAnalyze: (ja: string) => void;
  onRetry: (id: string) => void;
}) {
  const waiting = line.status === "translating" && !line.ko;
  return (
    <div className={`live-line${line.committed ? "" : " open"}`}>
      <div className="live-line-body">
        {line.status === "error" ? (
          <p className="live-ko live-error">{line.errorMessage}</p>
        ) : (
          <p className={`live-ko${line.status === "translating" ? " pending" : ""}`}>
            {waiting ? "번역 중…" : line.ko}
          </p>
        )}
        <p className="live-ja">
          {line.ja}
          {line.uncertain && (
            <span className="live-flag" title="음성 인식이 불확실했어요">
              {" "}
              · 인식 불확실
            </span>
          )}
        </p>
        <p className="live-meta">
          {!line.committed && "말을 이으면 이 줄에 붙어요"}
          {line.committed && line.status === "done" && line.firstMs !== undefined && line.totalMs !== undefined
            ? `첫 글자 ${seconds(line.firstMs)} · 완료 ${seconds(line.totalMs)}`
            : ""}
        </p>
      </div>
      <div className="live-line-actions">
        {line.status === "error" ? (
          <button className="btn btn-sm" onClick={() => onRetry(line.id)}>
            다시
          </button>
        ) : (
          <button
            className="btn btn-sm"
            disabled={!line.committed}
            onClick={() => onAnalyze(line.ja)}
            title="이 문장을 발음·문법까지 자세히 분석"
          >
            분석
          </button>
        )}
      </div>
    </div>
  );
}

/** 실시간 번역 패널: 일본어로 말하는 대로 한국어 번역이 줄 단위로 쌓인다 */
export default function LivePanel({ settings, active, onAnalyze }: Props) {
  const live = useLiveTranslation(settings);

  const { stop, listening } = live;
  useEffect(() => {
    if (!active && listening) stop();
  }, [active, listening, stop]);

  if (!live.supported) {
    return (
      <div className="notice">
        이 브라우저는 음성 인식을 지원하지 않아 실시간 번역을 쓸 수 없습니다 (Chrome 권장).
      </div>
    );
  }

  return (
    <div>
      <button
        className={`mic-button${live.listening ? " listening" : ""}`}
        onClick={live.toggle}
        aria-label={live.listening ? "실시간 번역 종료" : "실시간 번역 시작"}
      >
        {live.listening ? <StopIcon size={28} /> : <MicIcon size={30} />}
      </button>
      <p className="interim-text" style={{ textAlign: "center" }}>
        {live.listening
          ? live.interim || "일본어로 말해 주세요 — 천천히, 멈췄다 이어 말해도 돼요"
          : "버튼을 누르고 일본어로 말하면 한국어로 바로 옮겨요"}
      </p>
      {live.error && (
        <div className="error-box" style={{ marginBottom: 12 }}>
          {live.error}
        </div>
      )}

      <div className="live-controls">
        <span className="muted">말 멈춤 허용</span>
        <div className="segmented" role="group" aria-label="말 멈춤 허용 시간">
          {PAUSE_OPTIONS.map((o) => (
            <button
              key={o.ms}
              className={live.pauseMs === o.ms ? "active" : ""}
              aria-pressed={live.pauseMs === o.ms}
              onClick={() => live.setPauseMs(o.ms)}
            >
              {o.label} {o.ms / 1000}초
            </button>
          ))}
        </div>
        <button className="btn btn-sm" disabled={!live.hasOpenLine} onClick={live.endSentence}>
          문장 끝
        </button>
        {live.lines.length > 0 && (
          <button className="btn btn-sm" onClick={live.clear}>
            지우기
          </button>
        )}
      </div>

      {live.lines.length === 0 ? (
        <div className="empty-state" style={{ padding: "32px 20px" }}>
          <p>말이 멈춰도 허용 시간 안에 이어 말하면 한 문장으로 묶어 번역해요.</p>
          <p>「えーと」 같은 말 고르는 소리는 번역에서 빠집니다.</p>
        </div>
      ) : (
        <div className="card live-list" aria-live="polite">
          {live.lines.map((line) => (
            <LineRow key={line.id} line={line} onAnalyze={onAnalyze} onRetry={live.retry} />
          ))}
        </div>
      )}
    </div>
  );
}
