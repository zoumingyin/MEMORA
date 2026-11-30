import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * 语音识别 Hook —— 按《MEMORA 前端语音转文字实施文档》实现。
 *
 * 技术路线：Web Speech API（SpeechRecognition），lang=zh-CN，
 * continuous=true、interimResults=true、maxAlternatives=1。
 * 第一版不做自动重启循环；识别意外结束时回到可重新点击的状态。
 *
 * 状态机（文档 5.1）：
 *   idle → starting → listening → stopping → idle
 *                └────────────────→ error（保留错误提示，直到用户关闭或重新开始）
 *
 * 生命周期与竞态（文档 4.4）：
 *   - 同一时刻只存在一个活动识别实例，连续点击不会重复创建；
 *   - start() 仅由用户点击等明确交互触发；
 *   - stop() 后允许接收识别服务返回的最终结果，再由 end 事件收尾；
 *   - cancel() 先解绑回调再 abort()，避免取消后迟到的事件更新 UI；
 *   - onerror 与 onend 可能先后触发，end 不会把 error 状态覆盖回空闲；
 *   - 组件卸载时解绑回调并 abort()，释放识别资源。
 */

export type SpeechRecognitionStatus =
  | "idle"
  | "starting"
  | "listening"
  | "stopping"
  | "error";

export interface UseSpeechRecognitionResult {
  isSupported: boolean;
  status: SpeechRecognitionStatus;
  /** 当前完整预览：最终文本 + 临时文本 */
  transcript: string;
  /** 本会话已确认的最终文字 */
  finalTranscript: string;
  /** 尚未最终确认的临时文字 */
  interimTranscript: string;
  error: string | null;
  start: () => void;
  stop: () => void;
  cancel: () => void;
  reset: () => void;
}

/** 文档 5.4：API 错误码 → 面向用户的中文提示 */
const ERROR_MESSAGES: Record<string, string> = {
  "not-allowed": "麦克风权限被拒绝，请在 Windows 或应用权限设置中允许麦克风访问。",
  "service-not-allowed": "当前语音识别服务不可用。",
  "no-speech": "没有检测到语音，请检查麦克风后重试。",
  "audio-capture": "未找到可用麦克风，请检查设备连接。",
  network: "语音识别网络连接失败，请检查网络后重试。",
  aborted: "语音识别已中断。",
  "language-not-supported": "当前识别服务不支持所选语言。",
};

const describeError = (code: string): string =>
  ERROR_MESSAGES[code] ?? "语音识别失败，请重试。";

/** 开发模式诊断（文档 6.3）：只记录事件名与错误码，不输出任何语音文本 */
const devLog = (...parts: unknown[]): void => {
  if (import.meta.env.DEV) console.debug("[speech-recognition]", ...parts);
};

