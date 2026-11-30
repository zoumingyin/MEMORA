import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Input, Select, message } from 'antd'
import { isTauriRuntime } from '../repository'

interface AsrConfigStatus {
  provider: string
  keyMasked: string | null
  configured: boolean
}

/**
 * 语音转写设置：选择转写服务商并保存密钥。
 * - openai：跟随当前 AI 服务的 OpenAI 兼容 /audio/transcriptions（whisper 类模型）；
 * - volcengine：火山引擎豆包语音识别 2.0（WebSocket 协议），需单独的
 *   豆包语音控制台 API Key（与方舟 chat 密钥是两套凭证）。
 * 密钥只存本机（ai-config.json），界面仅展示掩码。
 */
export function VoiceTranscribeSetting() {
  const [provider, setProvider] = useState<string>('openai')
  const [keyMasked, setKeyMasked] = useState<string | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!isTauriRuntime()) {
      setLoaded(true)
      return
    }
    void invoke<AsrConfigStatus>('get_asr_config')
      .then((status) => {
        setProvider(status.provider || 'openai')
        setKeyMasked(status.keyMasked)
      })
      .catch(() => undefined)
      .finally(() => setLoaded(true))
  }, [])

  const handleSave = (): void => {
    if (!isTauriRuntime()) {
      void message.warning('语音转写配置需在桌面版中设置')
      return
    }
    setSaving(true)
    void invoke<AsrConfigStatus>('set_asr_config', {
      provider,
      apiKey: apiKey.trim() ? apiKey.trim() : null,
    })
      .then((status) => {
        setKeyMasked(status.keyMasked)
        setApiKey('')
        void message.success('语音转写配置已保存')
      })
      .catch((error: unknown) => {
        const detail = typeof error === 'string' ? error : error instanceof Error ? error.message : '保存失败'
        void message.error(detail)
      })
      .finally(() => setSaving(false))
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="settings-item grid">
        <div className="settings-item-main">
          <span className="settings-item-label">转写服务商</span>
          <span className="settings-item-hint">
            语音输入的录音将上传至所选服务转写成文字
          </span>
        </div>
        <Select
          size="small"
          style={{ minWidth: 120 }}
          value={provider}
          disabled={!loaded}
          onChange={(value) => setProvider(value as string)}
          options={[
            { value: 'openai', label: '跟随 AI 服务（OpenAI 兼容）' },
            { value: 'volcengine', label: '火山引擎（豆包语音识别）' },
          ]}
        />
      </div>
      {provider === 'volcengine' && (
        <>
          <div className="settings-item grid">
            <div className="settings-item-main">
              <span className="settings-item-label">豆包语音 API Key</span>
              <span className="settings-item-hint">
                在 豆包语音控制台 → API Key 管理创建；需开通「流式语音识别 2.0」
              </span>
            </div>
            <Input.Password
              size="small"
              style={{ maxWidth: 220 }}
              placeholder={keyMasked ? `已保存：${keyMasked}，留空沿用` : '粘贴 API Key'}
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </div>
          <div className="settings-item">
            <div className="settings-item-hint">
              计费约 1 元/小时，新用户有 20 小时试用额度；密钥仅保存在本机
            </div>
          </div>
        </>
      )}
      {provider === 'openai' && (
        <div className="settings-item">
          <div className="settings-item-hint">
            使用「接入配置」中当前 AI 服务对应的转写端点；服务商需提供
            audio/transcriptions 接口（如硅基流动、智谱、OpenAI）
          </div>
        </div>
      )}
      <div className="flex items-center justify-end">
        <button
          type="button"
          className="data-action-btn primary"
          disabled={saving || !loaded}
          onClick={handleSave}
        >
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </div>
  )
}
