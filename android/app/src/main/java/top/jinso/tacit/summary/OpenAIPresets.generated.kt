// Generated from packages/model-settings/openai-presets.json.
// Regenerate with bun packages/model-settings/generate-openai-presets.ts.
package top.jinso.tacit.summary

internal const val OPENAI_PRESETS_JSON = """
[
  {
    "id": "deepseek",
    "label": "DeepSeek",
    "label_en": "DeepSeek",
    "base_url": "https://api.deepseek.com",
    "models": {
      "minute": "deepseek-flash",
      "hour": "deepseek-flash",
      "day": "deepseek-flash"
    },
    "alternate_models": [
      "deepseek-v4-pro"
    ],
    "key_url": "https://platform.deepseek.com/api_keys",
    "supports_models": true,
    "request_rules": [
      {
        "model_pattern": "^deepseek-(?:flash|v4(?:[.-].*)?)${'$'}",
        "parameters": {
          "response_format": {
            "type": "json_object"
          },
          "thinking": {
            "type": "disabled"
          }
        },
        "omit": [],
        "omit_response_format": false
      }
    ]
  },
  {
    "id": "dashscope",
    "label": "阿里百炼",
    "label_en": "Alibaba Cloud Model Studio",
    "base_url": "https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    "models": {
      "minute": "qwen-flash",
      "hour": "qwen-flash",
      "day": "qwen-flash"
    },
    "alternate_models": [
      "qwen-plus"
    ],
    "key_url": "https://bailian.console.aliyun.com/model/settings/api-key",
    "supports_models": false,
    "request_rules": [
      {
        "model_pattern": "^qwen-(?:flash|plus)(?:-.*)?${'$'}",
        "parameters": {
          "response_format": {
            "type": "json_object"
          },
          "enable_thinking": false
        },
        "omit": [],
        "omit_response_format": false
      }
    ],
    "workspace_placeholder": "{WorkspaceId}"
  },
  {
    "id": "kimi",
    "label": "Kimi",
    "label_en": "Kimi",
    "base_url": "https://api.moonshot.cn/v1",
    "models": {
      "minute": "kimi-k3.1-pro",
      "hour": "kimi-k3.1-pro",
      "day": "kimi-k3.1-pro"
    },
    "alternate_models": [
      "kimi-k3.1-pro-highspeed"
    ],
    "key_url": "https://platform.kimi.com/console/api-keys",
    "supports_models": true,
    "request_rules": [
      {
        "model_pattern": "^kimi-k3(?:[.-].*)?${'$'}",
        "parameters": {
          "reasoning_effort": "low",
          "max_completion_tokens": 16384
        },
        "omit": [
          "temperature",
          "max_tokens"
        ],
        "omit_response_format": true
      }
    ]
  },
  {
    "id": "bigmodel",
    "label": "智谱",
    "label_en": "Zhipu AI",
    "base_url": "https://open.bigmodel.cn/api/paas/v4",
    "models": {
      "minute": "glm-5.3-flash",
      "hour": "glm-5.3-flash",
      "day": "glm-5.3-flash"
    },
    "alternate_models": [
      "glm-5.3-flashx"
    ],
    "key_url": "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
    "supports_models": false,
    "request_rules": [
      {
        "model_pattern": "^glm-5\\.3(?:[.-].*)?${'$'}",
        "parameters": {
          "temperature": 1,
          "top_p": 0.95,
          "thinking": {
            "type": "enabled",
            "clear_thinking": false
          },
          "max_tokens": 16384,
          "reasoning_effort": "low"
        },
        "omit": [],
        "omit_response_format": true
      },
      {
        "model_pattern": "^glm-(?:4\\.(?:[5-9]|[1-9]\\d+)|(?:[5-9]|[1-9]\\d+)(?:\\.\\d+)?)(?:-.*)?${'$'}",
        "parameters": {
          "thinking": {
            "type": "disabled"
          }
        },
        "omit": [],
        "omit_response_format": false
      }
    ]
  },
  {
    "id": "ark",
    "label": "火山方舟（豆包）",
    "label_en": "Volcano Ark (Doubao)",
    "base_url": "https://ark.cn-beijing.volces.com/api/v3",
    "models": {
      "minute": "doubao-seed-2-1-lite-260915",
      "hour": "doubao-seed-2-1-lite-260915",
      "day": "doubao-seed-2-1-lite-260915"
    },
    "alternate_models": [
      "doubao-seed-2-0-mini-260428"
    ],
    "key_url": "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey",
    "supports_models": false,
    "request_rules": [
      {
        "model_pattern": ".*",
        "parameters": {
          "thinking": {
            "type": "disabled"
          }
        },
        "omit": [],
        "omit_response_format": false
      }
    ]
  },
  {
    "id": "minimax",
    "label": "MiniMax",
    "label_en": "MiniMax",
    "base_url": "https://api.minimax.cn/v1",
    "models": {
      "minute": "MiniMax-M3.1-Flash",
      "hour": "MiniMax-M3.1-Flash",
      "day": "MiniMax-M3.1-Flash"
    },
    "alternate_models": [
      "MiniMax-M3"
    ],
    "key_url": "https://platform.minimax.cn/user-center/basic-information/interface-key",
    "supports_models": true,
    "request_rules": [
      {
        "model_pattern": "^minimax-m3\\.1(?:-.*)?${'$'}",
        "parameters": {
          "reasoning_split": true,
          "max_completion_tokens": 16384,
          "reasoning_effort": "low"
        },
        "omit": [
          "temperature",
          "max_tokens"
        ],
        "omit_response_format": true
      },
      {
        "model_pattern": "^minimax-m3(?:[.-].*)?${'$'}",
        "parameters": {
          "reasoning_split": true,
          "max_completion_tokens": 16384,
          "thinking": {
            "type": "disabled"
          }
        },
        "omit": [
          "temperature",
          "max_tokens"
        ],
        "omit_response_format": true
      }
    ]
  },
  {
    "id": "siliconflow",
    "label": "硅基流动",
    "label_en": "SiliconFlow",
    "base_url": "https://api.siliconflow.cn/v1",
    "models": {
      "minute": "Qwen/Qwen3.5-35B-A3B",
      "hour": "Qwen/Qwen3.5-35B-A3B",
      "day": "Qwen/Qwen3.5-35B-A3B"
    },
    "alternate_models": [
      "deepseek-ai/DeepSeek-V4.1-Flash"
    ],
    "key_url": "https://cloud.siliconflow.cn/account/ak",
    "supports_models": true,
    "request_rules": [
      {
        "model_pattern": "^(?:qwen/qwen3\\.5-35b-a3b|deepseek-ai/deepseek-v4\\.1-flash)${'$'}",
        "parameters": {
          "enable_thinking": false
        },
        "omit": [],
        "omit_response_format": false
      }
    ]
  },
  {
    "id": "hunyuan",
    "label": "腾讯混元",
    "label_en": "Tencent Hunyuan",
    "base_url": "https://tokenhub.tencentmaas.com/v1",
    "models": {
      "minute": "hy3",
      "hour": "hy3",
      "day": "hy3"
    },
    "alternate_models": [
      "hy4-preview"
    ],
    "key_url": "https://console.cloud.tencent.com/tokenhub",
    "supports_models": true,
    "request_rules": [
      {
        "model_pattern": "^(?:hy3|hy4-preview)${'$'}",
        "parameters": {
          "reasoning_effort": "low",
          "max_tokens": 16384
        },
        "omit": [],
        "omit_response_format": true
      }
    ]
  },
  {
    "id": "qianfan",
    "label": "百度千帆",
    "label_en": "Baidu Qianfan",
    "base_url": "https://qianfan.baidubce.com/v2",
    "models": {
      "minute": "deepseek-v4.1-flash-1017",
      "hour": "deepseek-v4.1-flash-1017",
      "day": "deepseek-v4.1-flash-1017"
    },
    "alternate_models": [
      "ernie-5.1"
    ],
    "key_url": "https://console.bce.baidu.com/iam/#/iam/apikey/list",
    "supports_models": false,
    "request_rules": [
      {
        "model_pattern": "^deepseek-(?:flash|v4(?:[.-].*)?)${'$'}",
        "parameters": {
          "thinking": {
            "type": "disabled"
          }
        },
        "omit": [],
        "omit_response_format": false
      }
    ]
  },
  {
    "id": "stepfun",
    "label": "阶跃星辰",
    "label_en": "StepFun",
    "base_url": "https://api.stepfun.com/v1",
    "models": {
      "minute": "step-3.5-flash-2603",
      "hour": "step-3.5-flash-2603",
      "day": "step-3.5-flash-2603"
    },
    "alternate_models": [
      "step-3.7-flash"
    ],
    "key_url": "https://platform.stepfun.com/interface-key",
    "supports_models": true,
    "request_rules": [
      {
        "model_pattern": "^step-3\\.5-flash-2603${'$'}",
        "parameters": {
          "reasoning_effort": "low",
          "max_tokens": 16384
        },
        "omit": [],
        "omit_response_format": true
      }
    ]
  },
  {
    "id": "openrouter",
    "label": "OpenRouter",
    "label_en": "OpenRouter",
    "base_url": "https://openrouter.ai/api/v1",
    "models": {
      "minute": "deepseek/deepseek-v4.1-flash",
      "hour": "deepseek/deepseek-v4.1-flash",
      "day": "deepseek/deepseek-v4.1-flash"
    },
    "alternate_models": [
      "qwen/qwen3.5-35b-a3b"
    ],
    "key_url": "https://openrouter.ai/settings/keys",
    "supports_models": true,
    "request_rules": [
      {
        "model_pattern": "^deepseek/deepseek-(?:flash|v4(?:[.-].*)?)${'$'}",
        "parameters": {
          "thinking": {
            "type": "disabled"
          }
        },
        "omit": [],
        "omit_response_format": false
      }
    ]
  }
]
"""
