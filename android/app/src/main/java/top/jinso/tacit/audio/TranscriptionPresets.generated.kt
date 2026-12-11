// Generated from packages/model-settings/transcription-presets.json.
// Regenerate with bun packages/model-settings/generate-transcription-presets.ts.
package top.jinso.tacit.audio

internal const val TRANSCRIPTION_PRESETS_JSON = """
[
  {
    "id": "dashscope",
    "label": "阿里百炼",
    "label_en": "Alibaba Cloud Model Studio",
    "protocol": "chat-input-audio",
    "base_url": "https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    "workspace_placeholder": "{WorkspaceId}",
    "model": "qwen3-asr-flash",
    "key_url": "https://bailian.console.aliyun.com/model/settings/api-key",
    "max_seconds": 180,
    "max_bytes": 10485760
  },
  {
    "id": "siliconflow",
    "label": "硅基流动",
    "label_en": "SiliconFlow",
    "protocol": "openai-transcriptions",
    "base_url": "https://api.siliconflow.cn/v1",
    "model": "FunAudioLLM/SenseVoiceSmall",
    "key_url": "https://cloud.siliconflow.cn/account/ak",
    "max_seconds": 3600,
    "max_bytes": 52428800
  },
  {
    "id": "openai-compatible",
    "label": "OpenAI 兼容",
    "label_en": "OpenAI-compatible",
    "protocol": "openai-transcriptions",
    "base_url": "",
    "model": "",
    "max_seconds": 600,
    "max_bytes": 26214400
  }
]
"""
