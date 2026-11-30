//! 火山引擎豆包流式语音识别 2.0（一句话识别）WebSocket 客户端。
//!
//! 协议要点（依据官方《一句话识别》/《接入必读》文档与二进制帧契约）：
//! - 端点：`wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async`
//!   （双向流式优化端点；一句话场景下把整段音频发完即收最终结果）；
//! - 鉴权（新版控制台）：握手 header `X-Api-Key` + `X-Api-Resource-Id`
//!   （豆包流式语音识别模型 2.0 小时版 = `volc.seedasr.sauc.duration`）；
//! - 4 字节二进制帧头：byte0 = (版本 1 << 4) | 头长 1；byte1 = (消息类型 << 4) | 标志位；
//!   byte2 = (序列化 << 4) | 压缩（JSON=1 / gzip=1）；byte3 保留；
//! - 消息类型：1 = 客户端完整请求（首帧配置），2 = 纯音频帧，9 = 服务端响应，
//!   15 = 服务端错误；标志位 bit1 = 含 4 字节大端 sequence，bit2 = 最后一包；
//! - 帧体：header → 4 字节 sequence → 4 字节 payload_size → payload；
//!   音频最后一包 sequence 取负数；
//! - 音频规格：wav / pcm，16kHz、16bit、单声道（服务端不收 webm，
//!   前端经 AudioContext 直采 PCM 编码 WAV）；
//! - 官方当前实现对音频帧同样写 serialization=JSON 标志（第三字节 0x11），
//!   本实现与官方附件保持一致。

use flate2::write::GzEncoder;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::io::Write;
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

/// 音频分片大小：官方建议每包 200ms（16000Hz × 16bit × 单声道 = 6400 字节/200ms）
const AUDIO_CHUNK_BYTES: usize = 6400;
/// 录音上限 25MB（约 13 分钟），与 OpenAI 兼容通道保持一致
const MAX_AUDIO_BYTES: usize = 25 * 1024 * 1024;
/// 整个会话的超时：语音输入场景都是短录音，60s 足够
const SESSION_TIMEOUT: Duration = Duration::from_secs(60);

const RESOURCE_ID: &str = "volc.seedasr.sauc.duration";
const ENDPOINT: &str = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";

const MSG_FULL_CLIENT_REQUEST: u8 = 0b0001;
const MSG_AUDIO_ONLY_REQUEST: u8 = 0b0010;
const MSG_SERVER_ERROR: u8 = 0b1011;
const FLAG_WITH_SEQUENCE: u8 = 0b0001;
const FLAG_LAST_PACKET: u8 = 0b0010;

fn gzip(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = GzEncoder::new(Vec::with_capacity(data.len() / 2), flate2::Compression::default());
    encoder
        .write_all(data)
        .map_err(|error| format!("帧压缩失败：{error}"))?;
    encoder.finish().map_err(|error| format!("帧压缩失败：{error}"))
}

