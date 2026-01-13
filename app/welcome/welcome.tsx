import React, { useEffect, useMemo, useRef, useState } from "react";

/**
 * ✅ 단일 TSX 파일 테스트용
 * - 입장 시 마이크 권한 요청
 * - 시작 버튼 누르면 "타임스탬프(60초)" 시작
 * - 내 차례 2번 (총 4명 대화 스크립트)
 * - 내 차례 전: "다음은 당신 차례입니다" 표시
 * - 내 차례 시작/종료에 맞춰 자동 녹음
 * - 녹음 종료 시 WAV로 변환 -> NodeWS로 전송
 *
 * ⚙️ 사용:
 * - WS_URL을 본인 서버 주소로 변경 (예: ws://localhost:8080)
 * - React 앱에서 이 컴포넌트를 렌더
 */

const WS_URL = "ws://localhost:8080/ws"; // ✅ 여기를 NodeWS 주소로 바꾸세요
const UPLOAD_URL = "http://localhost:8080/api/upload-wav";
const SESSION_ID = "test-session-001";
const MY_USER_ID = "me";

// 60초짜리 데모 타임라인(4인 대화 + 내 차례 2번)
// - notice(내 차례 전 알림) -> turn(내 차례 녹음 구간)
type TimelineItem =
  | { kind: "line"; atMs: number; speaker: string; text: string }
  | { kind: "notice"; atMs: number; text: string }
  | { kind: "turn"; atMs: number; endMs: number; userId: string; label: string };

