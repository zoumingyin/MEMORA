import { useEffect, useRef, useState } from "react";
import { LoadingOutlined, ReloadOutlined } from "@ant-design/icons";
import type { UseVoiceTranscriptionResult } from "../hooks/useVoiceTranscription";

interface VoiceRecognitionPanelProps {
  /** Hook 实例：录音状态、转写结果与操作 */
  speech: UseVoiceTranscriptionResult;
  /** 用户点击「插入输入框」：追加语义，由调用方更新现有输入状态 */
  onInsertText: (text: string) => void;
  /** 首次使用隐私提示；null 表示已确认过 */
  privacyNotice: string | null;
  /** 用户确认隐私提示（写入本地，之后不再展示） */
  onAcknowledgePrivacy: () => void;
}

const formatElapsed = (ms: number): string => {
  const total = Math.floor(ms / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};

const VOLUME_BARS = 5;

/**
 * 语音转写面板：
 * - 录音中：状态文字、时长、音量动效、停止 / 取消；
 * - 转写中：等待云端返回（不可操作）；
 * - 完成：可编辑识别草稿、插入输入框、重新录音 / 取消；
 * - 错误：中文错误描述，提供重试入口。
 * 草稿单独维护，仅在用户点击「插入输入框」后才更新现有输入状态；
 * 不自动发送、不触碰 Agent 流程。
 */
export function VoiceRecognitionPanel({
  speech,
  onInsertText,
  privacyNotice,
  onAcknowledgePrivacy,
}: VoiceRecognitionPanelProps) {
  const { status, transcript, error, elapsedMs, volume, start, stop, cancel, reset } = speech;
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<HTMLTextAreaElement | null>(null);

  const recording = status === "recording";
  const transcribing = status === "transcribing";

  // 转写完成进入空闲且有文本时，把文字灌入可编辑草稿（只灌一次）
  useEffect(() => {
    if ((status === "idle" || status === "error") && transcript.trim()) {
      setDraft((prev) => prev ?? transcript);
    }
    // transcript 在转写结束后不再变化，依赖 status 即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  // 草稿出现后聚焦，方便直接编辑
  useEffect(() => {
    if (draft !== null && !recording && !transcribing) {
      draftRef.current?.focus();
    }
  }, [draft, recording, transcribing]);

  const dismissDraft = (): void => {
    setDraft(null);
    cancel();
  };

  const insertDraft = (): void => {
    const text = (draft ?? "").trim();
    if (!text) return;
    onInsertText(text);
    // 插入完成后清空本次语音草稿
    setDraft(null);
    reset();
  };

  const retry = (): void => {
    setDraft(null);
    reset();
    start();
  };

  // 关闭条件：完全空闲且没有草稿和错误
  if (!recording && !transcribing && draft === null && !error) return null;

  const litBars = Math.round(volume * VOLUME_BARS);

  return (
    <div className="w-[300px] rounded-[10px] border border-solid border-[var(--border)] bg-[var(--card-bg)] p-[10px] shadow-[0_8px_24px_rgba(0,0,0,0.12)]">
      {recording || transcribing ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            {recording ? (
              <span className="relative flex h-2 w-2 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--danger)] opacity-60" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--danger)]" />
              </span>
            ) : (
              <LoadingOutlined className="shrink-0 text-[12px] text-[var(--text-muted)]" />
            )}
            <span className="text-[12.5px] text-[var(--text)]">
              {transcribing ? "正在转写…" : "正在聆听"}
            </span>
            <span className="ml-auto shrink-0 text-[12px] tabular-nums text-[var(--text-muted)]">
              {formatElapsed(elapsedMs)}
            </span>
          </div>
          {recording && (
            <div className="flex items-center gap-2">
              {/* 音量动效条：音量越大点亮的格子越多 */}
              <span className="flex shrink-0 items-end gap-[2px]">
                {Array.from({ length: VOLUME_BARS }, (_, index) => (
                  <span
                    key={index}
                    className="w-[4px] rounded-[1px] transition-[height,background-color] duration-100"
                    style={{
                      height: `${5 + index * 3}px`,
                      background:
                        index < litBars ? "var(--danger)" : "var(--border)",
                    }}
                  />
                ))}
              </span>
              <span className="text-[11.5px] text-[var(--text-muted)]">
                说话内容将在停止后转写
              </span>
            </div>
          )}
          {privacyNotice && (
            <div className="rounded-[6px] bg-[var(--hover-fill)] p-[6px] text-[11.5px] leading-[1.5] text-[var(--text-muted)]">
              {privacyNotice}
              <button
                type="button"
                onClick={onAcknowledgePrivacy}
                className="ml-1 cursor-pointer bg-transparent text-[var(--note)] underline"
              >
                知道了
              </button>
            </div>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={transcribing}
              onClick={stop}
              className="flex h-[26px] flex-1 cursor-pointer items-center justify-center rounded-[8px] bg-[var(--danger)] text-[12px] text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              停止
            </button>
            <button
              type="button"
              disabled={transcribing}
              onClick={cancel}
              className="flex h-[26px] flex-1 cursor-pointer items-center justify-center rounded-[8px] border border-solid border-[var(--border)] bg-transparent text-[12px] text-[var(--text-muted)] transition-colors hover:bg-[var(--hover-fill)] hover:text-[var(--text)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {error && (
            <div className="text-[12.5px] leading-[1.5] text-[var(--danger)]">
              {error}
            </div>
          )}
          <textarea
            ref={draftRef}
            value={draft ?? ""}
            onChange={(draftEvent) => setDraft(draftEvent.target.value)}
            placeholder={error ? "没有可用的识别结果，可直接重试" : "识别结果可在此编辑…"}
            rows={3}
            className="w-full resize-none rounded-[8px] border border-solid border-[var(--border)] bg-transparent p-[8px] text-[12.5px] leading-[1.5] text-[var(--text)] outline-none focus:border-[var(--note)]"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!(draft ?? "").trim()}
              onClick={insertDraft}
              className="flex h-[26px] flex-1 cursor-pointer items-center justify-center rounded-[8px] bg-[var(--note)] text-[12px] text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              插入输入框
            </button>
            <button
              type="button"
              onClick={retry}
              title="重新录音"
              className="flex h-[26px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-[8px] border border-solid border-[var(--border)] bg-transparent text-[var(--text-muted)] transition-colors hover:bg-[var(--hover-fill)] hover:text-[var(--text)]"
            >
              <ReloadOutlined className="text-[12px]" />
            </button>
            <button
              type="button"
              onClick={dismissDraft}
              className="flex h-[26px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-[8px] border border-solid border-[var(--border)] bg-transparent text-[var(--text-muted)] transition-colors hover:bg-[var(--hover-fill)] hover:text-[var(--text)]"
            >
              <span className="text-[12px] leading-none">×</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
