import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../repository";
import { getBrowserCredentials, resolveTranscribeModel } from "../services/aiClient";

/**
 * 语音转写 Hook —— 录音 + 云端 API 方案。
 *
 * 采音：getUserMedia → AudioContext（指定 16kHz 采样）→ ScriptProcessorNode
 * 直采 PCM（Int16），停止后编码为 WAV 整段上传：
 * - 桌面版：经 ai_transcribe 代理命令，按设置路由——火山引擎豆包语音识别 2.0
 *   （WebSocket 二进制协议）或当前 AI 配置的 OpenAI 兼容 /audio/transcriptions；
 * - 浏览器预览：直连浏览器端配置的 OpenAI 兼容转写端点。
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

const TARGET_SAMPLE_RATE = 16000;
/** 录音上限：约 10 分钟（超出提示缩短时长） */
const MAX_SAMPLE_COUNT = TARGET_SAMPLE_RATE * 600;

/** Float32 [-1,1] → Int16 */
function floatToInt16(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, input[i]));
    output[i] = Math.round(clamped * 0x7fff);
  }
  return output;
}

/** 线性插值降采样到 16kHz（浏览器不支持指定采样率时兜底） */
function resampleTo16k(samples: Int16Array, fromRate: number): Int16Array {
  if (fromRate === TARGET_SAMPLE_RATE || samples.length === 0) return samples;
  const ratio = fromRate / TARGET_SAMPLE_RATE;
  const outputLength = Math.floor(samples.length / ratio);
  const output = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, samples.length - 1);
    const fraction = position - left;
    output[i] = Math.round(samples[left] * (1 - fraction) + samples[right] * fraction);
  }
  return output;
}

/** PCM Int16 → 完整 WAV 文件（44 字节头 + 数据） */
function encodeWav(samples: Int16Array, sampleRate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeString(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) view.setInt16(44 + i * 2, samples[i], true);
  return buffer;
}

/** ArrayBuffer → base64 */
function bufferToBase64(buffer: ArrayBuffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("录音数据读取失败"));
    reader.onload = () => {
      const dataUrl = String(reader.result ?? "");
      resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
    };
    reader.readAsDataURL(new Blob([buffer], { type: "audio/wav" }));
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
  const audioCtxRef = useRef<AudioContext | null>(null);
  const nodeRef = useRef<ScriptProcessorNode | null>(null);
  const chunksRef = useRef<Int16Array[]>([]);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  const isSupported = useMemo(
    () =>
      typeof navigator.mediaDevices?.getUserMedia === "function" &&
      typeof (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext) ===
        "function",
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
    nodeRef.current = null;
    chunksRef.current = [];
  }

  // 组件卸载：释放麦克风与全部采集资源
  useEffect(() => {
    return () => {
      teardownCapture();
    };
  }, []);

  const reset = useCallback((): void => {
    setTranscript("");
    setError(null);
  }, []);

  const cancel = useCallback((): void => {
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
        const name = mediaError instanceof DOMException ? mediaError.name : "";
        if (name === "NotAllowedError" || name === "SecurityError") {
          setError(
            isTauriRuntime()
              ? "麦克风权限被拒绝：请到 Windows 设置 → 隐私和安全性 → 麦克风，允许桌面应用访问后重试"
              : "麦克风权限被拒绝：请点击浏览器地址栏的麦克风图标，允许本站点访问麦克风后重试",
          );
        } else if (name === "NotFoundError" || name === "OverconstrainedError") {
          setError("未检测到麦克风设备：请确认已连接麦克风后重试");
        } else if (name === "NotReadableError" || name === "TrackStartError") {
          setError("麦克风被其他应用占用：请关闭占用麦克风的程序（如会议软件）后重试");
        } else {
          setError("无法访问麦克风：请检查设备连接与系统隐私设置后重试");
        }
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

      try {
        // 指定 16kHz 采样：浏览器会自动重采样麦克风流（不支持时用兜底重采样）
        const ctx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
        audioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const node = ctx.createScriptProcessor(4096, 1, 1);
        nodeRef.current = node;
        const zeroGain = ctx.createGain();
        zeroGain.gain.value = 0;
        source.connect(node);
        node.connect(zeroGain);
        zeroGain.connect(ctx.destination);

        node.onaudioprocess = (event) => {
          if (statusRef.current !== "recording") return;
          const input = event.inputBuffer.getChannelData(0);
          // 音量动效：RMS → 0..1
          let sum = 0;
          for (const sample of input) sum += sample * sample;
          setVolume(Math.min(1, Math.sqrt(sum / input.length) * 6));
          const pcm = floatToInt16(input);
          chunksRef.current.push(pcm);
          const total = chunksRef.current.reduce((acc, chunk) => acc + chunk.length, 0);
          if (total > MAX_SAMPLE_COUNT) {
            // 超长录音：自动按当前数据转写，避免无限增长
            window.setTimeout(() => {
              if (statusRef.current === "recording") stopRef.current?.();
            }, 0);
          }
        };
      } catch {
        stopTimer();
        stopAudioMeter();
        releaseStream();
        setError("当前环境不支持音频采集，请更换浏览器或升级系统后重试");
        patchStatus("error");
        return;
      }

      const startedAt = Date.now();
      timerRef.current = window.setInterval(() => {
        setElapsedMs(Date.now() - startedAt);
      }, 200);
    })();
  }, [patchStatus, isSupported]);

  // stop 供 audioprocess 超长兜底调用，用 ref 打破循环依赖
  const stopRef = useRef<(() => void) | null>(null);

  const stop = useCallback((): void => {
    if (statusRef.current !== "recording") return;
    patchStatus("transcribing");
    stopTimer();
    stopAudioMeter();
    releaseStream();
    nodeRef.current = null;
    setVolume(0);

    const finalize = async (): Promise<void> => {
      const chunks = chunksRef.current;
      chunksRef.current = [];
      const raw = (() => {
        const total = chunks.reduce((acc, chunk) => acc + chunk.length, 0);
        const merged = new Int16Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.length;
        }
        return merged;
      })();
      const samples = resampleTo16k(raw, TARGET_SAMPLE_RATE);
      try {
        if (samples.length < TARGET_SAMPLE_RATE / 5) {
          throw new Error("录音太短，未检测到有效语音");
        }
        const wav = encodeWav(samples, TARGET_SAMPLE_RATE);
        const audioBase64 = await bufferToBase64(wav);
        let text: string;
        if (isTauriRuntime()) {
          // 桌面版：密钥不出进程，走 Rust 代理命令（内部按设置路由火山引擎/OpenAI 兼容）
          const result = await invoke<{ text: string }>("ai_transcribe", {
            audioBase64,
            mime: "audio/wav",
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
          form.append("file", new Blob([wav], { type: "audio/wav" }), "audio.wav");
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

    void finalize();
  }, [patchStatus]);

  stopRef.current = stop;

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
