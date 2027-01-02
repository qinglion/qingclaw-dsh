---
description: "QingClaw account authentication with short-lived model gateway credentials."
kind: "package-reference"
---

# @qinglion/dsh-llm-qingclaw-account

English | [中文](README.zh.md)

## Summary

Register QingClaw account models under the existing `deepseek-account` provider ID. Saved conversations and model selections use this ID.

The desktop client sends text, images, tool calls and tool results to the OpenAI-compatible `POST /v1/chat/completions` endpoint. The QingClaw website supplies the signed-in model catalog. While the same account remains active, each completed step also reports its token accounting to the website ledger, which records the call and refreshes the gateway balance without charging it twice.

The website catalog carries the gateway’s input capabilities. Only models declaring both image and video accept native clips. The adapter verifies the submitted MP4 attachments and encodes them as inline `video_url` parts. The session keeps references to the clips. Paths or URLs in plain text never trigger uploads.

## Table of Contents

- [Use this package](#use-this-package)
- [Web retrieval](#web-retrieval)
- [Document and audio tools](#document-and-audio-tools)
- [Media tools](#media-tools)
- [Security and failure boundaries](#security-and-failure-boundaries)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin instead of `@deepseek-ai/dsh-llm-deepseek-account` while keeping the `deepseek-account` provider id. The QingClaw bundle disables the upstream account provider and inserts this plugin under the `llm-qingclaw-account` entry id.

Inference-only hosts can load the account provider without `@deepseek-ai/dsh-tools`. Search recall becomes available when the host provides both `agents` and `tools`.

```yaml
- id: llm-deepseek-account
  disabled: true
- insert:
    - id: llm-qingclaw-account
      name: '@qinglion/dsh-llm-qingclaw-account'
      config:
        baseURL: https://api.qingclaw.com/v1
```

The signed-in platform issues a catalog JWT at `/auth-api/v0/dsh/model_token` and a per-user gateway key at `/auth-api/v0/dsh/model_key`. Each exchange is shared across concurrent requests for the same session.

The desktop bundle sets `catalogURL` to the website’s `/auth-api/v0/dsh/models`. If the listing request fails, the picker keeps the cached models for the same catalog URL, login and token. A new login or a different catalog token starts with no models until the first successful listing. An explicit catalog refresh (`session/modelCatalog(true)`) reloads this listing before it answers, so models synced on the website reach the client without signing in again. The model picker shows the website’s optional `name` and falls back to the catalog ID when it is blank or absent. Selections and requests use the ID.

An empty `data` array clears the model picker. A missing or non-array `data` field or a nonempty array without a usable model ID fails the refresh. The client skips missing, non-string and blank IDs, keeps the first card for each ID and lists each supported input modality once.

The website’s `rate` compares current uncached input prices against the DeepSeek Flash peak price of 2,000 credits per million tokens, regardless of the selected default. The optional `pricing` quote carries the active period, peak and off-peak unit costs, and exclusive next change. The `time_of_use_v1` schedule also supplies peak weekdays, Beijing-time windows and holiday exclusions for each model. The older `deepseek_cn_v1` schedule uses its original hours. The client uses the server period for display and leaves the charge to the gateway. Invalid quotes suppress the multiple while preserving model selection. Older catalogs retain their own advertised multiples. A listed `max_output_tokens` and `context_window` come from the gateway model card and size one request's output and the whole context: a declared cap above the route default still answers at the route default, and a card without a whole positive count keeps the route budget.

The listing's `default` entry becomes the deployment default only while the saved default is deployment-owned. A selection saved as an explicit user choice survives catalog refreshes; once that model leaves the listing, the website default applies again and the saved default returns to deployment ownership.

| Field | Default | Meaning |
|---|---|---|
| `baseURL` | `https://api.qingclaw.com/v1` | OpenAI-compatible API root |
| `imageReadBatchSize` | `4` | In vision chats, the client sends read-only attachment paths to the configured inference gateway in place of older non-temporary image reads, in batches of four by default. Zero disables this substitution without changing how temporary images or user uploads are handled. |
| `imageReadPreviewBytes` | `131072` | Encoded byte limit per reviewed file preview on a standalone “continue” or “继续”, during upload recovery and for previously affected reads in subsequent requests. Zero or disabled batching turns this off. |
| `modelTokenTimeoutMs` | `30,000` | Deadline for one Platform model-token exchange |
| `modelsTimeoutMs` | `5,000` | Deadline for one model-listing request |
| `modelsMaxAgeMs` | `600,000` | Model-listing refresh interval; `0` refreshes on access only |
| `modelOverrides` | `{}` | Per-model metadata overrides layered over the website catalog entry |

<a id="web-retrieval"></a>
## Web retrieval

With `ctx.web` mounted, the plugin registers the `qingclaw-tools` provider. Search and fetch post to `/auth-api/v0/dsh/tools/search` and `/auth-api/v0/dsh/tools/fetch` on the inference gateway when the model key grant includes `direct_tools: true`. Otherwise, search, fetch, cloud OCR and cloud transcription use the signed-in website relay. Each request keeps its original route even if it fails. Each call sends an `X-QingClaw-Request-Id` for billing. The plugin maps sources and page Markdown to the same tool cards across models. Signed-out calls fail with `WEB_PROVIDER_CREDENTIAL_MISSING`.

The model key exchange and each of the four tool requests send the build version or `unknown` in `X-QingClaw-Client-Version` and advertise direct support in `X-QingClaw-Tools: direct-v1`. Only the key grant selects the route. An upgrade or a capability header alone does not establish that a request reached the gateway directly.

QingClaw observes search frequency under the [automatic diagnostics setting](../../client/qingclaw-feedback/README.md#automatic-diagnostics). It keeps up to 512 search dispatches in memory for a rolling ten-minute count per login. When a search returns or fails, 40 dispatches or five repeated queries trigger at most one report per ten minutes. Comparisons use the query after trimming surrounding whitespace. Readers sharing a pending request count separately from dispatches.

The authenticated report contains the app version, platform, architecture, observation time and duration, the triggering request’s random ID and counts of repeats, shared readers, step attribution, child agents, relays and HTTP outcomes. The client never includes queries, query digests, URLs or conversation content in the report. An HTTP response does not establish a charge. The report has a five-second deadline and no retry. Failure leaves search results and billing unchanged.

<a id="document-and-audio-tools"></a>
## Document and audio tools

Use `parse_document` for PDFs and images. For files other than PDFs, the active OCR declaration specifies supported formats and an upload limit of up to 100 MiB (20 MiB on legacy gateways). Cloud OCR can also accept GIF, TIFF, Word and PowerPoint. The session reuses recognized pages only for the same model and capability version. Paths are relative to the session directory. In QingClaw, use `read` for Word. For Excel and PowerPoint, load the [Office skill](../../skill/skill-office/README.md) and use `office_read`.

| `source` | Processing and OCR charges |
|---|---|
| `auto` (default) | Read the text layer and use Apple Vision on macOS or Windows OCR on Windows for scans after a Chinese and numeric self-test. Send unread pages to paid cloud OCR. A file the local reader cannot open may be sent in full if no pages were selected. |
| `local` | Identify unread pages without uploading the document. |
| `cloud` | Request paid cloud OCR first. Use local text to recover incomplete pages when possible. |

If the desktop cannot confirm the OCR settings for this step, `auto` reads the PDF locally and reports `cloud_ocr_notice` in the preview header or the export receipt’s `processing` object. The `cloud` option stops before upload. If you still need cloud OCR, check any earlier orders for those pages and refresh `media_capabilities` before the next step. A gateway that explicitly supports only the older protocol can still accept PDFs under its original limits.

Use `pages` for distinct one-based PDF page numbers. The tool returns them in original order and never uploads other pages when splitting fails. Set `inspect_images` for seals or signatures. Check `unchecked_image_pages` before claiming coverage of embedded images. A short text layer or a long header over a scan may leave its body unread.

`processed_pages` counts recognized and attempted pages. `displayed_pages` counts pages with content in the current preview. Report unread, blank and review pages separately. A low confidence score or a suspicious transcription calls for review. A cloud count of `null` means the service did not confirm how many pages it processed.

There is no fixed whole-PDF byte cap. Above 20 MiB the client uses range reads. In a persistent desktop session it also splits smaller readable PDFs exceeding 16 pages. The batch reader accepts up to 10,000 pages and splits again until each batch fits 16 pages and 20 MiB. Results retain source order. Very large files may require the bundled Python runtime. Each cloud batch is a separate paid order. After a cloud failure the remaining batches run locally. Check uncertain orders before retrying.

For a small PDF already in memory, the batch reader keeps the complete snapshot available to the editor. If a range export returns no data, it loads the selected pages’ annotations, structure and text resources before retrying once. It then splits failed batches. The desktop can use its bundled parser to retry an isolated page or a batch stalled on long runs of whitespace or PDF comments. Without the desktop parser, a stalled page stays unresolved and reading continues with the remaining pages. Both readers share the same read budget. That parser supports simple square annotations. Complex appearances, actions and file attachments can prevent export.

`oversized_or_unsplittable_pages` lists every page the batch reader could not isolate. Only `oversized_pages` confirms that a single export exceeded 20 MiB. Check `pdf_read_limit_pages` for the local read limit, `pdf_export_failed_pages` for missing output and `pdf_invalid_export_pages` for failed validation.

Before cloud OCR the desktop checks readable PDF payloads for associated and embedded files. It also checks whether selected pages actually draw the forms and images in shared resources. If it cannot verify the selection, it keeps available local text and withholds that upload. Without the desktop runtime, complex graphics may prevent selected-page uploads. Use `local` to prevent all uploads, including recovery of a damaged whole document.

The desktop removes document titles, custom properties, catalog metadata, bookmarks, page labels and thumbnail references from the temporary PDF it prepares for selected pages. The original and whole-document uploads stay unchanged. Selected pages can still contain annotations, form values and other page data. Rebuilding compressed annotations can increase the file size. The desktop checks the new size and can split an oversized group before submitting an order.

For simple page and form drawings, the desktop can remove unused shared images and forms. It rebuilds the selection and checks the new file before upload. If an attachment remains or it cannot verify a drawing, the reader can check smaller groups before sending any order. It splits only the proposed upload, down to individual pages if needed. This also applies to the unread pages of a short PDF in automatic mode. Each group that passes can generate a separate paid order. It never splits a group that overlaps an unconfirmed order. In batch results, `processing.pdf_upload_blocked_pages` lists the original page numbers withheld by this check. A withheld page with usable local text can be absent from `unresolved_pages`.

The local reader includes text it can verify from visible annotations and form appearances. It also considers this text when deciding whether small images need OCR. If `quality_reason` is `annotation_text_unchecked`, inspect the original page. The reader avoids copying unverified field values and skips automatic OCR on that page, including any scan behind the field. Explicit cloud mode can send form data.

The default `quality: "fast"` flags suspicious amounts without requesting another pass just for that reason. For explicit checks, use `quality: "accurate"` with the affected pages. This may send those pages to paid OCR in auto mode. Local mode always stays offline.

The desktop checks for updated rendering limits, timeouts and advisory number patterns in the background during eligible PDF reads with an official login. A strictly newer, compatible revision can override built-in values for subsequent work. A packaged revision of equal or greater rank wins. The last valid, compatible policy stays installed indefinitely. A six-hour check interval controls background refresh only, including after extended offline use. A later explicit disable revision restores packaged values. The policy cannot run code, change upload consent or enable diagnostics.

`ocrCloudTimeoutMs` defaults to 90,000 ms per cloud batch (maximum 180,000).

Hosts can set `ocrPreviousCapabilities` to a list of up to 64 known OCR declarations, each with a `model` and `version` string. The default is an empty list. The client uses these declarations to locate earlier PDF orders locally.

QingClaw enables `ocrDiagnostics` by default only on Desktop, including on upgrade. To opt out, turn off **Settings → General → Data management → Share OCR diagnostics**. The profile keeps the saved choice. A nonempty `DSH_TELEMETRY_DISABLED` forces reporting off without changing that choice. Turning off diagnostics does not affect recognition.

For automatic and cloud PDF reads, the client sends a report to the signed-in account site (`https://qingclaw.com` in production) only if the same login is still active. Each report has a randomly generated event ID, platform, recognition and quality modes, policy revision, large-file flag, page and warning counts, elapsed time and processing status. It excludes file names, paths, document text, raw errors and page images. Local-only mode sends no reports.

For authorized file bytes, `readLocalDocument` returns local text and page diagnostics without uploading the source. The QingClaw bundle also uses `ocrIssue` to check transcripts from the Windows OCR engine.

Local and cloud OCR can flag `repeated_text` when a short label repeats on at least 64 consecutive nonblank lines and accounts for more than half of the page text. The preview replaces that page’s OCR text with `[OCR omitted for review: repeated_text]` and keeps the original page number and any PDF text layer. The recognition result retains the transcript. Check the original pages listed in `review_pages`.

Each preview fits within 7,500 UTF-16 code units. If `truncated` is true, copy `next_page` to `start_page` and `next_offset` to `start_offset`, keeping the same selection and settings. If the result includes `next_page_version`, pass it unchanged as `start_page_version`. The tool returns this marker to the model. The marker is a digest of the page number, offset and text shown so far on that page. The OCR upload does not include the marker. If that text changes, keep `start_page`, omit both `start_offset` and `start_page_version`, and replace the earlier fragment of this page. An offset alone cannot detect changes. If a paid request would be needed to verify the text, stop and check the previous order. Try local reading if available. Return one preview per tool result. For an import, supply a new JSON `output_path` without a cursor. It preserves original zero-based indexes and by default requires all requested pages to finish.

For PDF review, set `allow_partial: true` with `output_path` to keep available text, warnings and entries for unread pages. The file and receipt then include `partial`, true if any requested page remains in `processing.unresolved_pages`. Report those gaps. A completed selection may cover only part of the PDF. Check `processing.review_pages` separately because some warnings allow the page to finish.

The tool rechecks file access and keys progress by source version, session, login grant and recognition settings. For automatic or cloud reads, it checks the original login before uploading and before returning or exporting results. If the login changes during a read, the tool stops. An upload already accepted by the gateway may still incur a charge. Desktop sessions encrypt completed PDF pages, pages covered by confirmed cloud orders even when flagged for review, and pending order IDs under `qingclaw-pdf-progress` in the profile. Retry the same request in the original conversation after restarting. The client resumes at unfinished batches and reuses matching order IDs. In cloud mode, local text recovered without a confirmed receipt remains available in the current response. It does not mark the cloud batch complete. Changing only the output options preserves reuse. Changing account credentials, the file or `quality` invalidates reuse. On opening the store, the client prunes entries last written over 30 days ago. `cached_pages` identifies reused pages. A fully cached read reports zero new cloud pages.

If only the OCR model or version changes, the client checks new pending orders for overlapping pages in the same session and login. It can show local text for those pages while keeping other pages eligible for upload. It does not reuse text from another model or version. Recognizing completed pages under a different version can incur another charge.

When you resume after an upgrade, the client checks matching older records before uploading. Older orders without a retrievable receipt stay local. Previously completed pages from a different legacy version require confirmation before a new paid read. If a record cannot be matched, even another file in an older conversation may need this check. Review your usage first. Only an explicit cloud read can ask for approval, which applies once to the indicated pages. Automatic reads and unanswered prompts keep local results and report the affected pages in `pdf_order_check_pages`. A process exit just before dispatch may leave a review marker even if nothing was uploaded.

Without persistent storage, each live session caches up to 32 files and 8 MiB in total, including paid pages that need review. It can separately retain up to 32 unconfirmed orders. At this limit it stops new orders. If a confirmed page exceeds cache capacity, the first result warns you. While the file stays in memory, retries that include that page return `OCR_CACHE_LIMIT` before upload. You can still select other pages. Check previous orders after closing the session, restarting, changing accounts or evicting the file.

When a persistent desktop session sends PDF pages directly to the QingClaw gateway over HTTPS, receipt recovery is on by default. Each new order carries a random recovery key in a request header. The desktop saves the key inside the encrypted pending order. The gateway supports retrieval of encrypted page results for up to one hour. Reopen the same pages in the original conversation with the same account, file and recognition settings. After an interrupted upload the client can request the original result using the order ID and key, without resending the PDF or initiating a paid read. It checks the account, order and page mapping before saving the pages. A successful recovery appears in `cached_pages`. Use `source: "local"` to prevent upload and receipt lookup. Earlier clients and uploads through the website relay do not provide this recovery key.

With persistent progress, only one process at a time can resume the same PDF in the same profile, session, login grant and recognition settings. Missing or damaged progress stops the read. For `OCR_CONCURRENT_READER`, wait for the other read to finish. If an interrupted order cannot be recovered, the affected pages use local recognition and remain in `processing.pdf_order_check_pages`. Local text cannot confirm payment. Review usage before requesting another paid read. Other pages can still be uploaded. A handled rejection can retry the same order ID. HTTP 409 stops resubmission. If diagnostics are enabled, a read with pending orders reports a partial outcome without sending the page numbers.

Desktop only supports withdrawal of previously submitted OCR samples. When the user confirms withdrawal, the client sends an authenticated DELETE request to `https://qingclaw.com` with the submission ID and no image or text. It confirms withdrawal only after HTTP 204.

By default `transcribe_audio` follows the Voice Input provider preference. Automatic mode prefers an enabled, prepared local SenseVoice model. With no local provider available and no saved local-only preference, automatic mode uses paid QingClaw ASR. Explicit cloud selection also uses QingClaw ASR for files. The tool never downloads a model. Select a local provider or pass `source: "local"` to prevent audio uploads. The tool checks the saved provider choice even if Voice Input is disabled or uninstalled. An unreadable preference, a missing explicitly selected local provider, or an error during local recognition stops the call without uploading audio. Transcripts still enter the conversation and may reach its model.

Local recognition accepts 16-bit PCM WAV (mono or stereo, 8–48 kHz, up to 64 MiB). It converts the file in memory to 16 kHz mono and processes up to 60 seconds at a time, preferring quiet boundaries. The 180-second tool timeout applies to the entire file. For Ogg Opus, convert to PCM WAV first or manually select paid cloud recognition in Voice Input.

Cloud OCR and cloud transcription use the same routing rule as search. The latter uploads the selected audio file to the QingClaw gateway or website for recognition (WAV or Ogg Opus up to 8 MiB, duration limit varies by service). Cloud transcription checks the login used to open the recording before uploading each part and before returning the transcript. A change stops transcription. The service may still charge for audio it already received. Retrying an interrupted upload keeps its order ID and stops if the account or key changes. A failed submission never switches routes.

For a longer PCM16 WAV up to 64 MiB, set `segment_seconds` to a whole number up to 120. The selected recognizer stays fixed. Each cloud window incurs a separate charge and has its own retry key. Continue with the same file and duration, passing `next_segment` as `start_segment` until null. Each response includes up to eight transcripts. Check any `failed_segment` against billing records before resubmitting. Completed segments need no resubmission.

<a id="media-tools"></a>
## Media tools

Choose image, video and speech models in **Settings → Media models**, or follow the website default. The client matches the models listed at `/auth-api/v0/dsh/models?kind=image|video|audio` to declarations obtained from the signed-in inference gateway. `image_generate`, `video_generate` and `audio_generate` advertise only the selected models’ options. Native and program tools retain their definitions until the current step finishes. A change of login, model, price or version can stop a pending call. Review the new options before submitting again.

Use `media_capabilities` with an optional `kind` to refresh the model’s supported tasks, settings and credit rates without placing a generation order. Omit `kind` to include available cloud search, retrieval, OCR and transcription options. The client refreshes on agent creation or at a turn boundary according to `modelsMaxAgeMs` and `modelsTimeoutMs`. The next step can use updated fields. An older gateway or unavailable catalog leaves the original tool arguments in place. Unsupported arguments fail before submission.

For different illustrations, call `image_generate` once per prompt in the same step. For variations, pass `n` from 1 to 4. This plugin shares `maxConcurrentImages` slots across conversations (1 to 4, default 4). Each slot covers one submission and download. Explicit `output_path` calls run alone in the step. Each image has its own charge and receipt. A partial batch lists successful receipts in request order and identifies failures by position, starting at 1. Recover an uncertain result with `media_get` and its original receipt ID.

By default, when you generate images, video or speech, the client sends the selected model, prompt or speech text, generation options and any reference media to the configured inference gateway (`https://api.qingclaw.com/v1/media/generations` in production). The gateway selects the upstream protocol and handles billing. The website supplies credentials and the catalog. To avoid these generation requests, skip the media tools. Chat and catalog refreshes work independently.

Each submission uses the account gateway key and an `Idempotency-Key` derived from the session ID, tool call ID and output index, or a random UUID when those IDs are unavailable. Use `video_get` to check a video and `media_get` to retry a download with the original receipt ID. The client queries the gateway for `gm_` receipts and the website for older `mc_` receipts. An uncertain submission never triggers a second submission through the website. Download links can expire.

Completed media is saved to the session workspace. On complete PCM16 WAV downloads, the client replaces recognized streaming length markers with the actual lengths and preserves every audio sample. The tool returns local paths, Markdown previews or links, and its billing receipt. The default folder is `生成素材` with image, video and audio subfolders. Per-call `output_dir` can select a workspace folder, and `output_path` names a single result. Queued videos remember the original output folder across restarts. Older video task IDs still use their original gateway status endpoint. The workspace stores save locations in `.dsh/qingclaw/media-output/`. Delete the files and their index entries to remove local copies and saved destinations.

Options vary by account, model and operation. Specify only fields in the active declaration.

| Field | Meaning |
|---|---|
| `images` | Reference images in prompt order, including workspace files and `attachment:1` for the first photo in the latest user message with images |
| `groupSize` / `layers` | Request a native group or separate one image into layers. Use one order and omit `output_path`. A receipt may include multiple paths, layer order and placement |
| `seconds` | Whole seconds in the model’s range. `auto` preserves the five-second default. `smart` lets a supporting model choose the duration and can reserve the maximum charge |
| `size` / `ratio` | For video, `720x1280` means tier `720P` and ratio `9:16`. Incompatible ratios fail before submission |
| `firstFrame` / `lastFrame` | Initial and final frames for video. Keep these separate from reference composition |
| `mode` / `videos` | Edit or extend a hosted video where supported |
| `files` / `webpages` | Use a public document or webpage as video context |
| `sound` / `audios` | Request or disable generated audio, or supply supported hosted audio references |
| `voice` / `language` / `speechRate` / `format` | Select a voice, language, speed or output container for supported speech models |

Only use images the user authorized. The session filesystem resolves paths inside the workspace and the attachment service reads user images from this conversation. The gateway can accept temporary account-bound image handles. In this mode a batch uploads each distinct image once before submitting its variations. Legacy video requests embed image data in the request. Local images support JPEG, PNG, WebP or BMP up to 20 MiB each, subject to provider limits. Audio and video references require HTTPS or OSS URLs. Never paste image bytes into a tool argument.

<a id="security-and-failure-boundaries"></a>
## Security and failure boundaries

The gateway settles the account's charges. Every new chat, media generation, retrieval and cloud recognition submission carries an allowlisted purpose in `X-QC-Purpose`. When attribution is available it also carries `X-QC-Session-ID`, `X-QC-Turn` and `X-QC-Step`. Subagent submissions carry `X-QC-Root-Session-ID` when the root is known and `X-QC-Root-Turn` only for the confirmed launching turn. Titles stay separate from concurrent chat steps. The headers contain no message, document or tool arguments.

The owner can check credit through `GET /api/qingclaw/quota-status`. The Host uses the current credential to read `/v1/quota/status` and returns only the status. Document and media receipts identify saved files even if some outputs are still pending.

If a turn pauses while a document order needs verification, the summary asks the user to check the results and usage. The summary keeps the file link and the reminder even when local text fills every page. The preview contributes no file path or page text to the summary.

When an internal request omits the session ID, only its initiating agent's live session can supply it. Restored subagents follow verified parent links. A missing root leaves the submission with a fixed `X-QC-Task-Source` code. For tools and media, `X-QC-Task-Name` can identify the operation as `ocr`, `asr`, `search`, `fetch`, `image`, `video` or `audio`. These fields never include a conversation title or extension name.

The client checks the login it read at the beginning of the turn before sending the chat. If it cannot verify that login within `modelTokenTimeoutMs`, it keeps your prompt and stops the request. Once a model step starts under one login, signing out or changing logins stops the next automatic chat request, including a queued continuation after the output limit. Web searches, page fetches, cloud document reads, audio transcription and media submissions check the same login. Subagents launched by that turn inherit the check. Signing out cannot recall a request already sent. The client stops the turn if the login has changed when the reply arrives. Renewing a gateway key for the same login leaves an accepted chat reply intact. Sending a new message can include earlier conversation history. Start a new conversation to keep the histories separate.

The client checks the login you used when submitting a message or retry, even if it had to reopen a conversation or process attachments first. If that check fails, the message stays in the queue. You can remove it and send it again after checking your account. The login marker lives only in memory. When you reopen a conversation, review pending messages and your account before you resume the queue. Resuming lets the current login send the restored messages. If you switch from a local model to an account model, messages still waiting for the local model also need an explicit resume.

Each model step reuses one `Idempotency-Key` through ambiguous network failures. Only a confirmed release permits a replacement key for that step. Duplicate orders awaiting settlement, already charged orders, uncertain orders and insufficient funds stop automatic retries even in `always` mode. Cloud OCR and cloud transcription use a stable upload key per session, step, operation and tool call when available. A new user turn or distinct tool call can incur a new charge.

The client sends its device credential only to the signed-in website. Model discovery sends `X-DSH-Auth-Token: Bearer <catalog JWT>` to the catalog endpoint. Chat completions, direct media requests and direct tool calls send `Authorization: Bearer <user gateway key>` to the inference gateway. Relayed tools send only the catalog JWT as their bearer credential to the issuing website. If the website declines to issue a gateway key because credits are exhausted or reserved, the client can send the catalog JWT in `X-QingClaw-Receipt-Token` to read its own gateway receipts and video content. This header cannot submit a generation. Download requests to external hosts carry neither credential.

The client adds `X-QC-Task-Class: background` to chat requests to the inference gateway when the live Session identifies a subagent. Main conversations, side conversations, rewinds and requests without a matching live Session omit this header.

Each QingClaw login in this client shares a limit of `maxSubagentStreams` concurrent subagent chat streams across models (positive integer, default 3). Further subagent requests wait in arrival order. Main conversations bypass the queue. Cancelling a waiting request, signing out or changing the account prevents that request from reaching the model.

Configure consumer authentication and the desktop consumer group on the gateway’s Chat Completions route so usage is attributed to the signed-in account.

A gateway HTTP 401 invalidates the rejected consumer key. The client obtains another key from the platform on the next request.

Chat, direct media and tool requests report temporary holds with HTTP 429 (formerly 402) and `error.code` set to `ACCOUNT_QUOTA_HELD`. Key exchange reports HTTP 429 with `data.reason` set to `quota_held`. The client keeps a valid key during a hold. Ordinary rate limits follow the retry policy, even when the message says “quota exceeded”. The chat gateway signals an exhausted balance with HTTP 402 and `ACCOUNT_QUOTA` or `insufficient_balance`. The client then refreshes usage and requests a new key on the next attempt.

In normal retry mode, each model step counts the time spent on failed QingClaw account requests with `TIMEOUT`, `TRANSPORT`, `SERVER` or `RATE_LIMIT` errors. Once the sum of their `totalMs` values minus local queue waits reaches five minutes, the client returns the last error without scheduling another automatic retry. This check runs after a failure, so an active request can run longer. Backoff delays do not count. A change of provider or model before this check also stops automatic retries of the old request. A new step or a manual retry in a new turn starts a fresh count. Explicit `always` mode keeps its own policy for these transport failures.

For chat JSON from 1 through 32 MiB on the default QingClaw gateway, the client checks `GET /v1/chat/upload` with the current gateway key. It sends gzip only when the authenticated route confirms support and compression saves at least 5%. The model receives identical input. The client records the transmitted size in `requestBytes` and the uncompressed size in `gzipSourceBytes` for compressed uploads. If the gateway switches versions, only the exact pre-order rejection from the older gateway allows one resend of the original JSON with the same key. This consumes the same upload retry described below. A missing acknowledgement cannot authorize a switch to plain JSON.

When the chat gateway returns HTTP 408 with `request_body_timeout` or HTTP 400 with `invalid_request_body`, it stopped reading the upload before creating an order. If the response has neither `X-QC-Request-ID` nor an order state, the client can retry the current model request once with the same key. It keeps completed tool results. This limit also applies in `always` mode. A response carrying either order field stops the retry and prompts the user to check usage.

With batching enabled, reviewed non-temporary file images that remain inline can use smaller previews when the current `read_image` tool can reopen them. The encoder may reduce quality or dimensions. Direct uploads, pending reads and fresh reads keep the usual model limits, including all occurrences of the same attachment. The session retains the original attachment.

In normal mode, `ACCOUNT_UPLOAD_INTERRUPTED` counts toward the same five-minute budget as transport errors. The retry policy must allow both `TIMEOUT` and `TRANSPORT` or explicitly allow `ACCOUNT_UPLOAD_INTERRUPTED`. Other HTTP 400 and 408 responses retain their existing handling.

On the default QingClaw chat route, the client checks the SSE bytes as the SDK reads them. An explicit `incomplete_stream`, a read error or a stream ending without the standalone `[DONE]` event stops the step with `ACCOUNT_STREAM_INTERRUPTED`. The client keeps received text and tool fragments in `assistant/attempt`, executes no tools from that response and disables automatic retries even in `always` mode. When the gateway sends `[DONE]` but the SDK reports a missing stop reason, empty reply, invalid tool arguments or a provider error, the client preserves the original error and stops automatic retries. The same retry limit applies to these errors if the SDK stops at the last carriage return of the end marker or reads extra bytes after the marker. In that case, `sdkTerminalBoundary` records where the reader stopped without confirming receipt. The client requests a usage refresh for the same signed-in account. This check issues no model request and does not establish whether the order settled. Check the order before continuing. Missing timing fields alone leave delivery unknown. Custom endpoints keep their own completion rules.

On this route a tool call can finish in the same event as its choice. If a later event adds a call or changes its arguments, the client retains the attempt, executes none of its tools and stops automatic retries. An empty argument fragment for an existing call is harmless. Every completed call needs an identifier and a name. If either is blank, or if an earlier length limit, filter or provider error is followed by a successful stop, the client retains the attempt and skips the entire batch.

The same retry policy can renew a rejected chat key (HTTP 401) or wait for a held balance when the gateway supplies a positive `Retry-After` within the configured limit. These two cases share one retry per step and reuse the same login and order key. The gateway can echo this key before reserving credit. A conflicting receipt or a pending settlement stops automatic recovery.

After a failed or interrupted turn in the primary conversation, the next user message or manual retry carries one recovery hint. It describes the failure category and suggests a next step, such as reading fewer pages or checking an existing order. If the same kind of failure recurs, a plain continuation asks the model to change approach. The hint omits raw diagnostics and stays out of the saved conversation. This provider does not start a new turn on its own. The QingClaw pause card supplies its own instructions when the user chooses to continue. After a credit or output limit, the guard also applies to a manual retry or a short continuation such as `continue` or `继续`, even when no failure hint is needed. On a plain continuation, a guard blocks identical direct file edits and media generation calls with a confirmed successful result in the interrupted task. An explicit new instruction can request a repeat. A confirmed upload interruption or a failed request with a history or transport error marks the last affected tool result. The private `qingclawHistoryRecovery` projection restores the boundary on reopen and clears it on provider change. New reads keep their full content.

The provider can shorten successful text results over 6,000 characters from search, file reads, document parsing and web fetches through this boundary. The source tool and `qingclaw_recall_search` must both be available. Retrieve omitted details by page or literal query from the saved result. This leaves the original messages, user uploads, writes and tool errors intact.

In the session log, the terminal `finish.requestTiming` in each `assistant/attempt` or `assistant/message` describes one QingClaw account call. `startedAt` is Unix time in milliseconds at adapter entry. Milestones are millisecond offsets from that start for credential resolution, history projection, payload preparation, fetch dispatch, header send, local body send completion, response headers, first body chunk, first content block, first nonempty text and completion. Subtract adjacent offsets to measure an interval. Reasoning or a tool call can precede text. Unsupported transport milestones and unreached phases are absent. A caller that stops early can leave no terminal chunk.

For queued subagent requests, subtract `credentialReadyMs` from `subagentAdmittedMs` to get the queue wait. Successful responses with valid limits include `requestedMaxTokens` and `effectiveMaxTokens` together. These are output ceilings, and the provider reports actual usage separately.

The gateway reports separate queue durations in `gatewayAdmissionWaitMs` for capacity and `gatewayQuotaWaitMs` for credit. Zero means no queue, 60,000 ms is the reporting cap and an absent field means unknown. `responseBodyEndMs` records HTTP body completion. An uncompressed event stream with a final standalone `[DONE]` event and a completed HTTP body also records `sseEnd=done`. On the default route, `decodedSseEnd=done` records a complete standalone `[DONE]` in the bytes read by the SDK, including decoded compressed streams. This observation is independent of HTTP completion and display. A random `deliveryOperationId` links the attempt to any separate display observation. Transport completion alone cannot establish that the answer appeared on screen.

By default, the QingClaw account adapter sends `deliveryOperationId` in `X-QC-Upload-Attempt` on chat POSTs to `https://api.qingclaw.com/v1/chat/completions`. There is no separate switch for the header. Other endpoints omit it. The order key and billing rules are independent of this diagnostic. Each POST uses a fresh random UUID for diagnostics, independent of the order key. After a confirmed pre-order 415, the replacement request retains the rejected attempt’s identifier, sizes and available send milestones under `rejected`-prefixed fields. Duplicate `no-store` directives are accepted only when every directive is `no-store`. The optional `streamInterruption` field identifies a gateway interruption event (`gateway`), a body read error (`transport`) or a missing terminal event at end of stream (`eof`).

Request size counts UTF-8 bytes. Other optional facts include the image count, HTTP status, UUID request identifiers, the validated gateway request ID from `X-QC-Request-ID` in `qcRequestId` and independent header durations `gatewayCostMs` and `upstreamServiceMs`. Local send completion cannot establish when the gateway received the body. Timing records exclude message content, credentials and raw headers.

<a id="dev-note"></a>
## Dev Note

Provider tests exercise platform credential exchange, model discovery and streaming chat requests through the registered account provider.

<a id="model-experience"></a>
## Model Experience

### Authenticated model requests

#### What the model sees

`POST /v1/chat/completions` carries the conversation, attachments and tool definitions. The provider adds no model-visible authentication text. For QingClaw account models, the media instructions list only the generation tools available to the current agent. PDF and Office renders send their preview images through retries. After the next assistant reply or tool call, subsequent requests use read-only image references wherever a local attachment can be mapped. Ordinary vision requests that declare `read_image` apply the [same rule](../qingclaw-document-previews/README.md#model-experience) to direct reads of temporary images. The model can use `read_image` on the read-only copy. Re-rendering or rereading sends fresh images. For other absolute paths, `imageReadBatchSize` groups reviewed `read_image` results in batches of four by default. Older complete batches become read-only references. The most recent complete batch, any partial batch and pending reads retain their images under normal DSH limits. A new question keeps earlier non-temporary images inline through retries until the assistant replies or calls a tool. Sending just “continue” or “继续” leaves batching active. Set this option to zero to disable batching. User uploads keep their normal DSH limits. The session keeps the original attachments. In direct account conversations, earlier successful single-text results from `grep`, `glob` and `web_search` qualify for previews when each exceeds 6,000 UTF-16 units and their combined length reaches 16,000. The current and preceding user turns stay intact. Each preview requires both the source tool and `qingclaw_recall_search` in the request. The model can retrieve one page or up to four excerpts matching a literal term within that result in the active session. The preview can include up to three passages matching literal fragments of the latest question. More scattered matches retain the entire result. It also keeps the result when a recognized reference to an earlier answer has no literal match. For repeated calls to `read`, `parse_document`, `web_fetch`, `web_search`, `grep` and `glob` within one user request, the adapter keeps the first full result. If the tool is still declared and the exact arguments and single successful text output match, later outputs of at least 2,048 UTF-16 code units refer to the first call. The third identical result adds a reminder to reuse the output or change the request. Changed output, errors, images and abbreviated previews stay intact. This projection reduces input size and changes the prompt prefix at the first duplicate. It preserves every invocation, charge and session event.

#### Token effect

Authentication and catalog retrieval add no input tokens. The resolved catalog still determines context windows and default output limits. For listed models, the context meter estimates image tokens through the model’s Chat Completions adapter using the cached catalog. An estimate neither requests credentials nor changes the model selection or gateway usage. A reference costs text tokens and avoids repeated vision input. Creating the preview requires no model call. Recalling a search page adds a tool result and another inference request.

#### KV Cache effect

Neither the device session nor the model JWT enters model input, so exchanging or refreshing credentials does not change the prompt prefix. Replacing a preview changes the request prefix from that result onward. Adding or removing the recall tool also changes the tool catalog prefix.

### Lossless image transport

#### What the model sees

For `deepseek-flash` on the default QingClaw gateway, the client tries lossless WebP for plain 8-bit RGB or RGBA PNGs from 64 KiB to 2 MiB with at most 2,097,152 pixels. It replaces the outgoing image only when the file shrinks by at least 10% and decoding yields identical dimensions and RGBA values at every pixel. Animations, colour profiles, orientation tags, unavailable or busy encoders and conversion failures leave the PNG intact. The original attachment stays unchanged. For changed requests, `requestTiming` reports the number of replacements in `pngConverted` and the bytes saved across inline data URLs in `pngBytesSaved`.

#### Token effect

Lossless encoding reduces transmitted bytes while preserving image and pixel counts.

#### KV Cache effect

A bounded content cache reuses image encodings within one credential generation. A change of encoding may affect prefix reuse.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Token and listing caches are process-local and reset on restart.
- The gateway enforces consumer access and quota.
- No model is advertised until the website catalog answers, so a signed-in client that cannot reach the website cannot start a conversation.
- `video_generate` requires hosted video, audio and document references. Availability, limits and credit rates follow the selected model.
