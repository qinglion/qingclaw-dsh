---
description: "QingClaw distribution patch over the shared DSH Web application bundle."
kind: "package-bundle"
---

# @deepseek-ai/dsh-qingclaw-bundle

English | [中文](README.zh.md)

## Summary

This bundle is the QingClaw-owned distribution layer over the DSH Web application. It keeps upstream Web composition intact, routes account and model traffic to QingClaw-owned services, disables the upstream Platform notification and feedback controls, and replaces the official browser-brand row with the QingClaw brand plugin. Desktop and browser deployments can select the same layer.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Select this bundle after the DSH Web application bundle in a QingClaw profile. QingClaw Desktop embeds it in its profile bundle list, so users do not install or enable it separately. A Web deployment can add the same final layer to receive identical runtime branding and QingClaw account routing.

Production defaults to `https://qingclaw.com` for account authorization and `https://api.qingclaw.com` for inference. An unpackaged development launch may set `QINGCLAW_PLATFORM_ORIGIN` and `QINGCLAW_INFERENCE_ORIGIN`. Packaged Desktop does not trust those values from the user's login shell: the test packaging preset seals `https://beta.qingclaw.com` and `https://api.qingclaw.com` into its signed application manifest, while the production preset seals `https://qingclaw.com` and the same inference origin. Desktop validates the exact deployment/origin tuple before starting the Host and applies it after reading the login shell, so ambient variables cannot redirect a packaged account or model request.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The patch targets existing account, model, Web, notification, official-brand, and agent-preset row ids. It replaces only their complete configuration or enabled state, then inserts QingClaw-owned plugin rows. The default preset is `standard`, and QingClaw adds no preset of its own: its `preset-standard` override removes that declaration's persona row while keeping every other shipped plugin row, so the deployment persona remains in effect instead of the upstream coding-agent persona. The account service retains DSH's browser authorization, local PKCE callback, credential storage, and account-model selection while QingClaw's Rails platform implements the compatible server protocol. Its `inferenceOrigin` release boundary deliberately remains on the Platform origin: generic account-token consumers therefore cannot release the 30-day device session to `api.qingclaw.com`. The provider exchanges the device credential at the signed-in website and sends the per-user gateway key to `/v1/chat/completions` in the Authorization header.

The QingClaw account plugin registers the `qingclaw-tools` search and fetch provider, which sends the short model JWT to the website's `/auth-api/v0/dsh/tools` routes. The distribution plugin keeps `web_search` in every Agent scope only while that provider is registered, so a preset never exposes a paid tool without the backend that bills it; anonymous `web_fetch` through the `http` provider remains available as a fallback. Each successful call is charged by the website. The bundle also disables the DeepSeek session-log and active-plugin inventory contributors, so QingClaw chat requests omit the `dsh_session_log` and `dsh_plugin_packages` top-level fields. The bundle does not copy the Web roster. Later QingClaw business features can join this bundle as additional plugin rows without changing the DSH agent loop.

-----

<a id="further-exploration"></a>
## Further Exploration

- [QingClaw brand package](../../client/ui-brand-qingclaw/README.md) — owns the runtime brand occupants.
- [Web application bundle](../web-app/README.md) — owns the shared Web roster this layer overrides.
- [Profile bundles](../README.md) — explains ordered bundle layers.

-----

<a id="model-experience"></a>
## Model Experience

### QingClaw distribution layer

#### What the model sees

The standard, PTC, and Cordis presets expose `web_search` while the QingClaw retrieval provider is registered, plus `web_fetch`; the minimal preset has neither Web tool. The selected account provider sends its requests through the QingClaw inference origin, keeping authentication in the `Authorization` header, and receives the website’s model catalog.

When an assistant finishes its answer with items still open on the current checklist and can use `todo_write`, QingClaw sends the model that checklist once for review. The instruction asks the model to update the entire list from the work it actually completed and keep unfinished items open. When the review runs on its own, the agent can write the checklist and finish after the tool call without a second answer.

#### Token effect

A checklist review adds one instruction containing the current list to the conversation and needs a model request. Each model's catalog entry carries the gateway card's `max_output_tokens` and `context_window`, and the route's own cap stays at the plugin default, so one request's output is bounded by whichever of the two is smaller. Inference usage still depends on the selected model and request.

#### KV Cache effect

The QingClaw request prefix includes `web_search` whenever the retrieval provider is registered, so a missing provider or a different preset changes the tool catalog and its request prefix. The layer does not rewrite conversation messages.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- This bundle must follow the Web application layer because it targets a row declared there.
- The `preset-standard` override replaces the complete upstream declaration. Mirror upstream changes to that preset's plugin list in [presets/standard.patch.yml](presets/standard.patch.yml); the composition test fails when the ids, their order, or their configuration diverge.
- The inference gateway must authorize the desktop consumer group and account for usage on the OpenAI-compatible Chat Completions route.
- The route's output cap is a client-side default and catalog bound, not a security boundary. The gateway must reject or account for modified-client requests independently.
- The first release disables account notifications because QingClaw does not yet expose the optional notification endpoints.
- QingClaw users can open feedback from the sidebar footer. The [distribution patch](cordis.patch.yml) turns off registration of the upstream `/feedback` command and disables its browser controls. This removes the entry from the composer’s `/` and `+` menus while keeping the host feedback services available.
- The website bills successful searches and fetches per call, cloud OCR per page and audio transcription per second. [Document reading](../../llm/llm-qingclaw-account/README.md#document-and-audio-tools) defaults to local extraction and automatic cloud OCR for unread pages. Anonymous local HTTP fetch stays available when the paid provider is not registered.
- QingClaw 1.0 local-data migration and the existing free and paid skill catalog are deliberately outside the first QingClaw 2.0 slice.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep QingClaw-specific plugin rows in this layer. Avoid copying the full upstream Web patch, because a copied roster would turn routine upstream additions into merge work.

</details>
