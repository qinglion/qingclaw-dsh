---
description: "通过网关的 OpenAI 与 Bedrock Converse 协议接入 OpenClacky 模型。"
kind: "package-reference"
---

# @qinglion/dsh-llm-openclacky

[English](README.md) | 中文

## 概述

配置 API 密钥后，OpenClacky 路由会列出内置的聊天模型。点击「获取 API Key」可打开供应商的密钥页面。

## 目录

- [协议](#protocols)
- [配置](#configuration)
- [模型目录](#model-catalog)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="protocols"></a>
## 协议

这条路由按模型 ID 选择传输协议。

| 模型前缀 | 协议 | 传输实现 |
|---|---|---|
| `abs-claude-*` | Bedrock Converse | `src/converse.ts`（`POST /model/<id>/converse-stream`） |
| `abs-gpt-*` | OpenAI Responses | `@deepseek-ai/dsh-llm-pi-ai` |
| 其余 | OpenAI Chat Completions | `@deepseek-ai/dsh-llm-pi-ai` |

分流规则与 OpenClacky 自己的客户端一致：Claude 别名只走 Converse；`abs-gpt-*` 在 Chat Completions 上会拒绝带工具的请求（`Function tools with reasoning_effort are not supported ... use /v1/responses`）。

<a id="configuration"></a>
## 配置

在「设置 → 模型 → 添加模型提供商」中选择 OpenClacky。点击「获取 API Key」打开供应商的[密钥页面](https://www.openclacky.com/llm_keys)，填入密钥后点击「保存」。保存密钥或设置 `OPENCLACKY_API_KEY` 环境变量后，OpenClacky 会显示在模型列表中。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `apiKeyEnv` | `OPENCLACKY_API_KEY` | 每次请求解析的凭据引用；一把 key 覆盖整个目录 |
| `baseURL` | `https://api.openclacky.com` | 网关地址（无 `/v1` 前缀） |
| `timeoutMs` | `300000` | 单次 Converse 请求的总预算 |

```yaml
- id: llm-openclacky
  name: '@qinglion/dsh-llm-openclacky'
  config:
    apiKeyEnv: OPENCLACKY_API_KEY
```

<a id="model-catalog"></a>
## 模型目录

青狮从 [OpenClacky 1.5.31 的聊天模型预设](https://github.com/clacky-ai/openclacky/blob/4d86a237aa1d02e00a16fb5ba191596d93cf8828/lib/clacky/providers.rb#L28-L64)中选取了 22 个选项。上游预设变化时，需手动更新 `src/catalog.ts`。同名 GPT 模型用 `OC` 和 `ABS` 区分通道。

选择器隐藏了 DeepSeek、Kimi、GLM 和上游已移除的选项。选择 `Auto` 时，OpenClacky 仍可能调用 DeepSeek。旧会话保留原模型 ID，能否继续使用取决于网关是否仍支持该 ID。

<a id="dev-note"></a>
## 开发备注

提供商路由在 `src/adapter.ts` 中实现。Client 入口 `src/client/index.ts` 注册获取 API 密钥的入口。

<a id="model-experience"></a>
## 模型体验

### OpenClacky 模型

#### 模型看到什么

模型选择器将这些模型归入 OpenClacky 分组。请求携带 Harness 归属请求头，未配置密钥时列表为空。三种协议的视觉模型都会收到当前批次成功渲染的 Word、表格、演示文稿和 PDF 页面，重试时也会保留。助手做出后续回复后，若有可用的本地只读附件路径，后续请求就用路径替代这些图片。Chat Completions 和 Responses 的普通视觉请求若声明了 `read_image`，也会按[同一规则](../qingclaw-document-previews/README.zh.md#model-experience)处理可回读的临时图片。首次读取、重试和主动重读时仍会发送图片。在工具结果中，Converse 仅对已配对的文档渲染结果发送图片，`read_image` 结果只发送文本。此处理保留用户上传的图片和已保存的历史。

#### Token 影响

选择这条路由不会增加提示文本或工具声明。输入与输出上限取自所选模型的目录条目。后续请求用路径替代图片，可减少重复提交同一张图片的视觉 token。上下文用量表按所选的 Chat Completions 或 Responses 路由估算图片 token。Converse 沿用默认估算。估算不改变网关上报的用量。

#### KV Cache 影响

适配器不会在共享提示前缀中增加供应商专属指令。首次替换图片时，从该工具结果开始的缓存可能失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- Converse 的思考块不回放进后续轮次；可见文本和工具历史正常回放。
- 只实现流式 Converse；非流式端点暂无消费者。
