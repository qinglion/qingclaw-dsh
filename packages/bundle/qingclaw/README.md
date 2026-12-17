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

The [Desktop launch overlay](desktop.patch.yml) sets `minVisibleMs` to zero. The splash fades as soon as the workspace replaces the loading screen or a startup error appears. Web deployments keep the default minimum display time.

Local development and release verification use `https://qingclaw.com` for account authorization and `https://api.qingclaw.com` for inference. An unpackaged launch can set `QINGCLAW_PLATFORM_ORIGIN` and `QINGCLAW_INFERENCE_ORIGIN`. Packaged Desktop validates the deployment and origins in its manifest and applies them after reading the login shell. The account model provider reads the inference origin from the resulting launch environment snapshot.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The patch targets existing account, model, Web, notification, official-brand, and agent-preset row ids. It replaces only their complete configuration or enabled state, then inserts QingClaw-owned plugin rows. QingClaw uses the upstream `standard` preset by default. Its `preset-standard` override omits the upstream persona so the deployment persona stays active. It sets `wordPreviewDpi` on `tool-document` so Word previews default to 96 DPI. All other plugin settings and the plugin order match upstream.

Chat uses QingClaw’s identity with the Web tools and compaction provided by the upstream chat preset. Use standard mode for workspace edits, media generation and retrieval, document parsing, audio transcription, or renaming the session. Chat hides those QingClaw tools. General settings accepts a DeepSeek export ZIP. The importer runs without access to the QingClaw account service. Use the QingClaw 1.0 migration plugin for local conversations from that version.

The account service retains DSH's browser authorization, local PKCE callback, credential storage, and account-model selection while QingClaw's Rails platform implements the compatible server protocol. Its `inferenceOrigin` stays on the Platform origin. This prevents generic account-token consumers from releasing the 30-day device session to `api.qingclaw.com`. The provider exchanges the device credential at the signed-in website and sends the per-user gateway key to `/v1/chat/completions` in the Authorization header.

The QingClaw account plugin registers the `qingclaw-tools` search and fetch provider, which sends the short model JWT to the website's `/auth-api/v0/dsh/tools` routes. The distribution plugin keeps `web_search` in every Agent scope only while that provider is registered, so a preset never exposes a paid tool without the backend that bills it; the distribution selects `http` for anonymous `web_fetch`. Each successful call is charged by the website. The bundle also disables the DeepSeek session-log and active-plugin inventory contributors, so QingClaw chat requests omit the `dsh_session_log` and `dsh_plugin_packages` top-level fields. The bundle does not copy the Web roster. Later QingClaw business features can join this bundle as additional plugin rows without changing the DSH agent loop.

During a migration turn, Bash and PowerShell calls in that turn require approval. Outside that turn, recognizable shell references to `.clacky`, local image generation on port 7070 or application session, state and cache paths also require approval. The same path check covers direct writes, edits and patch destinations in those data directories. Existing denials and approval decisions take precedence. An unavailable approval channel blocks these calls. This check matches literal paths and commands. It cannot inspect arbitrary scripts, aliases or dynamically constructed paths.

A foreground script can fail even when the command reports success. The original tool result remains intact. The check sees only the available output, so an empty file created without diagnostics can go undetected.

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

### Task scope and 1.0 migration

#### What the model sees

In ordinary standard chats the model checks available information first. If the user still needs to make a choice that materially changes the result, time or cost, the guidance calls for one focused question before expensive actions. A clear request can proceed. The model should batch ordinary Word formatting with the Office runtime. For tracked changes, author attribution, comparison or clean copies it should prefer an available revision tool and offer the Word revision plugin as an option if needed. Installation and payment stay with the user. An explicit request to import old conversations or move a chat between workspaces adds guidance on the 1.0 conversation import plugin, verifying dependencies and preparing a short handoff for a new chat. If a direct foreground script returns a nonzero exit code or reports a recognizable HTTP, Python or Ruby error, the model receives a reminder to verify receipts and files before claiming success or repeating an operation.

#### Token effect

The scope and Word guidance add fixed text to the standard prompt. Migration instructions and script notices join existing requests. Asking the user pauses the tool and the answer enters a subsequent model step.

#### KV Cache effect

The standard prompt changes the shared prefix. Migration and script notices append to the conversation without rewriting earlier messages.

### Conversation titles and mid-turn input

#### What the model sees

When the title service is available, ordinary conversations offer `rename_current_session` directly or through `run_code` in PTC mode. For an explicit request or a user naming rule, the model supplies only the title. The service normalizes and pins it as in the sidebar and returns the saved text. A manual rename blocks further renames in that turn until another user message arrives. Subagents and side conversations do not receive the tool. When the user steers a running task, the next step asks the model to address that input first and share any available result before calling more tools. The reminder cannot interrupt a running tool or guarantee a reply by a deadline. Queued requests still wait for the next turn.

#### Token effect