export function Welcome() {
  const timeline: TimelineItem[] = useMemo(
    () => [
      // ✅ 시작 전에 "당신이 첫 차례입니다!"를 보여주고 싶다면 turn atMs=0으로 두면 됨
      // 여기서는 첫 차례가 내가 아니라고 가정 (원하면 아래 turn을 0으로 바꾸세요)
      { kind: "line", atMs: 0, speaker: "A", text: "안녕하세요. 오늘 대화 연습을 시작할게요." },
      { kind: "line", atMs: 4000, speaker: "B", text: "좋아요. 각자 한 문장씩 말해봅시다." },

      { kind: "notice", atMs: 7000, text: "다음은 당신 차례입니다." },
      { kind: "turn", atMs: 10000, endMs: 17000, userId: MY_USER_ID, label: "내 차례 #1" },

      { kind: "line", atMs: 19000, speaker: "C", text: "좋습니다. 저는 여행을 좋아해요." },
      { kind: "line", atMs: 26000, speaker: "D", text: "저는 음악을 들으면서 걷는 걸 좋아해요." },

      { kind: "notice", atMs: 33000, text: "다음은 당신 차례입니다." },
      { kind: "turn", atMs: 36000, endMs: 45000, userId: MY_USER_ID, label: "내 차례 #2" },

      { kind: "line", atMs: 48000, speaker: "A", text: "좋아요. 오늘 연습은 여기까지!" },
      { kind: "line", atMs: 56000, speaker: "B", text: "수고하셨습니다." },
    ],
    []
  );

  // UI 상태
  const [micReady, setMicReady] = useState(false);
  const [wsReady, setWsReady] = useState(false);
  const [running, setRunning] = useState(false);
  const [banner, setBanner] = useState<string>("");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [log, setLog] = useState<string[]>([]);
  const [recording, setRecording] = useState(false);

  // refs
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const wsRef = useRef<WebSocket | null>(null);

  const baseStartEpochRef = useRef<number | null>(null);
  const firedRef = useRef<Set<string>>(new Set()); // 이벤트 중복 실행 방지
  const activeTurnRef = useRef<{ label: string; atMs: number; endMs: number } | null>(null);

  // ✅ 시작 전, "당신이 첫 차례입니다!" 안내(내 차례가 0ms일 때)
  const firstTurnIsMine = useMemo(() => {
    const t = timeline.find((x) => x.kind === "turn") as Extract<TimelineItem, { kind: "turn" }> | undefined;
    return !!t && t.userId === MY_USER_ID && t.atMs === 0;
  }, [timeline]);

  // 1) 마이크 권한: 페이지 접속 시 1회 요청
  useEffect(() => {
    let cancelled = false;

    const prepareMic = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) return;

        streamRef.current = stream;

        // MediaRecorder 준비 (webm/opus 권장)
        const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : MediaRecorder.isTypeSupported("audio/webm")
            ? "audio/webm"
            : "";

        const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
        recorderRef.current = recorder;

        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
        };

        recorder.onstart = () => setRecording(true);

        recorder.onstop = async () => {
          setRecording(false);

          const rawBlob = new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" });
          chunksRef.current = [];

          const turn = activeTurnRef.current;
          activeTurnRef.current = null;

          if (!turn) return;

          pushLog(`녹음 종료: ${turn.label} (원본: ${Math.round(rawBlob.size / 1024)}KB, ${rawBlob.type})`);
          setBanner("녹음 종료! WAV 변환 중…");

          try {
            // ✅ webm -> decode -> wav encode
            const wavBlob = await convertToWav(rawBlob);
            pushLog(`WAV 변환 완료: ${turn.label} (${Math.round(wavBlob.size / 1024)}KB)`);

            setBanner("서버로 업로드 중…");
            await sendWavToServer({
              ws: wsRef.current,
              sessionId: SESSION_ID,
              userId: MY_USER_ID,
              label: turn.label,
              startMs: turn.atMs,
              endMs: turn.endMs,
              wavBlob,
            });

            setBanner("업로드 완료!");
            pushLog(`업로드 완료: ${turn.label}`);
          } catch (err: any) {
            console.error(err);
            setBanner("에러: 변환/업로드 실패");
            pushLog(`에러: ${turn.label} - ${String(err?.message || err)}`);
          }
        };

        setMicReady(true);
        pushLog("마이크 준비 완료");
      } catch (e: any) {
        console.error(e);
        setMicReady(false);
        pushLog(`마이크 권한 실패: ${String(e?.message || e)}`);
      }
    };

    prepareMic();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 2) NodeWS 연결
  useEffect(() => {
    const ws = new WebSocket(WS_URL);
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      setWsReady(true);
      pushLog("WS 연결됨");
      // 세션 조인(선택)
      ws.send(JSON.stringify({ type: "join", sessionId: SESSION_ID, userId: MY_USER_ID }));
    };

    ws.onclose = () => {
      setWsReady(false);
      pushLog("WS 연결 종료");
    };

    ws.onerror = () => {
      setWsReady(false);
      pushLog("WS 에러");
    };

    ws.onmessage = (ev) => {
      // 서버가 메시지 주면 로그로만
      if (typeof ev.data === "string") {
        pushLog(`WS 수신: ${ev.data}`);
      } else {
        pushLog(`WS 수신(바이너리): ${ev.data?.byteLength ?? "?"} bytes`);
      }
    };

    wsRef.current = ws;

    return () => {
      ws.close();
      wsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 3) 타임라인 러너
  useEffect(() => {
    if (!running) return;

    const tick = () => {
      const base = baseStartEpochRef.current;
      if (!base) return;

      const now = Date.now();
      const e = now - base;
      setElapsedMs(e);

      // 60초 넘어가면 자동 종료
      if (e >= 60000) {
        setBanner("세션 종료");
        setRunning(false);
        return;
      }

      // 타임라인 이벤트 처리
      for (const item of timeline) {
        const key =
          item.kind === "turn"
            ? `turn:${item.atMs}-${item.endMs}-${item.userId}`
            : `${item.kind}:${item.atMs}`;

        if (firedRef.current.has(key)) continue;

        // line/notice는 "atMs 도달" 시 1회 실행
        if ((item.kind === "line" || item.kind === "notice") && e >= item.atMs) {
          firedRef.current.add(key);
          if (item.kind === "line") {
            pushLog(`[${msToClock(item.atMs)}] ${item.speaker}: ${item.text}`);
          } else {
            setBanner(item.text);
            pushLog(`[${msToClock(item.atMs)}] NOTICE: ${item.text}`);
          }
          continue;
        }

        // turn: 시작/종료 각각 처리
        if (item.kind === "turn" && item.userId === MY_USER_ID) {
          const startKey = `turnStart:${item.atMs}-${item.endMs}`;
          const endKey = `turnEnd:${item.atMs}-${item.endMs}`;

          if (!firedRef.current.has(startKey) && e >= item.atMs) {
            firedRef.current.add(startKey);
            setBanner(`지금 당신 차례입니다! (${item.label}) 녹음 시작`);
            pushLog(`[${msToClock(item.atMs)}] TURN START: ${item.label}`);
            startRecorder(item);
          }

          if (!firedRef.current.has(endKey) && e >= item.endMs) {
            firedRef.current.add(endKey);
            setBanner(`차례 종료! (${item.label}) 녹음 종료`);
            pushLog(`[${msToClock(item.endMs)}] TURN END: ${item.label}`);
            stopRecorder();
          }
        }
      }
    };

    const id = window.setInterval(tick, 100);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, timeline]);

  // helpers
  const pushLog = (s: string) => {
    setLog((prev) => [s, ...prev].slice(0, 60));
  };

  const startSession = () => {
    if (!micReady) {
      setBanner("마이크 권한이 필요합니다.");
      return;
    }
    if (!wsReady) {
      setBanner("WS 연결이 필요합니다.");
      return;
    }
    if (running) return;

    // 시작 전 안내
    if (firstTurnIsMine) {
      setBanner("당신이 첫 차례입니다! 시작을 누르면 바로 녹음됩니다.");
    } else {
      setBanner("세션 시작!");
    }

    firedRef.current.clear();
    baseStartEpochRef.current = Date.now();
    setElapsedMs(0);
    setRunning(true);
    pushLog("세션 시작 버튼 클릭");
  };

  const resetSession = () => {
    setRunning(false);
    setElapsedMs(0);
    setBanner("");
    firedRef.current.clear();
    baseStartEpochRef.current = null;

    if (recording) stopRecorder();
    pushLog("세션 리셋");
  };

  const startRecorder = (turn: Extract<TimelineItem, { kind: "turn" }>) => {
    const recorder = recorderRef.current;
    if (!recorder) {
      pushLog("레코더 없음");
      return;
    }
    if (recorder.state === "recording") return;

    activeTurnRef.current = { label: turn.label, atMs: turn.atMs, endMs: turn.endMs };
    chunksRef.current = [];
    try {
      recorder.start(); // 한 구간 녹음
    } catch (e: any) {
      pushLog(`녹음 시작 실패: ${String(e?.message || e)}`);
    }
  };

  const stopRecorder = () => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    if (recorder.state !== "recording") return;

    try {
      recorder.stop();
    } catch (e: any) {
      pushLog(`녹음 종료 실패: ${String(e?.message || e)}`);
    }
  };

  // 언마운트 정리
  useEffect(() => {
    return () => {
      try {
        if (recorderRef.current?.state === "recording") recorderRef.current.stop();
      } catch {}
      recorderRef.current = null;

      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, []);

  // 화면
  const nextTurnHint = useMemo(() => {
    // "내 차례 이전 notice"를 계산해 안내도 가능
    // 여기서는 현재 elapsed 기준으로 다음 notice를 하나 찾아서 보여줌
    const e = elapsedMs;
    const notices = timeline.filter((x): x is Extract<TimelineItem, { kind: "notice" }> => x.kind === "notice");
    const next = notices.find((n) => n.atMs > e);
    return next ? `[다음 안내 예정] ${msToClock(next.atMs)} - ${next.text}` : "";
  }, [elapsedMs, timeline]);

  return (
    <div style={{ padding: 20, fontFamily: "ui-sans-serif, system-ui" }}>
      <div style={{ display: "flex", gap: 20, alignItems: "flex-start" }}>
        {/* 왼쪽 메인 콘텐츠 */}
        <div style={{ flex: 1, maxWidth: 900 }}>
          <h1 style={{ margin: 0 }}>Shadowing Turn Recorder (Client Test)</h1>
          <div style={{ opacity: 0.8, marginTop: 6 }}>
            60초 타임라인 / 내 차례 2번 자동 녹음 / 종료 후 WAV 변환 후 WS 전송
          </div>

          <div style={{ display: "flex", gap: 12, marginTop: 16, flexWrap: "wrap" }}>
            <StatusChip label="Mic" ok={micReady} />
            <StatusChip label="WS" ok={wsReady} />
            <StatusChip label="Running" ok={running} />
            <StatusChip label="Recording" ok={recording} />
          </div>

          <div style={{ marginTop: 12, padding: 12, borderRadius: 10, background: "#111", color: "#fff" }}>
            <div style={{ fontSize: 14, opacity: 0.8 }}>Banner</div>
            <div style={{ fontSize: 18, marginTop: 6 }}>{banner || "대기 중…"}</div>
            <div style={{ marginTop: 10, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <div>
                <strong>Elapsed:</strong> {msToClock(elapsedMs)}
              </div>
              <div style={{ opacity: 0.8 }}>{nextTurnHint}</div>
            </div>
          </div>

          {firstTurnIsMine && !running && (
            <div style={{ marginTop: 10, padding: 10, borderRadius: 10, background: "#fff6d6" }}>
              ⚠️ 당신이 첫 차례입니다! 시작 버튼을 누르자마자 녹음이 시작되게 하려면 turn 시작을 0ms로 두면 됩니다.
            </div>
          )}

          <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
            <button
              onClick={startSession}
              disabled={!micReady || !wsReady || running}
              style={{ padding: "10px 14px", borderRadius: 10, cursor: "pointer" }}
            >
              시작
            </button>
            <button
              onClick={resetSession}
              style={{ padding: "10px 14px", borderRadius: 10, cursor: "pointer" }}
            >
              리셋
            </button>
          </div>

          <h2 style={{ marginTop: 18 }}>Timeline</h2>
          <div style={{ display: "grid", gap: 8 }}>
            {timeline.map((item, idx) => (
              <div key={idx} style={{ padding: 10, border: "1px solid #ddd", borderRadius: 10 }}>
                <div style={{ fontWeight: 700 }}>{msToClock(item.atMs)} — {item.kind}</div>
                {item.kind === "line" && (
                  <div>
                    <span style={{ fontWeight: 700 }}>{item.speaker}:</span> {item.text}
                  </div>
                )}
                {item.kind === "notice" && <div>{item.text}</div>}
                {item.kind === "turn" && (
                  <div>
                    <div>userId: {item.userId}</div>
                    <div>label: {item.label}</div>
                    <div>end: {msToClock(item.endMs)}</div>
                  </div>
                )}
              </div>
            ))}
          </div>

          <div style={{ marginTop: 18, opacity: 0.8, fontSize: 13 }}>
            ✅ 서버는 WS로 먼저 JSON 메타(type=upload_meta) 받고 다음 메시지로 WAV 바이너리(ArrayBuffer)를 받는다고 가정합니다.
          </div>
        </div>

        {/* 오른쪽 로그 */}
        <div style={{ width: 400, position: "sticky", top: 20 }}>
          <h2 style={{ marginTop: 0 }}>Log</h2>
          <div style={{ maxHeight: "calc(100vh - 100px)", overflow: "auto", border: "1px solid #ddd", borderRadius: 10, padding: 10 }}>
            {log.length === 0 ? (
              <div style={{ opacity: 0.7 }}>아직 로그 없음</div>
            ) : (
              log.map((s, i) => (
                <div key={i} style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}>
                  {s}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 작은 상태 표시 */
function StatusChip({ label, ok }: { label: string; ok: boolean }) {
  return (
    <div
      style={{
        padding: "6px 10px",
        borderRadius: 999,
        background: ok ? "#e8fff0" : "#ffecec",
        border: `1px solid ${ok ? "#5bd28c" : "#ff7a7a"}`,
        fontWeight: 700,
        fontSize: 13,
      }}
    >
      {label}: {ok ? "OK" : "NO"}
    </div>
  );
}

/** ms -> mm:ss.mmm */
function msToClock(ms: number) {
  const mm = Math.floor(ms / 60000);
  const ss = Math.floor((ms % 60000) / 1000);
  const mmm = ms % 1000;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(mmm).padStart(3, "0")}`;
}

/**
 * ✅ webm/opus(or webm) Blob -> WAV Blob 변환
 * - decodeAudioData로 PCM(AudioBuffer) 얻고
 * - WAV 포맷으로 직접 인코딩
 *
 * 주의:
 * - decodeAudioData가 입력 포맷을 지원해야 함(Chrome은 webm/opus 보통 OK)
 */
async function convertToWav(inputBlob: Blob): Promise<Blob> {
  const arrayBuf = await inputBlob.arrayBuffer();

  const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
  const audioBuffer = await audioCtx.decodeAudioData(arrayBuf.slice(0));

  // WAV 인코딩(PCM 16-bit)
  const wavArrayBuffer = encodeWavFromAudioBuffer(audioBuffer);
  await audioCtx.close();

  return new Blob([wavArrayBuffer], { type: "audio/wav" });
}

function encodeWavFromAudioBuffer(buffer: AudioBuffer): ArrayBuffer {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const numFrames = buffer.length;

  // interleave
  const interleaved = interleaveChannels(buffer, numChannels);

  // 16-bit PCM
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = interleaved.length * bytesPerSample;

  const headerSize = 44;
  const wavSize = headerSize + dataSize;
  const out = new ArrayBuffer(wavSize);
  const view = new DataView(out);

  let offset = 0;

  // RIFF
  writeString(view, offset, "RIFF"); offset += 4;
  view.setUint32(offset, 36 + dataSize, true); offset += 4;
  writeString(view, offset, "WAVE"); offset += 4;

  // fmt
  writeString(view, offset, "fmt "); offset += 4;
  view.setUint32(offset, 16, true); offset += 4;           // PCM chunk size
  view.setUint16(offset, 1, true); offset += 2;            // audio format = PCM(1)
  view.setUint16(offset, numChannels, true); offset += 2;
  view.setUint32(offset, sampleRate, true); offset += 4;
  view.setUint32(offset, byteRate, true); offset += 4;
  view.setUint16(offset, blockAlign, true); offset += 2;
  view.setUint16(offset, 16, true); offset += 2;           // bits per sample

  // data
  writeString(view, offset, "data"); offset += 4;
  view.setUint32(offset, dataSize, true); offset += 4;

  // PCM samples
  floatTo16BitPCM(view, offset, interleaved);

  return out;
}

function interleaveChannels(buffer: AudioBuffer, numChannels: number) {
  const length = buffer.length;
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) channels.push(buffer.getChannelData(ch));

  const out = new Float32Array(length * numChannels);
  let idx = 0;
  for (let i = 0; i < length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      out[idx++] = channels[ch][i];
    }
  }
  return out;
}

function floatTo16BitPCM(view: DataView, offset: number, input: Float32Array) {
  for (let i = 0; i < input.length; i++, offset += 2) {
    let s = Math.max(-1, Math.min(1, input[i]));
    // scale to int16
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
}

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}

/**
 * ✅ WAV를 NodeWS로 전송
 * 전송 규약(간단):
 * 1) JSON 메타 1번
 * 2) WAV 바이너리(ArrayBuffer) 1번
 */
async function sendWavToServer(args: {
  ws: WebSocket | null; // ✅ 선택: 업로드 후 ws로 ack 보내고 싶으면 사용
  sessionId: string;
  userId: string;
  label: string;
  startMs: number;
  endMs: number;
  wavBlob: Blob;
}) {
  const { ws, sessionId, userId, label, startMs, endMs, wavBlob } = args;

  const form = new FormData();
  const filename = `${sessionId}_${userId}_${label.replace(/\s+/g, "_")}_${startMs}-${endMs}.wav`;

  // ✅ 서버 컨트롤러: @RequestPart("audio") 이므로 key는 "audio" 여야 함
  form.append("audio", wavBlob, filename);

  // ✅ 서버 컨트롤러: @RequestParam 들
  form.append("sessionId", sessionId);
  form.append("userId", userId);
  form.append("label", label);
  form.append("startMs", String(startMs));
  form.append("endMs", String(endMs));

  const res = await fetch("http://localhost:8080/api/upload-wav", {
    method: "POST",
    body: form,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP upload failed: ${res.status} ${text}`);
  }

  const result = await res.json().catch(() => ({}));

  // ✅ 업로드 성공 알림을 WS로 보내고 싶으면 (선택)
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        type: "upload_done",
        sessionId,
        userId,
        label,
        startMs,
        endMs,
        serverResult: result,
      })
    );
  }

  return result;
}

