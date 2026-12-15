---
description: "OpenClacky model provider over the gateway's OpenAI and Bedrock Converse protocols."
kind: "package-reference"
---

# @qinglion/dsh-llm-openclacky

English | [中文](README.zh.md)

## Summary

The OpenClacky route lists its bundled chat models after an API key is configured. The built-in provider card links to the provider's API key page.

## Table of Contents

- [Protocols](#protocols)
- [Configuration](#configuration)
- [Model catalog](#model-catalog)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Protocols

The route selects a transport by model ID.

| Model prefix | Protocol | Transport |
|---|---|---|
| `abs-claude-*` | Bedrock Converse | `src/converse.ts` (`POST /model/<id>/converse-stream`) |
| `abs-gpt-*` | OpenAI Responses | `@deepseek-ai/dsh-llm-pi-ai` |
| everything else | OpenAI Chat Completions | `@deepseek-ai/dsh-llm-pi-ai` |

The split follows OpenClacky's own client: Claude aliases are served only over Converse, and `abs-gpt-*` rejects function tools on Chat Completions (`Function tools with reasoning_effort are not supported ... use /v1/responses`).

## Configuration

In Settings → Models, select **Get API key** on the built-in OpenClacky card to open the provider's [API key page](https://www.openclacky.com/llm_keys) in your browser. Select **Edit** to enter the key.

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

## Dev Note

Provider routing lives in `src/adapter.ts`. The Client entry in `src/client/index.ts` registers the API key shortcut.

## Model Experience

### OpenClacky models

#### What the model sees

The provider adds one selector group, `OpenClacky`, whose models are named as the gateway names them. Requests carry the harness attribution headers. A route with no stored key advertises no models, so the selector never lists a model every request would refuse. Across all three protocols, vision models receive the current batch of successful Word, spreadsheet, presentation and PDF render images, including on retries. After a subsequent assistant reply, later requests use read-only local attachment paths for these pages where available. This leaves uploads, other tool results and saved history unchanged.

#### Token effect

Selecting the provider adds no prompt text or tool schema. Input and output limits come from the chosen catalog entry. Reusing a page path avoids paying for the same image on later requests.

#### KV Cache effect

The adapter adds no provider-specific instruction to the shared prompt prefix. The first replacement can invalidate cache entries starting at the replaced page.

## Known Limitations and Deferred Work

- Converse thinking blocks are not replayed into later turns; visible text and tool history are.
- Only the streaming Converse endpoint is implemented; the non-streaming endpoint has no consumer.
