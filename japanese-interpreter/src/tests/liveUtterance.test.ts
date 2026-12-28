import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UtteranceAssembler,
  appendFragment,
  compactJa,
  isFillerOnly,
  sessionTranscript,
  type AssembledLine,
} from "../services/live/utterance";
import { LIVE_SYSTEM_PROMPT } from "../api/claude";
import workerSource from "../../worker/worker.js?raw";

const result = (transcript: string, isFinal: boolean, confidence?: number) => ({
  isFinal,
  0: { transcript, confidence },
});

describe("compactJa / appendFragment", () => {
  it("일본어 조각 사이 공백은 없애고 라틴 문자 사이 공백은 남긴다", () => {
    expect(compactJa(" 今日は  天気が いい ")).toBe("今日は天気がいい");
    expect(compactJa("New York に行く")).toBe("New Yorkに行く");
  });

  it("조각을 순서대로 잇는다", () => {
    expect(appendFragment("今日は", "寒いです")).toBe("今日は寒いです");
    expect(appendFragment("", "こんにちは")).toBe("こんにちは");
  });

  it("누적형으로 다시 온 조각이나 같은 조각의 반복은 이어 붙이지 않는다", () => {
    expect(appendFragment("今日は", "今日は寒いです")).toBe("今日は寒いです");
    expect(appendFragment("今日は寒いです", "寒いです")).toBe("今日は寒いです");
  });
});

describe("isFillerOnly", () => {
  it.each(["えーと", "えっと、", "あのー", "えーとあの…", "うーん", "まあ", "えーっとね"])(
    "%s → 간투사",
    (t) => expect(isFillerOnly(t)).toBe(true),
  );
  it.each(["あの人", "えーと今日は", "そのかばん", "はい", "まあまあです"])(
    "%s → 내용 있음",
    (t) => expect(isFillerOnly(t)).toBe(false),
  );
});

describe("sessionTranscript", () => {
  it("확정과 임시 결과를 나눠 잇는다", () => {
    const t = sessionTranscript([
      result("今日は", true, 0.9),
      result("天気が", true, 0.8),
      result("いい", false),
    ]);
    expect(t).toEqual({ final: "今日は天気が", interim: "いい", confidence: 0.8 });
  });

  it("결과가 누적형으로 오는 기기에서도 중복되지 않는다", () => {
    const t = sessionTranscript([
      result("今日は", true),
      result("今日は天気が", true),
      result("今日は天気がいいです", true),
    ]);
    expect(t.final).toBe("今日は天気がいいです");
  });

  it("확신도 0은 '알 수 없음'으로 본다 (일부 휴대폰은 항상 0을 준다)", () => {
    expect(sessionTranscript([result("はい", true, 0)]).confidence).toBeNull();
  });
});

describe("UtteranceAssembler — 더듬는 발화 묶기", () => {
  let lines: AssembledLine[];
  let asm: UtteranceAssembler;
  const last = () => lines[lines.length - 1];

  beforeEach(() => {
    vi.useFakeTimers();
    lines = [];
    asm = new UtteranceAssembler({ pauseMs: () => 2500, onLine: (l) => lines.push(l) });
  });
  afterEach(() => {
    asm.dispose();
    vi.useRealTimers();
  });

  it("조각이 오면 기다리지 않고 바로 알린다", () => {
    asm.finalFragment("昨日は");
    expect(lines).toEqual([{ id: "u1", ja: "昨日は", committed: false, uncertain: false }]);
  });

  it("허용 시간 안에 이어 말하면 같은 줄로 묶는다", () => {
    asm.finalFragment("昨日は");
    vi.advanceTimersByTime(2000);
    asm.finalFragment("友達と");
    vi.advanceTimersByTime(2000);
    asm.finalFragment("映画を見ました");
    expect(last()).toMatchObject({ id: "u1", ja: "昨日は友達と映画を見ました", committed: false });
    vi.advanceTimersByTime(2500);
    expect(last()).toMatchObject({ id: "u1", committed: true });
  });

  it("허용 시간이 지나면 문장을 끝내고 다음 말은 새 줄이 된다", () => {
    asm.finalFragment("こんにちは");
    vi.advanceTimersByTime(2500);
    asm.finalFragment("元気ですか");
    expect(lines.map((l) => [l.id, l.ja, l.committed])).toEqual([
      ["u1", "こんにちは", false],
      ["u1", "こんにちは", true],
      ["u2", "元気ですか", false],
    ]);
  });

  it("말하는 중(임시 결과)에는 시간이 지나도 문장을 끝내지 않는다", () => {
    asm.finalFragment("昨日は");
    asm.interim("とも");
    vi.advanceTimersByTime(10_000);
    expect(last()?.committed).toBe(false);
    asm.interim("");
    vi.advanceTimersByTime(2500);
    expect(last()?.committed).toBe(true);
  });

  it("간투사만 들리면 번역하지 않되, 말을 잇는 중으로 보고 더 기다린다", () => {
    asm.finalFragment("えーと");
    expect(lines).toEqual([]);
    asm.finalFragment("昨日は");
    vi.advanceTimersByTime(2000);
    asm.finalFragment("えーと");
    vi.advanceTimersByTime(2000);
    expect(last()).toMatchObject({ ja: "昨日は", committed: false });
    asm.finalFragment("寝ました");
    expect(last()).toMatchObject({ id: "u1", ja: "昨日は寝ました" });
  });

  it("'문장 끝'을 누르면 기다리지 않고 끝낸다", () => {
    asm.finalFragment("すみません");
    asm.commit();
    expect(last()).toMatchObject({ ja: "すみません", committed: true });
    vi.advanceTimersByTime(5000);
    expect(lines).toHaveLength(2);
  });

  it("확신도가 낮은 조각이 섞이면 줄 전체를 불확실로 표시한다", () => {
    asm.finalFragment("昨日は", 0.9);
    asm.finalFragment("ねました", 0.3);
    expect(last()?.uncertain).toBe(true);
  });
});

describe("Worker와 프롬프트 접두 일치", () => {
  it("Worker의 LIVE_PROMPT_PREFIX가 실시간 번역 프롬프트의 첫 줄이다", () => {
    const m = /const LIVE_PROMPT_PREFIX = "([^"]+)";/.exec(workerSource);
    expect(m).not.toBeNull();
    expect(LIVE_SYSTEM_PROMPT.startsWith(m![1])).toBe(true);
  });
});