/// 组装客户端帧：header + sequence(i32 BE) + payload_size(u32 BE) + payload
fn build_frame(msg_type: u8, flags: u8, sequence: i32, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(payload.len() + 12);
    // byte0：版本 1 + 头长 1；byte2：serialization=JSON(1) + compression=gzip(1) → 0x11
    frame.extend_from_slice(&[0x11, (msg_type << 4) | flags, 0x11, 0x00]);
    frame.extend_from_slice(&sequence.to_be_bytes());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

/// 解析服务端响应帧，提取错误码 / 识别文本 / 是否最后一包
struct ServerFrame {
    is_last: bool,
    is_error: bool,
    error_code: u32,
    text: String,
}

fn parse_server_frame(frame: &[u8]) -> Result<ServerFrame, String> {
    if frame.len() < 4 {
        return Err(format!("服务端响应帧过短（{} 字节）", frame.len()));
    }
    let msg_type = frame[1] >> 4;
    let flags = frame[1] & 0x0F;
    let compression = frame[2] & 0x0F;
    let mut offset = 4usize;
    let mut take_bytes = |count: usize, what: &str| -> Result<&[u8], String> {
        if offset + count > frame.len() {
            return Err(format!("服务端响应帧损坏：{what} 越界"));
        }
        let slice = &frame[offset..offset + count];
        offset += count;
        Ok(slice)
    };
    let _sequence = if flags & FLAG_WITH_SEQUENCE != 0 {
        let bytes = take_bytes(4, "sequence")?;
        Some(i32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    } else {
        None
    };
    // 标志位 bit4 = 含 4 字节 event
    if flags & 0b0100 != 0 {
        let _ = take_bytes(4, "event")?;
    }

    let is_error = msg_type == MSG_SERVER_ERROR;
    let error_code;
    if is_error {
        let bytes = take_bytes(4, "error_code")?;
        error_code = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    } else {
        error_code = 0;
    }

    let size_bytes = take_bytes(4, "payload_size")?;
    let payload_size =
        u32::from_be_bytes([size_bytes[0], size_bytes[1], size_bytes[2], size_bytes[3]]) as usize;
    let payload = take_bytes(payload_size, "payload")?;

    // payload 为 JSON：result.text 为识别文本；message/code 用于错误提示
    let value: serde_json::Value = if compression == 1 {
        let mut decoder = flate2::read::GzDecoder::new(payload);
        let mut plain = Vec::new();
        std::io::Read::read_to_end(&mut decoder, &mut plain)
            .map_err(|error| format!("响应解压失败：{error}"))?;
        serde_json::from_slice(&plain).unwrap_or(serde_json::Value::Null)
    } else {
        serde_json::from_slice(payload).unwrap_or(serde_json::Value::Null)
    };
    let code = value.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
    let message = value
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let text = value
        .get("result")
        .and_then(|result| result.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    Ok(ServerFrame {
        is_last: flags & FLAG_LAST_PACKET != 0,
        is_error,
        error_code,
        text,
        })
        .map(|mut frame| {
            if frame.is_error || code != 0 {
                frame.is_error = true;
                if frame.error_code == 0 {
                    frame.error_code = code as u32;
                }
                if frame.text.is_empty() {
                    frame.text = message;
                }
            }
            frame
        })
}

/// 将整段 WAV 音频发送到火山引擎豆包 ASR，返回识别文本。
pub async fn transcribe(api_key: &str, wav: &[u8]) -> Result<String, String> {
    let api_key = api_key.trim();
    if api_key.is_empty() {
        return Err("语音转写未配置密钥：请在设置 → AI 助手 → 语音转写中填写豆包语音 API Key".to_string());
    }
    if wav.len() < 100 {
        return Err("录音太短，未检测到有效语音".to_string());
    }
    if wav.len() > MAX_AUDIO_BYTES {
        return Err("录音超过 25MB 上限，请缩短录音时长".to_string());
    }

    let request_id = uuid::Uuid::new_v4().to_string();
    let mut request = ENDPOINT
        .into_client_request()
        .map_err(|error| format!("构造语音识别请求失败：{error}"))?;
    let headers = request.headers_mut();
    headers.insert(
        "X-Api-Key",
        HeaderValue::from_str(api_key).map_err(|error| format!("密钥包含非法字符：{error}"))?,
    );
    headers.insert(
        "X-Api-Resource-Id",
        HeaderValue::from_static(RESOURCE_ID),
    );
    headers.insert(
        "X-Api-Request-Id",
        HeaderValue::from_str(&request_id).map_err(|error| format!("构造请求 ID 失败：{error}"))?,
    );
    headers.insert("X-Api-Sequence", HeaderValue::from_static("-1"));

    let (mut ws, _response) = tokio_tungstenite::connect_async(request)
        .await
        .map_err(|error| format!("连接语音识别服务失败：{error}"))?;

    // 首帧：完整请求（音频规格 + 请求参数），sequence = 1
    let config = json!({
        "user": { "uid": request_id },
        "audio": { "format": "wav", "codec": "raw", "rate": 16000, "bits": 16, "channel": 1 },
        "request": {
            "model_name": "bigmodel",
            "enable_itn": true,
            "enable_punc": true,
            "enable_ddc": false,
            "show_utterances": false,
            "result_type": "full",
        },
    });
    let config_payload = gzip(
        &serde_json::to_vec(&config).map_err(|error| format!("序列化请求失败：{error}"))?,
    )?;
    ws.send(Message::Binary(build_frame(
        MSG_FULL_CLIENT_REQUEST,
        FLAG_WITH_SEQUENCE,
        1,
        &config_payload,
    ).into()))
    .await
    .map_err(|error| format!("发送识别请求失败：{error}"))?;

    // 音频帧：按 200ms 一包顺序发送，最后一包 sequence 取负数标记结束
    let last_index = wav.len().saturating_sub(1) / AUDIO_CHUNK_BYTES;
    let mut sequence: i32 = 2;
    for (index, chunk) in wav.chunks(AUDIO_CHUNK_BYTES).enumerate() {
        let is_last = index == last_index;
        let flags = if is_last {
            FLAG_WITH_SEQUENCE | FLAG_LAST_PACKET
        } else {
            FLAG_WITH_SEQUENCE
        };
        let frame_sequence = if is_last { -sequence } else { sequence };
        ws.send(Message::Binary(build_frame(
            MSG_AUDIO_ONLY_REQUEST,
            flags,
            frame_sequence,
            &gzip(chunk)?,
        ).into()))
        .await
        .map_err(|error| format!("发送音频失败：{error}"))?;
        sequence += 1;
    }

    // 收结果：直到服务端最后一包；result_type=full 时每包的 text 为累计全文
    let deadline = Instant::now() + SESSION_TIMEOUT;
    let mut text = String::new();
    loop {
        let message = tokio::time::timeout_at(deadline.into(), async {
            ws.next().await
        })
        .await
        .map_err(|_| "语音识别超时，请检查网络后重试".to_string())?;
        match message {
            Some(Ok(Message::Binary(frame))) => {
                let parsed = parse_server_frame(&frame)?;
                if parsed.is_error {
                    let detail = if parsed.text.is_empty() {
                        format!("错误码 {}", parsed.error_code)
                    } else {
                        parsed.text.clone()
                    };
                    return Err(format!("语音识别服务返回错误：{detail}"));
                }
                if !parsed.text.trim().is_empty() {
                    text = parsed.text;
                }
                if parsed.is_last {
                    break;
                }
            }
            Some(Ok(Message::Close(frame))) => {
                return Err(format!(
                    "语音识别连接被关闭{}",
                    frame
                        .map(|close| format!("（{}）", close.reason))
                        .unwrap_or_default()
                ));
            }
            Some(Ok(Message::Text(_))) => {
                return Err("语音识别服务返回了不支持的文本帧".to_string());
            }
            Some(Ok(_)) => continue, // Ping / Pong 等控制帧
            Some(Err(error)) => return Err(format!("语音识别连接异常：{error}")),
            None => return Err("语音识别连接被意外关闭".to_string()),
        }
    }
    let _ = ws.close(None).await;

    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("未识别到语音内容，请离麦克风近一点后重试".to_string());
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_client_request_frame_layout() {
        let payload = gzip(br#"{"a":1}"#).unwrap();
        let frame = build_frame(MSG_FULL_CLIENT_REQUEST, FLAG_WITH_SEQUENCE, 1, &payload);
        assert_eq!(&frame[..4], &[0x11, 0x11, 0x11, 0x00]);
        assert_eq!(i32::from_be_bytes([frame[4], frame[5], frame[6], frame[7]]), 1);
        let size = u32::from_be_bytes([frame[8], frame[9], frame[10], frame[11]]) as usize;
        assert_eq!(size, payload.len());
        assert_eq!(frame.len(), 12 + payload.len());
    }

    #[test]
    fn last_audio_frame_has_negative_sequence_and_last_flag() {
        let payload = gzip(&[0u8; 8]).unwrap();
        let frame = build_frame(
            MSG_AUDIO_ONLY_REQUEST,
            FLAG_WITH_SEQUENCE | FLAG_LAST_PACKET,
            -5,
            &payload,
        );
        assert_eq!(&frame[..4], &[0x11, 0x23, 0x11, 0x00]);
        assert_eq!(i32::from_be_bytes([frame[4], frame[5], frame[6], frame[7]]), -5);
    }

    #[test]
    fn gzip_roundtrip() {
        let data = b"hello memora voice";
        let compressed = gzip(data).unwrap();
        let mut decoder = flate2::read::GzDecoder::new(&compressed[..]);
        let mut plain = Vec::new();
        std::io::Read::read_to_end(&mut decoder, &mut plain).unwrap();
        assert_eq!(plain, data);
    }
}
