import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../repository";
import { getBrowserCredentials, resolveTranscribeModel } from "../services/aiClient";

/**
 * 语音转写 Hook —— 录音 + 云端 API 方案。
 *
 * 引擎：getUserMedia 采音 → MediaRecorder 录制 → 停止后整段上传到
 * 用户配置的 AI 服务（OpenAI 兼容 /audio/transcriptions，whisper 类模型）：
 * - 桌面版：密钥不出进程，经 ai_transcribe 代理命令转写；
 * - 浏览器预览：直接用浏览器端配置凭据请求。
 * 交互保留实施文档的面板规范：录音状态、时长、音量动效、可编辑草稿、
 * 插入确认；不自动发送、不触碰 Agent 流程。
 */

export type VoiceTranscriptionStatus =
  | "idle"
  | "recording"
  | "transcribing"
  | "error";

export interface UseVoiceTranscriptionResult {
  /** 当前环境是否支持麦克风录音 */
  isSupported: boolean;
  status: VoiceTranscriptionStatus;
  /** 转写完成的文本（进入草稿编辑） */
  transcript: string;
  error: string | null;
  /** 录音时长（毫秒） */
  elapsedMs: number;
  /** 实时音量 0..1（驱动音量动效条） */
  volume: number;
  start: () => void;
  stop: () => void;
  cancel: () => void;
  reset: () => void;
}

const POLL_INTERVAL_MS = 200;

/** getUserMedia 各错误码 → 用户能看懂的提示 */
function describeMediaError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return isTauriRuntime()
      ? "麦克风权限被拒绝：请到 Windows 设置 → 隐私和安全性 → 麦克风，允许桌面应用访问后重试"
      : "麦克风权限被拒绝：请点击浏览器地址栏的麦克风图标，允许本站点访问麦克风后重试";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "未检测到麦克风设备：请确认已连接麦克风后重试";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "麦克风被其他应用占用：请关闭占用麦克风的程序（如会议软件）后重试";
  }
  if (error instanceof Error && error.message) return error.message;
  return "无法访问麦克风：请检查设备连接与系统隐私设置后重试";
}

/** blob → base64（FileReader dataURL 中转，避免手拼编码） */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("录音数据读取失败"));
    reader.onload = () => {
      const dataUrl = String(reader.result ?? "");
      resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
    };
    reader.readAsDataURL(blob);
  });
}

