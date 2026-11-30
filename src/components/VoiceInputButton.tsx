import { useState } from "react";
import { AudioOutlined } from "@ant-design/icons";
import { useVoiceTranscription } from "../hooks/useVoiceTranscription";
import { VoiceRecognitionPanel } from "./VoiceRecognitionPanel";

interface VoiceInputButtonProps {
  /** 用户点击「插入输入框」后调用：追加语义，由调用方更新现有输入状态 */
  onInsertText: (text: string) => void;
  disabled?: boolean;
}

/** 首次使用隐私提示的本地存储键：确认一次后不再展示 */
const PRIVACY_NOTICE_KEY = "bianqian.voicePrivacyNotice.v1";

const PRIVACY_NOTICE =
  "首次使用提示：语音将录音并上传至你配置的 AI 服务转写成文字，不会在本应用内存储原始音频。";

/**
 * 语音输入功能总开关（封存开关）：
 * false = 界面上隐藏麦克风入口，相关代码（hook / 面板 / Rust 转写命令）全部保留；
 * 恢复功能只需改回 true，QuickCapture 与 AI 助手的入口会同时出现。
 */
export const VOICE_INPUT_ENABLED = false;

/**
 * 语音输入入口：麦克风按钮 + 转写面板。
 * 引擎为云端 API（useVoiceTranscription：录音 → 云端转写）；
 * 文字经用户在草稿中确认后由 onInsertText 追加进现有输入框，
 * 不自动发送、不触碰 Agent 流程。
 */
export function VoiceInputButton({ onInsertText, disabled }: VoiceInputButtonProps) {
  // Hook 一律无条件调用（封存开关是模块常量，运行期不会变化）：
  // 关闭时 hook 空转不启动录音，随后 early return null 隐藏 UI
  const speech = useVoiceTranscription();
  const [privacyNotice, setPrivacyNotice] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(PRIVACY_NOTICE_KEY) ? null : PRIVACY_NOTICE;
    } catch {
      return PRIVACY_NOTICE;
    }
  });

  // 封存状态：不渲染任何 UI
  if (!VOICE_INPUT_ENABLED) return null;

  const acknowledgePrivacy = (): void => {
    setPrivacyNotice(null);
    try {
      window.localStorage.setItem(PRIVACY_NOTICE_KEY, "1");
    } catch {
      // 存储不可用时每次会话展示一次，不影响功能
    }
  };

  const handleToggle = (): void => {
    if (disabled) return;
    if (speech.status === "idle") {
      speech.start();
    } else if (speech.status === "error") {
      // 错误态点击麦克风：关闭提示并重新开始
      speech.reset();
      speech.start();
    } else if (speech.status === "recording") {
      speech.stop();
    }
    // transcribing 状态点击无效，等待转写完成
  };

  const active = speech.status === "recording";

  return (
    <div className="relative flex shrink-0 items-center">
      <button
        type="button"
        aria-label={active ? "停止录音" : "语音输入"}
        title={
          !speech.isSupported
            ? "当前环境不支持麦克风录音"
            : active
              ? "停止录音"
              : "语音输入"
        }
        disabled={disabled || speech.status === "transcribing"}
        onClick={handleToggle}
        className={`flex h-[28px] w-[28px] items-center justify-center rounded-[8px] border border-solid transition-colors ${
          active
            ? "border-[var(--danger)] bg-[var(--danger)] text-white"
            : "border-[var(--border)] bg-transparent text-[var(--text-muted)] hover:bg-[var(--hover-fill)] hover:text-[var(--text)]"
        } ${disabled || speech.status === "transcribing" ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
      >
        <AudioOutlined className="text-[14px]" />
      </button>
      <div className="absolute bottom-[calc(100%+8px)] left-0 z-50">
        <VoiceRecognitionPanel
          speech={speech}
          onInsertText={onInsertText}
          privacyNotice={privacyNotice}
          onAcknowledgePrivacy={acknowledgePrivacy}
        />
      </div>
    </div>
  );
}
