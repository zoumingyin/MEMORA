import { useState } from "react";
import { AudioOutlined } from "@ant-design/icons";
import { useSpeechRecognition } from "../hooks/useSpeechRecognition";
import { VoiceRecognitionPanel } from "./VoiceRecognitionPanel";

interface VoiceInputButtonProps {
  /** 用户点击「插入输入框」后调用：追加语义，由调用方更新现有输入状态（文档 5.3） */
  onInsertText: (text: string) => void;
  disabled?: boolean;
}

/** 首次使用隐私提示的本地存储键：确认一次后不再展示 */
const PRIVACY_NOTICE_KEY = "bianqian.voicePrivacyNotice.v1";

const PRIVACY_NOTICE =
  "首次使用提示：识别由浏览器提供的语音服务完成，语音可能交由其配置的识别服务处理，不会在本应用内存储原始音频。";

/**
 * 语音输入入口（文档 2.1）：麦克风按钮 + 识别面板。
 * 识别走 useSpeechRecognition（Web Speech API，zh-CN）；
 * 文字经用户在草稿中确认后由 onInsertText 追加进现有输入框，
 * 不自动发送、不触碰 Agent 流程（文档 5.3）。
 */
export function VoiceInputButton({ onInsertText, disabled }: VoiceInputButtonProps) {
  const speech = useSpeechRecognition();
  const [privacyNotice, setPrivacyNotice] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(PRIVACY_NOTICE_KEY) ? null : PRIVACY_NOTICE;
    } catch {
      return PRIVACY_NOTICE;
    }
  });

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
    } else if (speech.status === "listening" || speech.status === "starting") {
      speech.stop();
    }
    // stopping 状态点击无效，等待收尾
  };

  const active = speech.status === "starting" || speech.status === "listening";

  return (
    <div className="relative flex shrink-0 items-center">
      <button
        type="button"
        aria-label={active ? "停止语音识别" : "开始语音识别"}
        title={
          !speech.isSupported
            ? "当前环境不支持语音识别"
            : active
              ? "停止语音识别"
              : "语音识别"
        }
        disabled={disabled || speech.status === "stopping"}
        onClick={handleToggle}
        className={`flex h-[28px] w-[28px] items-center justify-center rounded-[8px] border border-solid transition-colors ${
          active
            ? "border-[var(--danger)] bg-[var(--danger)] text-white"
            : "border-[var(--border)] bg-transparent text-[var(--text-muted)] hover:bg-[var(--hover-fill)] hover:text-[var(--text)]"
        } ${disabled || speech.status === "stopping" ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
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