export function useVoiceTranscription(): UseVoiceTranscriptionResult {
  const [status, setStatus] = useState<VoiceTranscriptionStatus>("idle");
  const [transcript, setTranscript] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [volume, setVolume] = useState(0);

  const statusRef = useRef<VoiceTranscriptionStatus>("idle");
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  const isSupported = useMemo(
    () =>
      typeof navigator.mediaDevices?.getUserMedia === "function" &&
      typeof window.MediaRecorder === "function",
    [],
  );

  const patchStatus = useCallback((next: VoiceTranscriptionStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  function stopAudioMeter(): void {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
  }

  function stopTimer(): void {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }

  function releaseStream(): void {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }

  function teardownCapture(): void {
    stopAudioMeter();
    stopTimer();
    releaseStream();
    chunksRef.current = [];
  }

  // 组件卸载：释放麦克风与全部采集资源
  useEffect(() => {
    return () => {
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // 已停止时忽略
        }
      }
      teardownCapture();
    };
  }, []);

  const reset = useCallback((): void => {
    setTranscript("");
    setError(null);
  }, []);

  const cancel = useCallback((): void => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // 已停止时忽略
      }
    }
    teardownCapture();
    setTranscript("");
    setError(null);
    setElapsedMs(0);
    setVolume(0);
    patchStatus("idle");
  }, [patchStatus]);

  const start = useCallback((): void => {
    if (statusRef.current !== "idle") return;
    if (!isSupported) {
      setError("当前环境不支持麦克风录音。");
      patchStatus("error");
      return;
    }

    // 先同步进入 recording：权限弹窗/设备初始化期间 UI 立即有反馈
    patchStatus("recording");
    setTranscript("");
    setError(null);
    setElapsedMs(0);
    setVolume(0);

    void (async () => {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (mediaError) {
        if (statusRef.current !== "recording") return;
        setError(describeMediaError(mediaError));
        patchStatus("error");
        return;
      }
      if (statusRef.current !== "recording") {
        // 等待权限期间用户已取消
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      chunksRef.current = [];

      // 音量动效：AnalyserNode RMS → 0..1
      try {
        const AudioCtx =
          window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          audioCtxRef.current = ctx;
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;
          source.connect(analyser);
          const buffer = new Float32Array(analyser.fftSize);
          const tick = (): void => {
            if (!audioCtxRef.current) return;
            analyser.getFloatTimeDomainData(buffer);
            let sum = 0;
            for (const sample of buffer) sum += sample * sample;
            const rms = Math.sqrt(sum / buffer.length);
            setVolume(Math.min(1, rms * 6));
            rafRef.current = requestAnimationFrame(tick);
          };
          rafRef.current = requestAnimationFrame(tick);
        }
      } catch {
        // 音量动效失败不影响录音主流程
      }

      const startedAt = Date.now();
      timerRef.current = window.setInterval(() => {
        setElapsedMs(Date.now() - startedAt);
      }, POLL_INTERVAL_MS);

      try {
        const recorder = new MediaRecorder(stream);
        recorderRef.current = recorder;
        recorder.ondataavailable = (dataEvent) => {
          if (dataEvent.data.size > 0) chunksRef.current.push(dataEvent.data);
        };
        recorder.start(1000);
      } catch {
        recorderRef.current = null;
        stopTimer();
        stopAudioMeter();
        releaseStream();
        setError("当前环境不支持录音编码，请更换浏览器或升级系统后重试");
        patchStatus("error");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patchStatus, isSupported]);

  const stop = useCallback((): void => {
    if (statusRef.current !== "recording") return;
    const recorder = recorderRef.current;
    recorderRef.current = null;
    stopTimer();
    stopAudioMeter();
    setVolume(0);
    patchStatus("transcribing");

    const finalize = async (blob: Blob): Promise<void> => {
      releaseStream();
      chunksRef.current = [];
      const mime =
        blob.type && blob.type.length > 0 ? blob.type : "audio/webm";
      try {
        const audioBase64 = await blobToBase64(blob);
        let text: string;
        if (isTauriRuntime()) {
          // 桌面版：密钥不出进程，走 Rust 代理命令
          const result = await invoke<{ text: string }>("ai_transcribe", {
            audioBase64,
            mime,
          });
          text = result.text;
        } else {
          const credentials = getBrowserCredentials();
          if (!credentials) {
            throw new Error(
              "语音转写需要 AI 配置：请先在设置 → AI 助手中配置支持语音识别的服务",
            );
          }
          const form = new FormData();
          form.append(
            "file",
            new Blob([blob], { type: mime }),
            `audio.${mime.includes("mp4") ? "m4a" : "webm"}`,
          );
          form.append("model", resolveTranscribeModel(credentials.baseUrl));
          const response = await fetch(
            `${credentials.baseUrl}/audio/transcriptions`,
            {
              method: "POST",
              headers: { Authorization: `Bearer ${credentials.apiKey}` },
              body: form,
            },
          );
          if (!response.ok) {
            const detail = (await response.text()).slice(0, 200);
            throw new Error(
              `语音转写失败（HTTP ${response.status}）：${detail}`,
            );
          }
          const data = (await response.json()) as { text?: string };
          text = (data.text ?? "").trim();
        }
        if (statusRef.current !== "transcribing") return; // 期间已取消
        if (!text) {
          throw new Error("未识别到语音内容，请离麦克风近一点后重试");
        }
        setTranscript(text);
        setElapsedMs(0);
        patchStatus("idle");
      } catch (transcribeError) {
        if (statusRef.current !== "transcribing") return; // 期间已取消
        const message =
          typeof transcribeError === "string"
            ? transcribeError
            : transcribeError instanceof Error
              ? transcribeError.message
              : "语音转写失败，请重试";
        setError(message);
        setElapsedMs(0);
        patchStatus("error");
      }
    };

    const blobPromise = new Promise<Blob>((resolve) => {
      if (!recorder || recorder.state === "inactive") {
        resolve(new Blob(chunksRef.current));
        return;
      }
      recorder.onstop = () => resolve(new Blob(chunksRef.current));
      try {
        recorder.stop();
      } catch {
        resolve(new Blob(chunksRef.current));
      }
    });
    void blobPromise.then(finalize);
  }, [patchStatus]);

  return useMemo(
    () => ({
      isSupported,
      status,
      transcript,
      error,
      elapsedMs,
      volume,
      start,
      stop,
      cancel,
      reset,
    }),
    [isSupported, status, transcript, error, elapsedMs, volume, start, stop, cancel, reset],
  );
}
