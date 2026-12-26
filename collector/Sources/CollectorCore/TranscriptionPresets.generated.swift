// Generated from packages/model-settings/{transcription-presets,local-transcription}.json.
// Regenerate with bun packages/model-settings/generate-transcription-presets.ts.
public enum TranscriptionPresetCatalog {
  public static let json = #"""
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
"""#
  package static let local = #"""
[
  {
    "quality": "precise",
    "directory": "qwen3-asr-0.6b",
    "name": "Qwen3-ASR 0.6B",
    "sources": [
      "https://modelscope.cn/models/Qwen/Qwen3-ASR-0.6B/resolve/3b885f72b1733a6a50dc17a597fb4135c3d656a0",
      "https://huggingface.co/Qwen/Qwen3-ASR-0.6B/resolve/5eb144179a02acc5e5ba31e748d22b0cf3e303b0"
    ],
    "files": [
      {
        "file": "model.safetensors",
        "bytes": 1876091704,
        "sha256": "79d6cbd4c98c7bbffe9db2edac07f56cd6637d0d5944b27f6c2b8353840323ea",
        "compact": {
          "bytes": 1564926776,
          "sha256": "e1ba9768ea554e199f49b2bfa4b3146454216402fb3ae558cf15cb2c4c7a004d"
        }
      },
      {
        "file": "vocab.json",
        "bytes": 2776833,
        "sha256": "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910"
      },
      {
        "file": "merges.txt",
        "bytes": 1671853,
        "sha256": "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5"
      }
    ]
  },
  {
    "quality": "high",
    "directory": "qwen3-asr-1.7b",
    "name": "Qwen3-ASR 1.7B",
    "sources": [
      "https://modelscope.cn/models/Qwen/Qwen3-ASR-1.7B/resolve/d69410f1c275f2b0fa60cbb9960edfcdb0ae0aec",
      "https://huggingface.co/Qwen/Qwen3-ASR-1.7B/resolve/7278e1e70fe206f11671096ffdd38061171dd6e5"
    ],
    "files": [
      {
        "file": "model-00001-of-00002.safetensors",
        "bytes": 4220320824,
        "sha256": "a4cd1f1a04d90b757dc7f7dd26254e69a013b19e80efe590a83c6a3bde8608d6"
      },
      {
        "file": "model-00002-of-00002.safetensors",
        "bytes": 478200688,
        "sha256": "6e0b9d9e09e2e0238e7ef3cc8a484ab387e91b90f1900bedf88bc92d7929ccfc"
      },
      {
        "file": "vocab.json",
        "bytes": 2776833,
        "sha256": "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910"
      },
      {
        "file": "merges.txt",
        "bytes": 1671853,
        "sha256": "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5"
      }
    ]
  }
]
"""#
}