export function useSpeechRecognition(): UseSpeechRecognitionResult {
  const [status, setStatus] = useState<SpeechRecognitionStatus>("idle");
  const [finalTranscript, setFinalTranscript] = useState("");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [error, setError] = useState<string | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const statusRef = useRef<SpeechRecognitionStatus>("idle");
  /** 用户主动 stop() 后置位：end 事件按正常收尾处理，忽略迟到的 aborted/no-speech */
  const expectedStopRef = useRef(false);
  /** 最新文字快照：onend 等事件回调里闭包内的 state 是过期的，判断要用 ref */
  const finalTranscriptRef = useRef("");
  const interimTranscriptRef = useRef("");

  const isSupported = useMemo(
    () =>
      typeof window !== "undefined" &&
      Boolean(window.SpeechRecognition ?? window.webkitSpeechRecognition),
    [],
  );

  const patchStatus = useCallback((next: SpeechRecognitionStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  /** 解绑事件回调（文档 4.4：取消时先解绑再 abort） */
  const unbind = useCallback((recognition: SpeechRecognitionLike): void => {
    recognition.onstart = null;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
  }, []);

  const start = useCallback((): void => {
    // 同一时刻只允许一个活动实例；连续点击不重复创建
    if (statusRef.current !== "idle") return;
    const Ctor = window.SpeechRecognition ?? window.webkitSpeechRecognition;
    if (!Ctor) {
      setError("当前环境不支持语音识别。");
      patchStatus("error");
      return;
    }

    setFinalTranscript("");
    setInterimTranscript("");
    setError(null);
    finalTranscriptRef.current = "";
    interimTranscriptRef.current = "";

    const recognition = new Ctor();
    recognition.lang = "zh-CN";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    expectedStopRef.current = false;

    recognition.onstart = () => {
      devLog("event: start");
      if (statusRef.current === "starting") patchStatus("listening");
    };

    // 文档 4.3：每次 result 事件从 results 重建整段文本，避免重复追加
    recognition.onresult = (event) => {
      let finalText = "";
      let interimText = "";
      let finalCount = 0;
      for (let i = 0; i < event.results.length; i += 1) {
        const result = event.results[i];
        const segment = result[0]?.transcript ?? "";
        if (result.isFinal) {
          finalText += segment;
          finalCount += 1;
        } else {
          interimText += segment;
        }
      }
      // 只记长度与计数，不输出语音文本（文档 6.3）
      devLog("event: result", {
        results: event.results.length,
        finals: finalCount,
        finalLen: finalText.length,
        interimLen: interimText.length,
      });
      setFinalTranscript(finalText);
      setInterimTranscript(interimText);
      finalTranscriptRef.current = finalText;
      interimTranscriptRef.current = interimText;
    };

    recognition.onerror = (event) => {
      devLog("event: error", event.error);
      // 正常 stop 的收尾噪音不算错误
      if (
        expectedStopRef.current &&
        (event.error === "aborted" || event.error === "no-speech")
      ) {
        return;
      }
      setError(describeError(event.error));
      patchStatus("error");
    };

    recognition.onend = () => {
      devLog("event: end");
      const current = statusRef.current;
      if (current === "error") {
        // end 晚于 error 到达：保留错误提示，不覆盖回空闲（文档 4.4）
        return;
      }
      if (
        !expectedStopRef.current &&
        !finalTranscriptRef.current.trim() &&
        !interimTranscriptRef.current.trim()
      ) {
        // 意外结束且全程没有产出任何文字：明确报错而不是静默消失，
        // 否则用户看到的就是"点了麦克风、面板闪一下、什么都没有"
        setError("语音识别会话已结束，但未收到识别结果，请重试。");
        patchStatus("error");
        return;
      }
      // 正常收尾（含意外结束）：回到可重新点击的状态，保留已识别文字
      patchStatus("idle");
    };

    recognitionRef.current = recognition;
    patchStatus("starting");
    try {
      recognition.start();
    } catch {
      // 启动失败（如已有实例在运行、环境异常）：恢复状态并显示错误
      unbind(recognition);
      recognitionRef.current = null;
      setError("无法启动语音识别，请稍后重试。");
      patchStatus("error");
    }
  }, [patchStatus, unbind]);

  const stop = useCallback((): void => {
    const current = statusRef.current;
    if (current !== "listening" && current !== "starting") return;
    const recognition = recognitionRef.current;
    if (!recognition) return;
    expectedStopRef.current = true;
    patchStatus("stopping");
    try {
      // stop() 请求正常结束：识别服务会补发最终结果，由 end 事件收尾
      recognition.stop();
    } catch {
      unbind(recognition);
      recognitionRef.current = null;
      patchStatus("idle");
    }
  }, [patchStatus, unbind]);

  const cancel = useCallback((): void => {
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    if (recognition) {
      unbind(recognition);
      try {
        recognition.abort();
      } catch {
        // 已停止时忽略
      }
    }
    expectedStopRef.current = false;
    setFinalTranscript("");
    setInterimTranscript("");
    setError(null);
    finalTranscriptRef.current = "";
    interimTranscriptRef.current = "";
    patchStatus("idle");
  }, [patchStatus, unbind]);

  /** 仅清空文字和错误，不负责停止正在运行的识别实例（文档 4.1） */
  const reset = useCallback((): void => {
    setFinalTranscript("");
    setInterimTranscript("");
    setError(null);
    finalTranscriptRef.current = "";
    interimTranscriptRef.current = "";
  }, []);

  // 组件卸载：解绑回调并 abort()，释放识别资源（文档 4.4）
  useEffect(() => {
    return () => {
      const recognition = recognitionRef.current;
      recognitionRef.current = null;
      if (recognition) {
        unbind(recognition);
        try {
          recognition.abort();
        } catch {
          // 已停止时忽略
        }
      }
    };
  }, [unbind]);

  const transcript = useMemo(
    () => finalTranscript + interimTranscript,
    [finalTranscript, interimTranscript],
  );

  return useMemo(
    () => ({
      isSupported,
      status,
      transcript,
      finalTranscript,
      interimTranscript,
      error,
      start,
      stop,
      cancel,
      reset,
    }),
    [
      isSupported,
      status,
      transcript,
      finalTranscript,
      interimTranscript,
      error,
      start,
      stop,
      cancel,
      reset,
    ],
  );
}