Renaming uses one title argument and a tool result containing the accepted title. A batch of mid-turn user messages adds one short instruction to the same request.

#### KV Cache effect

The tool prefix in ordinary conversations changes with title service availability. Steering reminders follow the new input and preserve the earlier prefix.

### Office text previews

#### What the model sees

After loading the `office` skill, the model can call `office_read` with an authorized DOCX, PPTX or XLSX path. One-based `start` and `end` select Word paragraphs including headers and footers, slides in presentation order with speaker notes, or worksheet rows with cell addresses, formulas and saved values. Excel defaults to the first visible worksheet and lists sheet names and visibility. Reading a hidden sheet requires its exact `sheet` name. Use `document_render` to inspect images and layout, and `document_recalculate` when saved values are missing or stale. For simple Word edits, check the text or XML. After layout changes, check affected pages in batches, including the last page for signatures. For a full review, cover every page of the final version. Report the pages seen and recheck only affected pages after fixes. The model receives guidance to honor requests to skip visual checks and stop after two automatic correction passes. The tool does not enforce either rule. Only a direct `word_layout_review` call starts a review. Supply a DOCX, DOC or ODT path in `input` and one to four distinct one-based page numbers in `pages`. Review requires a vision model, access to `subagent` and `document_render`, and a `spawn` provider that supports an independent session with its own model settings. To disable review separately, deny `word_layout_review` by name. For ordinary DOCX formatting, use `word_format` with `input` and a new workspace `output`. Apply up to 32 ordered `rules` and optional `marginsMm` in one local operation. Paragraph numbers match the body range of `office_read`, including tables. Without a range or explicit `styleId`, a rule covers the whole body. Later rules change only the properties they specify. Font, point size, bold, alignment, line spacing, paragraph spacing and first-line indent are supported. Section margins use millimeters. Headers, footers and the source file are preserved. The result reports the new file and target counts. Visually check affected pages separately. Use a revision tool for tracked edits and comparisons. Signed, protected or revision-bearing files require a separate editable copy.

#### Token effect

Each `office_read` call returns at most 7,500 UTF-16 code units of text, including visual markers. A truncated range ends with `next`. Keep the input, sheet and end unchanged and use the returned start and offset to continue. The reader limits files to 20 MiB and selected XML to 8 MiB. Use the Office skill's Python environment for larger files. Each `word_layout_review` call requests 96 DPI previews through `document_render` under its usual approval rules. A missing image or a model switch during rendering stops the review. For greater detail, call `document_render` directly with a higher `dpi`, up to 600. Each new review incurs a separate metered request to the current model. The child session has its own runtime context and no tools. The parent sends review instructions, page numbers and images. It omits the source path and its conversation history. The parent receives the renderer's text and page-specific observations. The child can generate at most 1,024 tokens, subject to lower agent or model limits. Rendering and review share a 90-second timeout. If the review fails to finish, retry with fewer pages or inspect them directly.

#### KV Cache effect

Loading the skill adds native tool declarations or PTC bindings on the next step, which can change the request prefix. Resuming a native session restores the reader if the saved tools include `office_read` or a current or legacy name for rendering, conversion or recalculation. Resumed PTC sessions must load the skill again. A read or review appends text without changing earlier messages. QingClaw keeps the last successful review for each agent in memory for two minutes. Every call checks permissions and renders the pages again. If the provider, model, reasoning effort and complete render result match, the agent can reuse the report and skip the extra model request. Set `fresh` to `true` to request another assessment.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- This bundle must follow the Web application layer because it targets a row declared there.
- The `preset-standard` override replaces the complete upstream declaration. Mirror upstream changes to that preset's plugin list in [presets/standard.patch.yml](presets/standard.patch.yml); the composition test fails when the ids, their order, or their configuration diverge.
- The inference gateway must authorize the desktop consumer group and account for usage on the OpenAI-compatible Chat Completions route.
- The route's output cap is a client-side default and catalog bound, not a security boundary. The gateway must reject or account for modified-client requests independently.
- The first release disables account notifications because QingClaw does not yet expose the optional notification endpoints.
- QingClaw users can open feedback from the sidebar footer. The [distribution patch](cordis.patch.yml) turns off registration of the upstream `/feedback` command and disables its browser controls. This removes the entry from the composer’s `/` and `+` menus while keeping the host feedback services available.
- The website bills successful searches and fetches per call, cloud OCR per page and audio transcription per second. [Document reading](../../llm/llm-qingclaw-account/README.md#document-and-audio-tools) defaults to local extraction and automatic cloud OCR for unread pages. Anonymous local HTTP fetch stays available when the paid provider is not registered.
- The separate 1.0 conversation import plugin owns the import. The bundle does not transfer files or credentials, change the active workspace or start a new chat automatically.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep QingClaw-specific plugin rows in this layer. Avoid copying the full upstream Web patch, because a copied roster would turn routine upstream additions into merge work.

</details>
