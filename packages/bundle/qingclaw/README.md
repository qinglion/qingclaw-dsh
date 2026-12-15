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

Local development and release verification use `https://qingclaw.com` for account authorization and `https://api.qingclaw.com` for inference. An unpackaged launch can set `QINGCLAW_PLATFORM_ORIGIN` and `QINGCLAW_INFERENCE_ORIGIN`. Packaged Desktop validates the deployment and origins in its manifest and applies them after reading the login shell. The account model provider reads the inference origin from the resulting launch environment snapshot.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The patch targets existing account, model, Web, notification, official-brand, and agent-preset row ids. It replaces only their complete configuration or enabled state, then inserts QingClaw-owned plugin rows. The default preset is `standard`, and QingClaw adds no preset of its own: its `preset-standard` override removes that declaration's persona row while keeping every other shipped plugin row, including the standard filesystem and document tools, so the deployment persona remains in effect instead of the upstream coding-agent persona. The account service retains DSH's browser authorization, local PKCE callback, credential storage, and account-model selection while QingClaw's Rails platform implements the compatible server protocol. Its `inferenceOrigin` release boundary deliberately remains on the Platform origin: generic account-token consumers therefore cannot release the 30-day device session to `api.qingclaw.com`. The provider exchanges the device credential at the signed-in website and sends the per-user gateway key to `/v1/chat/completions` in the Authorization header.

The QingClaw account plugin registers the `qingclaw-tools` search and fetch provider, which sends the short model JWT to the website's `/auth-api/v0/dsh/tools` routes. The distribution plugin keeps `web_search` in every Agent scope only while that provider is registered, so a preset never exposes a paid tool without the backend that bills it; the distribution selects `http` for anonymous `web_fetch`. Each successful call is charged by the website. The bundle also disables the DeepSeek session-log and active-plugin inventory contributors, so QingClaw chat requests omit the `dsh_session_log` and `dsh_plugin_packages` top-level fields. The bundle does not copy the Web roster. Later QingClaw business features can join this bundle as additional plugin rows without changing the DSH agent loop.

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

The standard, PTC, and Cordis presets offer anonymous `web_fetch` and add `web_search` and its guidance when the QingClaw retrieval provider is registered. PTC exposes these tools through `run_code`. The minimal preset has neither Web tool. Models on the QingClaw account use the website catalog. When an answer ends with open checklist items and the agent can call `todo_write`, QingClaw sends the list once for review. The model can update it with the work actually completed, leave unfinished items open, and finish the review without a second answer. When the user explicitly requests a full read, QingClaw reports gaps in the line ranges returned by direct `read` calls on Markdown and text files during this turn. The notice accompanies the next step. It cannot detect unopened files, truncated lines, same-length revisions or reads inside scripts, PTC and OCR. Line coverage alone cannot establish comprehension. For new direct calls, QingClaw maps `office_render`, `office_convert` and `office_recalculate` to `document_render`, `document_convert` and `document_recalculate` respectively. Each mapping requires the current tool to be declared and the old name to be absent. Existing approval checks still apply.

#### Token effect

A checklist review adds one instruction containing the current list to the conversation and needs a model request. Each model's catalog entry carries the gateway card's `max_output_tokens` and `context_window`, and the route's own cap stays at the plugin default, so one request's output is bounded by whichever of the two is smaller. Inference usage still depends on the selected model and request. At most six notices join existing requests per turn. Each lists up to three files and three gaps per file. Notices contain no document text and trigger no separate model call.

#### KV Cache effect

The QingClaw request prefix includes `web_search` whenever the retrieval provider is registered, so a missing provider or a different preset changes the tool catalog and its request prefix. Tool renames leave stored history intact. Reading notices append to the conversation and leave earlier messages intact.

### Conversation titles and mid-turn input

#### What the model sees

When the title service is available, ordinary conversations offer `rename_current_session` directly or through `run_code` in PTC mode. For an explicit request or a user naming rule, the model supplies only the title. The service normalizes and pins it as in the sidebar and returns the saved text. A manual rename blocks further renames in that turn until another user message arrives. Subagents and side conversations do not receive the tool. When the user steers a running task, the next step asks the model to address that input first and share any available result before calling more tools. The reminder cannot interrupt a running tool or guarantee a reply by a deadline. Queued requests still wait for the next turn.

#### Token effect

Renaming uses one title argument and a tool result containing the accepted title. A batch of mid-turn user messages adds one short instruction to the same request.

#### KV Cache effect

The tool prefix in ordinary conversations changes with title service availability. Steering reminders follow the new input and preserve the earlier prefix.

### Office text previews

#### What the model sees

After loading the `office` skill, the model can call `office_read` with an authorized DOCX, PPTX or XLSX path. One-based `start` and `end` select Word paragraphs including headers and footers, slides in presentation order with speaker notes, or worksheet rows with cell addresses, formulas and saved values. Excel defaults to the first visible worksheet and lists sheet names and visibility. Reading a hidden sheet requires its exact `sheet` name. Use `document_render` to inspect images and layout, and `document_recalculate` when saved values are missing or stale.

#### Token effect

Each preview returns at most 7,500 UTF-16 code units of text, including visual markers. A truncated range ends with `next`. Keep the input, sheet and end unchanged and use the returned start and offset to continue. The reader limits files to 20 MiB and selected XML to 8 MiB. Use the Office skill's Python environment for larger files.

#### KV Cache effect

Loading the skill adds a native tool declaration or a PTC binding on the next step, which can change the request prefix. Resuming a native session restores the reader if its saved tools include the current or legacy name for rendering, conversion or recalculation. Resumed PTC sessions must load the skill again. Reading a range appends a result without changing earlier messages.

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
