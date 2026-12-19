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

<a id="protocols"></a>
## Protocols

The route selects a transport by model ID.

| Model prefix | Protocol | Transport |
|---|---|---|
| `abs-claude-*` | Bedrock Converse | `src/converse.ts` (`POST /model/<id>/converse-stream`) |
| `abs-gpt-*` | OpenAI Responses | `@deepseek-ai/dsh-llm-pi-ai` |
| everything else | OpenAI Chat Completions | `@deepseek-ai/dsh-llm-pi-ai` |

The split follows OpenClacky's own client: Claude aliases are served only over Converse, and `abs-gpt-*` rejects function tools on Chat Completions (`Function tools with reasoning_effort are not supported ... use /v1/responses`).

<a id="configuration"></a>
## Configuration

In **Settings → Models → Add model provider**, choose **OpenClacky**. Select **Get API key** to open the provider's [API key page](https://www.openclacky.com/llm_keys), then enter the key and select **Apply**. OpenClacky appears in the Models list once you save a key or set `OPENCLACKY_API_KEY`.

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

<a id="model-catalog"></a>
## Model catalog

QingClaw bundles 21 choices from the [OpenClacky 1.5.31 chat preset](https://github.com/clacky-ai/openclacky/blob/4d86a237aa1d02e00a16fb5ba191596d93cf8828/lib/clacky/providers.rb#L28-L64). Update `src/catalog.ts` when the preset changes. The picker labels matching GPT names with `OC` or `ABS` to distinguish the two routes.

The provider accepts only the listed Claude, GPT and Gemini models. If a saved session uses a removed model, select a new one in the composer. The client rejects removed IDs locally before sending any request.

<a id="dev-note"></a>
## Dev Note

Provider routing lives in `src/adapter.ts`. The Client entry in `src/client/index.ts` registers the API key shortcut.

<a id="model-experience"></a>
## Model Experience

### OpenClacky models

#### What the model sees

The picker groups these models under `OpenClacky`. Requests carry the harness attribution headers. A route with no stored key advertises no models, so the selector never lists a model every request would refuse. Across all three protocols, vision models receive the current batch of successful Word, spreadsheet, presentation and PDF render images, including on retries. After a subsequent assistant reply, later requests use read-only local attachment paths for these pages where available. Ordinary Chat Completions and Responses vision requests that declare `read_image` apply the [same rule](../qingclaw-document-previews/README.md#model-experience) to recoverable temporary images. Initial reads, retries and explicit rereads include the image. Among tool results, Converse sends images only for paired document renders. It sends `read_image` results as text only. The projection preserves uploads and saved history.

#### Token effect

Selecting the provider adds no prompt text or tool schema. Input and output limits come from the chosen catalog entry. An attachment path costs text tokens and avoids repeated visual input. The context meter uses the selected Chat Completions or Responses route to estimate image tokens. Converse keeps the default estimate. These estimates do not change the usage reported by the gateway.

#### KV Cache effect

The adapter adds no provider-specific instruction to the shared prompt prefix. The first replacement can invalidate cache entries starting at that tool result.

## Known Limitations and Deferred Work
<a id="known-limitations-and-deferred-work"></a>

- Converse thinking blocks are not replayed into later turns; visible text and tool history are.
- Only the streaming Converse endpoint is implemented; the non-streaming endpoint has no consumer.
