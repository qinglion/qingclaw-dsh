---
description: "OpenClacky model provider over the gateway's OpenAI and Bedrock Converse protocols."
kind: "package-reference"
---

# @qinglion/dsh-llm-openclacky

[中文](README.zh.md) | English

## Overview

Registers one provider route, `openclacky`, that serves every chat model OpenClacky's `GET /models` returns. One gateway speaks three wire protocols, so the route dispatches per model instead of exposing three providers:

| Model prefix | Protocol | Transport |
|---|---|---|
| `abs-claude-*` | Bedrock Converse | `src/converse.ts` (`POST /model/<id>/converse-stream`) |
| `abs-gpt-*` | OpenAI Responses | `@deepseek-ai/dsh-llm-pi-ai` |
| everything else | OpenAI Chat Completions | `@deepseek-ai/dsh-llm-pi-ai` |

The split follows OpenClacky's own client: Claude aliases are served only over Converse, and `abs-gpt-*` rejects function tools on Chat Completions (`Function tools with reasoning_effort are not supported ... use /v1/responses`).

## Configuration

In Settings → Models, the built-in OpenClacky card lets you edit the API key and select **Top up** to open the provider's [credit dashboard](https://www.openclacky.com/llm_keys) in your browser. You can open it before entering a key.

| Field | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | `OPENCLACKY_API_KEY` | Credential reference resolved per request; one key serves the whole catalog |
| `baseURL` | `https://api.openclacky.com` | Gateway origin (no `/v1` prefix) |
| `timeoutMs` | `300000` | Total budget for one Converse request |

```yaml
- id: llm-openclacky
  name: '@qinglion/dsh-llm-openclacky'
  config:
    apiKeyEnv: OPENCLACKY_API_KEY
```

## Model catalog

`src/catalog.ts` lists all 30 models with protocol, context window, output cap, and input modalities. The gateway exposes no per-model metadata, so those limits come from the upstream model cards; correct them in that file.

## Model Experience

The provider adds one selector group, `OpenClacky`, whose models are named as the gateway names them. Requests carry the harness attribution headers. A route with no stored key advertises no models, so the selector never lists a model every request would refuse.

## Known Limitations and Deferred Work

- Converse thinking blocks are not replayed into later turns; visible text and tool history are.
- Only the streaming Converse endpoint is implemented; the non-streaming endpoint has no consumer.
