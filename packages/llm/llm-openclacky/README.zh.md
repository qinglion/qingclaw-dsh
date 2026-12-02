---
description: "通过网关的 OpenAI 与 Bedrock Converse 协议接入 OpenClacky 模型。"
kind: "package-reference"
---

# @qinglion/dsh-llm-openclacky

[English](README.md) | 中文

## 概述

注册一条提供商路由 `openclacky`，覆盖 OpenClacky `GET /models` 返回的全部聊天模型。同一网关讲三种协议，所以按模型分发，而不是暴露三个提供商：

| 模型前缀 | 协议 | 传输实现 |
|---|---|---|
| `abs-claude-*` | Bedrock Converse | `src/converse.ts`（`POST /model/<id>/converse-stream`） |
| `abs-gpt-*` | OpenAI Responses | `@deepseek-ai/dsh-llm-pi-ai` |
| 其余 | OpenAI Chat Completions | `@deepseek-ai/dsh-llm-pi-ai` |

分流规则与 OpenClacky 自己的客户端一致：Claude 别名只走 Converse；`abs-gpt-*` 在 Chat Completions 上会拒绝带工具的请求（`Function tools with reasoning_effort are not supported ... use /v1/responses`）。

## 配置

在「设置 → 模型」的内置 OpenClacky 卡片中可以编辑 API 密钥。点击「充值」会在浏览器打开供应商的[额度管理页](https://www.openclacky.com/llm_keys)，尚未填写密钥时也可使用。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `apiKeyEnv` | `OPENCLACKY_API_KEY` | 每次请求解析的凭据引用；一把 key 覆盖整个目录 |
| `baseURL` | `https://api.openclacky.com` | 网关地址（无 `/v1` 前缀） |
| `timeoutMs` | `300000` | 单次 Converse 请求的总预算 |

## 模型目录

`src/catalog.ts` 列出 30 个模型及其协议、上下文窗口、输出上限和输入类型。网关不提供单模型元数据，这些上限来自上游模型卡；需要时直接改该文件。

## 已知限制与后续工作

- Converse 的思考块不回放进后续轮次；可见文本和工具历史正常回放。
- 只实现流式 Converse；非流式端点暂无消费者。
