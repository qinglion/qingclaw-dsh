---
description: "QingClaw distribution patch over the shared DSH Web application bundle."
kind: "package-bundle"
---

# @deepseek-ai/dsh-qingclaw-bundle

English | [中文](README.zh.md)

## Summary

This bundle is the QingClaw-owned distribution layer over the DSH Web application. It keeps upstream Web composition intact, routes account and model traffic to QingClaw-owned services, disables upstream Platform notifications, and replaces the official browser-brand row with the QingClaw brand plugin. Desktop and browser deployments can select the same layer.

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

The [Desktop launch overlay](desktop.patch.yml) sets `minVisibleMs` to zero. The splash fades as soon as the workspace replaces the loading screen or a startup error appears. Web deployments keep the default minimum display time. The bundle sets [OCR diagnostics](../../llm/llm-qingclaw-account/README.md#document-and-audio-tools) before applying user preferences so that a saved opt-out survives an upgrade.

Local development and release verification use `https://qingclaw.com` for account authorization and `https://api.qingclaw.com` for inference. An unpackaged launch can set `QINGCLAW_PLATFORM_ORIGIN` and `QINGCLAW_INFERENCE_ORIGIN`. Packaged Desktop validates the deployment and origins in its manifest and applies them after reading the login shell. The account model provider reads the inference origin from the resulting launch environment snapshot.

By default, QingClaw shows work steps in Standard mode. The model’s progress updates appear between groups of tool calls. When a turn finishes normally, the process folds and the final answer stays visible. Select the elapsed time to review the updates and tool groups. Saved display preferences take precedence.

In a primary QingClaw account chat the client can ask the same model once to finish an answer. If the response ended inside a tool call or contained no usable text, the client requests a short handoff based on confirmed work. This automatic request cannot execute tools. Cancellation, queued input, a model or account change, an unavailable balance, or at most 5% of the account allowance remaining prevents the extra request. When the gateway reduces the output allowance, the next ordinary tool step gets a concise delivery reminder and the client skips both the automatic follow-up and any additional checklist review.

When more work is needed, the latest pause card confirms that progress was saved and offers the available actions. After checking the available balance, **Continue** or **Use remaining credits** resumes that task under the ordinary tool approval rules. The client can shorten older successful lookups locally, keeping the most recent tool group, instructions, operation records and original transcript. The distribution option `continuationExcerptChars` sets the number of Unicode code points kept at each end of a shortened result (default 512). Local shortening uses no model. Automatic answers, deliberate continuation and any regular model summaries are metered. Checking the balance or topping up alone never restarts the task. If all remaining credits are reserved, wait for settlement and check again.

### Reading and checking Office documents

Use `read` on an authorized DOCX or DOC path without loading a skill. QingClaw prepares Markdown locally, converting legacy DOC files to temporary DOCX copies first. It previews up to eight available Word attachments per message and parses the rest on demand. It also reopens Word outputs from successful `word_format` and `document_convert` calls when the output path is known. The preview notice gives the source path and text and picture counts. To verify the text, call `read` on the final file, including files created by scripts.

For recognized Word requests, QingClaw blocks DOC and DOCX page rendering, visual review and conversion to PDF by default. A request to export PDF enables conversion independently of a request for a page preview, which enables rendering and visual review. Embedded pictures remain accessible separately. This check covers only those tools and can miss short instructions that depend on earlier messages.

Use `offset` and `limit` to page through paragraphs, tables, headers, footers, footnotes and endnotes. Match each note to the reference in the body by its identifier. Body paragraphs carry identifiers such as `[P1]`. A marker such as `[IMG-001]` gives only a picture’s position. To inspect pictures, pass one-based numbers in `images` on the same path and omit the line range. The default returns local OCR text. Set `visual: true` to send selected pictures to a vision model. When the document has section properties, header and footer parts without a section reference retain their text under a label containing 未引用.

For likely scans or recognized requests for a full review, reading from line one can start a batch of OCR. QingClaw skips automatic OCR when it detects a formatting-only request or instructions to skip pictures. Within a turn, QingClaw tracks returned lines by file version and counts pictures with returned text or pixels, those needing review and those still pending. If a full review leaves gaps, QingClaw sends at most one reminder before the turn ends. Read remaining batches by line or picture number and report any unverifiable content. Coverage alone cannot establish that the model verified the content.

Load the `office` skill to use `office_read` for PPTX and XLSX. One-based `start` and `end` select slides in presentation order with speaker notes or worksheet rows with cell addresses, formulas and saved values. Older sessions calling `office_read` on DOCX or DOC share the same preview and still select paragraphs including headers and footers. Excel defaults to the first visible worksheet and lists sheet names and visibility. Reading a hidden sheet requires its exact `sheet` name. Use `document_render` to inspect images and layout, and `document_recalculate` when saved values are missing or stale.

To format DOCX or DOC, call `word_format` with the source in `input` and a new workspace DOCX in `output`. Apply up to 32 ordered `rules` and optional `marginsMm` in one local operation. Select body paragraphs by identifiers such as `[P1]`, including paragraphs in tables. Preview line numbers apply only to reading. Without a range or explicit `styleId`, a rule covers the whole body. Later rules change only the properties they specify. Font, point size, bold, alignment, line spacing, paragraph spacing and first-line indent are supported. Section margins use millimeters. Headers, footers and the source file are preserved. The result reports the new file and target counts. Consult the `office` guide `docx.md` for optional structural checks. Use a revision tool for tracked edits and comparisons. Files with signatures, macros, protection or tracked changes require a separate editable copy.

Only a direct `word_layout_review` call starts a review. Supply a DOCX, DOC or ODT path in `input` and one to four distinct one-based page numbers in `pages`. Review requires a vision model, access to `subagent` and `document_render`, and a `spawn` provider that supports an independent session with its own model settings. To disable review separately, deny `word_layout_review` by name.

Each `office_read` call returns at most 7,500 UTF-16 code units of text, including visual markers. A truncated range ends with `next`. Keep the input, sheet and end unchanged and use the returned start and offset to continue. PPTX and XLSX have a 20 MiB file limit and an 8 MiB limit on selected XML. Use the Office skill's Python environment for larger files.

Each `word_layout_review` call requests 96 DPI previews through `document_render` under its usual approval rules. A missing image or a model switch during rendering stops the review. For greater detail, call `document_render` directly with a higher `dpi`, up to 600. Each new review incurs a separate metered request to the current model. The child session has its own runtime context and no tools. The parent sends review instructions, page numbers and images. It omits the source path and its conversation history. The parent receives the renderer's text and page-specific observations. The child can generate at most 1,024 tokens, subject to lower agent or model limits. Rendering and review share a 90-second timeout. If the review fails to finish, retry with fewer pages or inspect them directly.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The patch targets existing account, model, Web, notification, official-brand, and agent-preset row ids. It replaces only their complete configuration or enabled state, then inserts QingClaw-owned plugin rows. QingClaw uses the upstream `standard` preset by default. Its `preset-standard` override omits the upstream persona so the deployment persona stays active. It enables `documentPreviews` on `tool-fs` and sets `wordPreviewDpi` on `tool-document` for 96 DPI Word layout previews. All other plugin settings and the plugin order match upstream.

Chat uses QingClaw’s identity with the Web tools and compaction provided by the upstream chat preset. Use standard mode for workspace edits, media model discovery, generation and retrieval, document parsing, audio transcription, or renaming the session. The native Chat registry allows only `web_search` and `web_fetch`, including when plugins add tools later. Search also requires the QingClaw search provider. Saved presets that still load `qingclaw-chat-tools` keep their previous restrictions. General settings accepts a DeepSeek export ZIP. The importer runs without access to the QingClaw account service. Use the QingClaw 1.0 migration plugin for local conversations from that version.

The account service retains DSH's browser authorization, local PKCE callback, credential storage, and account-model selection while QingClaw's Rails platform implements the compatible server protocol. Its `inferenceOrigin` stays on the Platform origin. This prevents generic account-token consumers from releasing the 30-day device session to `api.qingclaw.com`. The provider exchanges the device credential at the signed-in website and sends the per-user gateway key to `/v1/chat/completions` in the Authorization header.

The QingClaw account plugin registers the `qingclaw-tools` search and fetch provider, which sends the short model JWT to the website's `/auth-api/v0/dsh/tools` routes. The distribution plugin keeps `web_search` in every Agent scope only while that provider is registered, so a preset never exposes a paid tool without the backend that bills it; the distribution selects `http` for anonymous `web_fetch`. Each successful call is charged by the website. The bundle also disables the DeepSeek session-log and active-plugin inventory contributors, so QingClaw chat requests omit the `dsh_session_log` and `dsh_plugin_packages` top-level fields. The bundle does not copy the Web roster. Later QingClaw business features can join this bundle as additional plugin rows without changing the DSH agent loop.

In primary conversations, QingClaw checks explicit context or round exhaustion claims in `update_goal` block requests. If the active goal has rounds left and the token meter shows room, the call fails with current counts. The model can continue or report a concrete obstacle. This wording check can miss paraphrases. Missing measurements and limit handling stay with DSH.

Bash and PowerShell calls require approval during a migration and when the user resumes that work. Outside migration tasks, recognizable shell references to `.clacky`, local image generation on port 7070 or application session, state and cache paths also require approval. The same path check covers direct writes, edits and patch destinations in those data directories. Existing denials and approval decisions take precedence. An unavailable approval channel blocks these calls. This check matches literal paths and commands. It cannot inspect arbitrary scripts, aliases or dynamically constructed paths.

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

The standard, PTC, and Cordis presets offer anonymous `web_fetch` and add `web_search` and its guidance when the QingClaw retrieval provider is registered. PTC exposes these tools through `run_code`. The minimal preset has neither Web tool. Models on the QingClaw account use the website catalog. When an answer ends with open checklist items and the agent can call `todo_write`, QingClaw sends the list once for review. The model can update it with the work actually completed, leave unfinished items open, and finish the review without a second answer. When the user explicitly requests a full read, QingClaw reports gaps in the line ranges returned by direct `read` calls on Markdown and text files during this turn. The notice accompanies the next step. It cannot detect unopened files, truncated lines, same-length revisions or reads inside scripts, PTC and OCR. Line coverage alone cannot establish comprehension. For new direct calls, QingClaw maps `office_render`, `office_convert` and `office_recalculate` to `document_render`, `document_convert` and `document_recalculate` respectively. Each mapping requires the current tool to be declared and the old name to be absent. Existing approval checks still apply. In primary conversations with `skill`, runtime guidance asks the model to check current declarations and the skill catalog even with a custom persona. If the catalog lists `office`, the model should load it before conversion, rendering, recalculation or Word layout work. An unknown direct tool call, a recognizable missing command or an unresolved Office lookup in Bash or PowerShell prompts another check. Shell detection covers only the first simple command of a foreground call. It can miss nested commands and misread redirected output. QingClaw leaves shell commands, results, user skills and memory intact.

#### Token effect

A checklist review adds one instruction containing the current list to the conversation and needs a model request. Each model's catalog entry carries the gateway card's `max_output_tokens` and `context_window`, and the route's own cap stays at the plugin default, so one request's output is bounded by whichever of the two is smaller. Inference usage still depends on the selected model and request. At most six notices join existing requests per turn. Each lists up to three files and three gaps per file. Notices contain no document text and trigger no separate model call. Tool guidance adds a fixed runtime context. Each turn can add one general reminder and one Office reminder to existing requests. Neither quotes shell input or output.

#### KV Cache effect

The QingClaw request prefix includes `web_search` whenever the retrieval provider is registered, so a missing provider or a different preset changes the tool catalog and its request prefix. Tool renames leave stored history intact. Reading notices append to the conversation and leave earlier messages intact. Tool guidance and reminders append without rewriting the earlier prefix.

### Task scope and 1.0 migration

#### What the model sees

In ordinary standard chats the model checks available information first. If the user still needs to make a choice that materially changes the result, time or cost, the guidance calls for one focused question before expensive actions. A clear request can proceed. For long tasks with multiple steps, the prompt asks the model to state its first action and give short updates in the user’s language when it makes progress, encounters a blocker or changes approach. Each update shares a reply with the next tool call and distinguishes confirmed findings from planned work. Users can request just the result. The model should batch ordinary Word formatting with the Office runtime. For tracked changes, author attribution, comparison or clean copies it should prefer an available revision tool and offer the Word revision plugin as an option if needed. Installation and payment stay with the user. An explicit request to import old conversations or move a chat between workspaces adds guidance on the 1.0 conversation import plugin, verifying dependencies and preparing a short handoff for a new chat. If a direct foreground script returns a nonzero exit code or reports a recognizable HTTP, Python or Ruby error, the model receives a reminder to verify receipts and files before claiming success or repeating an operation.

#### Token effect

The scope, progress and Word guidance add fixed text to the standard prompt. Updates use output tokens in ordinary replies. QingClaw makes no separate request for them. Migration instructions and script notices join existing requests. Asking the user pauses the tool and the answer enters a subsequent model step.

#### KV Cache effect

The standard prompt changes the shared prefix. Migration and script notices append to the conversation without rewriting earlier messages.

### Conversation titles and mid-turn input

#### What the model sees

When the title service is available, ordinary conversations offer `rename_current_session` directly or through `run_code` in PTC mode. For an explicit request or a user naming rule, the model supplies only the title. The service normalizes and pins it as in the sidebar and returns the saved text. A manual rename blocks further renames in that turn until another user message arrives. Subagents and side conversations do not receive the tool. When the user steers a running task, the next step asks the model to address that input first and share any available result before calling more tools. The reminder cannot interrupt a running tool or guarantee a reply by a deadline. Queued requests still wait for the next turn.

#### Token effect

QingClaw derives the initial title locally from the first user message for both QingClaw accounts and third-party models. The title requires no extra model request and leaves the original message intact. Renaming uses one title argument and a tool result containing the accepted title. A batch of mid-turn user messages adds one short instruction to the same request.

#### KV Cache effect

The tool prefix in ordinary conversations changes with title service availability. Steering reminders follow the new input and preserve the earlier prefix.

### Office text previews

#### What the model sees

Use `read` on an authorized DOCX or DOC path without loading a skill. QingClaw prepares Markdown locally, converting legacy DOC files to temporary DOCX copies first. It previews up to eight available Word attachments per message and parses the rest on demand. It also reopens Word outputs from successful `word_format` and `document_convert` calls when the output path is known. The preview notice gives the source path and text and picture counts. To verify the text, call `read` on the final file, including files created by scripts. Use `word_format` for ordinary formatting. Check the final text and structure without automatically rendering pages.

#### Token effect

Word text follows the line and byte limits of `read`. Each batch can run OCR on up to eight pictures or send up to four pictures to the model. Identical pictures can reuse OCR results. Picture inputs consume model context. For an explicit visual inspection, `word_layout_review` handles up to four pages at a time and can incur an additional model charge.

#### KV Cache effect

Loading the skill adds native tool declarations or PTC bindings on the next step, which can change the request prefix. Resuming a native session restores the reader if the saved tools include `office_read` or a current or legacy name for rendering, conversion or recalculation. Resumed PTC sessions must load the skill again. Reads and reviews append results and preserve earlier messages. Within a session, QingClaw caches previews by source path and version and OCR by picture content. Read the source again after it changes. QingClaw keeps the last successful review for each agent in memory for two minutes. Every call checks permissions and renders the pages again. If the provider, model, reasoning effort and complete render result match, the agent can reuse the report and skip the extra model request. Set `fresh` to `true` to request another assessment.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Word previews read DOCX parts on demand without a 20 MiB limit on the whole file. XML and individual pictures still have size limits. DOC conversion requires a local converter and temporary storage. Formatting needs memory for the complete output file.
- This bundle must follow the Web application layer because it targets a row declared there.
- The `preset-standard` override replaces the complete upstream declaration. Mirror upstream changes to that preset's plugin list in [presets/standard.patch.yml](presets/standard.patch.yml); the composition test fails when the ids, their order, or their configuration diverge.
- The inference gateway must authorize the desktop consumer group and account for usage on the OpenAI-compatible Chat Completions route.
- The route's output cap is a client-side default and catalog bound, not a security boundary. The gateway must reject or account for modified-client requests independently.
- The first release disables account notifications because QingClaw does not yet expose the optional notification endpoints.
- The paper plane in the sidebar shows the WeChat QR code and, on Desktop, a button to export local diagnostics. The composer’s `/` and `+` menus keep the upstream `/feedback` command and dialog. The [distribution patch](cordis.patch.yml) routes explicitly submitted [session feedback](../../client/qingclaw-feedback/README.md#session-archives) to the QingClaw website.
- The website bills successful searches and fetches per call, cloud OCR per page and audio transcription per second. [Document reading](../../llm/llm-qingclaw-account/README.md#document-and-audio-tools) defaults to local extraction and automatic cloud OCR for unread pages. Anonymous local HTTP fetch stays available when the paid provider is not registered.
- The separate 1.0 conversation import plugin owns the import. The bundle does not transfer files or credentials, change the active workspace or start a new chat automatically.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep QingClaw-specific plugin rows in this layer. Avoid copying the full upstream Web patch, because a copied roster would turn routine upstream additions into merge work.

</details>
