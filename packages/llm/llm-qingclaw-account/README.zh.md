---
description: "使用短期模型网关凭据的青狮龙虾账号鉴权。"
kind: "package-reference"
---

# @qinglion/dsh-llm-qingclaw-account

[English](README.md) | 中文

## 概述

青狮账号模型沿用 `deepseek-account` 提供方标识，已有会话和模型选择继续使用该标识。

桌面客户端通过 OpenAI 兼容的 `POST /v1/chat/completions` 发送文字、图片、工具调用和工具结果。登录后的模型目录由青狮官网提供。登录身份未变化时，已完成的模型步骤还会把 token 用量上报给官网。官网记录该次调用并刷新网关余额，不会重复扣费。

## 目录

- [使用此包](#use-this-package)
- [网页检索](#web-retrieval)
- [文档识别与音频转写](#document-and-audio-tools)
- [媒体工具](#media-tools)
- [安全与失败边界](#security-and-failure-boundaries)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用此包

挂载此插件来替代 `@deepseek-ai/dsh-llm-deepseek-account`，同时保留 `deepseek-account` 提供方 id。青狮龙虾 bundle 会停用上游账号提供方，并以 `llm-qingclaw-account` entry id 插入此插件。

仅用于推理的宿主无需安装 `@deepseek-ai/dsh-tools` 即可加载账号提供方。宿主同时提供 `agents` 和 `tools` 服务后，插件才会启用搜索结果回查。

```yaml
- id: llm-deepseek-account
  disabled: true
- insert:
    - id: llm-qingclaw-account
      name: '@qinglion/dsh-llm-qingclaw-account'
      config:
        baseURL: https://api.qingclaw.com/v1
```

客户端从登录平台的 `/auth-api/v0/dsh/model_token` 取得模型目录 JWT，从 `/auth-api/v0/dsh/model_key` 取得当前用户的网关密钥。同一会话的并发请求共享各自的凭据换取操作。

桌面发行配置将 `catalogURL` 指向官网的 `/auth-api/v0/dsh/models`。目录刷新失败时沿用缓存，首次成功获取目录前不公布任何模型。显式目录刷新（`session/modelCatalog(true)`）会先重新加载该列表再作答，因此在官网同步过的模型无需重新登录即可到达客户端。模型选择器优先显示官网配置的别名（`name`），留空或缺失时显示模型 ID。保存选择和发送请求均使用模型 ID。官网按当前未命中缓存的输入价与 DeepSeek Flash 高峰输入价（每百万 Token 2,000 额度）之比计算 `rate`，不受默认模型影响。可选的 `pricing` 给出当前时段、峰谷单价及下次切档时间。`time_of_use_v1` 为每个模型提供高峰星期、北京时间窗口及节假日规则，旧版 `deepseek_cn_v1` 沿用原有时段。客户端按服务端选定的时段展示，切档即失效，实际扣费由网关完成。分时信息无效时隐藏倍率，模型仍可选。旧目录沿用其公布的倍率。目录中的 `max_output_tokens` 和 `context_window` 来自网关模型卡片，决定单次请求的输出上限和整个上下文窗口：声明值高于路由默认值时仍按路由默认值执行，卡片没给出正整数时沿用路由预算。

青狮账号的默认模型由部署配置管理时，客户端采用官网目录中标有 `default` 的模型。用户明确保存的模型在目录刷新后仍然有效。该模型下架后，客户端恢复使用官网默认值，并交回部署配置管理。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `baseURL` | `https://api.qingclaw.com/v1` | OpenAI 兼容 API 的基础地址 |
| `modelTokenTimeoutMs` | `30,000` | 单次平台模型 token 换取的超时 |
| `modelsTimeoutMs` | `5,000` | 单次模型列表请求的超时 |
| `modelsMaxAgeMs` | `600,000` | 模型列表刷新间隔；`0` 表示只在访问时刷新 |
| `modelOverrides` | `{}` | 在官网目录条目之上覆盖单个模型的元数据 |

<a id="web-retrieval"></a>
## 网页检索

挂载 `ctx.web` 时，插件注册 `qingclaw-tools` 提供方。官网发放账号密钥时明确返回 `direct_tools: true`，搜索和网页读取才直连推理网关的 `/auth-api/v0/dsh/tools/search` 和 `/auth-api/v0/dsh/tools/fetch`。否则搜索、网页读取、云端 OCR 和云端转写仍由登录的官网转发。每次提交用 `X-QingClaw-Request-Id` 标识计费订单。插件统一整理来源和网页 Markdown，让各模型使用相同的工具卡片。未登录时返回 `WEB_PROVIDER_CREDENTIAL_MISSING`。

<a id="document-and-audio-tools"></a>
## 文档识别与音频转写

用 `parse_document` 读取不超过 20 MiB 的 PDF 或图片。路径相对于当前会话目录。在青狮中使用 `read` 阅读 Word。阅读 Excel 和 PowerPoint 时，先加载 [Office 技能](../../skill/skill-office/README.zh.md)，再调用 `office_read`。

| `source` | 处理方式与 OCR 费用 |
|---|---|
| `auto`（默认） | 先提取文字层，在 macOS 上用 Apple Vision 识别扫描页。仍未读出的页会送到云端按页计费。未指定页码且本地无法打开时，可能上传整份文件。 |
| `local` | 标明未读页，文件留在本机。 |
| `cloud` | 先调用付费云端 OCR，尽可能用本地文字补全未识别的页。 |

用 `pages` 指定从 1 开始且不重复的 PDF 页码。结果按原文顺序返回，拆页失败时不会上传其他页。核对印章或签名时开启 `inspect_images`。声称已查阅全部图片前，先确认 `unchecked_image_pages` 为空。扫描件即使带有短文字层或长页眉，正文仍可能需要识别。

`processed_pages` 统计本次处理的页数，包括尝试后未读出的页。`displayed_pages` 统计当前预览中展示内容的页数。分别报告未读页、空白页和待复核页。置信度低或识别结果可疑时需要复核。云端页数为 `null` 表示服务未确认处理页数。

对于已获准读取的文件内容，`readLocalDocument` 在本地返回文本和逐页诊断，不上传原件。青狮还使用 `ocrIssue` 检查 Windows OCR 引擎识别出的文本。

同一短标签在至少 64 个连续非空行中重复，且占该页文字的比例超过一半时，本地和云端 OCR 可能将该页标记为 `repeated_text`。此时预览用 `[OCR omitted for review: repeated_text]` 替代该页的 OCR 文本，保留原始页码和已有的 PDF 文字层。识别结果仍保留原文。请按 `review_pages` 回看原页。

每段预览最多 7,500 个 UTF-16 码元。若 `truncated` 为真，将 `next_page` 和 `next_offset` 分别传给 `start_page` 和 `start_offset`，保留选页范围和其他参数。每次工具调用只返回一段预览。导入时通过 `output_path` 指定新的 JSON 文件，省略续读参数。结果保留从 0 开始的原页索引，所有请求页均完成后才会写入。

同一会话中，工具每次重新检查文件权限和内容摘要，按识别参数复用成功页。`cached_pages` 列出复用页码，全部命中时本次云端识别页数为零。每个会话的内存缓存最多容纳 32 个文件、8 MiB，退出账号时清空。

`transcribe_audio` 默认沿用“语音输入”的识别器偏好。自动模式下，优先使用已启用且准备好的本地 SenseVoice。自动模式下未安装或未启用本地模型时，文件转写使用青狮的付费云端识别。手动选云端时也会使用付费云端识别。工具不会自行下载模型。要禁止上传音频，可选择本地识别器或传入 `source: "local"`。即使禁用或卸载“语音输入”，工具仍会检查已保存的选择。偏好无法读取、找不到明确选定的本地识别器、本地识别出错或无法解码时，转写会停止，录音不会上传。转写文字仍会进入当前对话，可能发送给对话模型。

本地支持 16 位 PCM WAV（单声道或双声道，8–48 kHz，最大 64 MiB）。工具在内存中转换成 16 kHz 单声道，优先在声音较轻处切分，每段最多 60 秒。整次工具调用限时 180 秒。处理 Ogg Opus 时，可先转为 PCM WAV，或在“语音输入”中手动切换至付费云端识别。

云端 OCR 和云端转写与搜索使用同一路由规则。云端转写会将选定的音频文件上传至青狮网关或官网进行识别（WAV 或 Ogg Opus，最多 8 MiB，时长限制取决于识别服务）。断线重传沿用原订单号，账号或密钥变更时停止重传。提交失败后不会切换路径重发。

<a id="media-tools"></a>
## 媒体工具

在 **设置 → 媒体模型** 可分别选择图片、视频和语音模型，也可跟随官网默认模型。保存后各会话的 `image_generate`、`video_generate` 和 `audio_generate` 会使用新选择。插件通过 `/auth-api/v0/dsh/models?kind=image|video|audio` 读取各类型已上架的目录。

生成不同配图时，在同一步内按提示词分别调用 `image_generate`。同一提示词可用 `n` 生成 1 到 4 张。插件内所有会话共用 `maxConcurrentImages` 个并发名额（1 到 4，默认 4），每张图片从提交到下载完成占用一个名额。指定 `output_path` 的调用在该步内单独执行。图片按张计费，各有独立回执。部分成功时，按原顺序返回成功回执，失败项标明从 1 开始的序号。结果未确认时，用 `media_get` 和原回执编号查询。

生成图片、视频或语音时，客户端默认将模型、提示词或朗读文本、生成参数和参考素材直接发往推理网关（正式环境为 `https://api.qingclaw.com/v1/media/generations`）。网关选择供应商协议并计费。官网提供账号凭据和模型目录。不调用媒体工具就不会发送这些生成请求，聊天和模型目录刷新仍可使用。

生成请求使用账号网关密钥。`Idempotency-Key` 由会话编号、工具调用编号和同批次的输出序号计算得出，缺少编号时使用随机 UUID 计算。用 `video_get` 查询视频进度，下载失败时用 `media_get` 和原编号重试。客户端向网关查询 `gm_` 回执，向官网查询旧版 `mc_` 回执。提交结果未确认时，客户端不会通过官网重新提交。素材下载链接可能过期。

生成结果自动保存到当前会话工作区。默认按类型放入「生成素材」下的「图片」「视频」「语音」目录，文件名含短标题和任务编号。可在当前请求中传入 `output_dir` 或单文件 `output_path`。回执包含本地文件路径、可点击的 Markdown 和账单信息。视频跨重启查询时仍沿用提交时的保存位置。工作区的 `.dsh/qingclaw/media-output/` 存有保存位置索引。删除素材文件及对应索引即可清除本地副本和保存位置。更早版本的供应商视频任务编号仍可通过原网关接口查询。

| 字段 | 含义 |
|---|---|
| `prompt` | 必填，描述主体、动作、运镜和风格；按发送顺序用「图1」「视频1」「音频1」指代素材 |
| `seconds` | 2 到 30 之间的整数秒，或用 `auto` 使用默认的 5 秒 |
| `size` | 输出像素，例如 `1280x720`；省略时使用该模型目录的第一个分辨率档位 |
| `ratio` | `adaptive`、`21:9`、`16:9`、`4:3`、`1:1`、`3:4`、`9:16`；不填则跟随素材 |
| `sound` | 成片是否带音轨；网关默认带声音 |
| `firstFrame` / `lastFrame` | 成片的首帧和尾帧图片 |
| `images` | 最多 10 张参考图 |
| `videos` | 最多 5 段参考视频（mp4/mov，总时长不超过 15 秒） |
| `audios` | 最多 5 段参考音频（mp3/wav，总时长不超过 15 秒） |

首尾帧与参考素材互斥：一次调用只发送 `firstFrame`/`lastFrame`，或只发送 `images`/`videos`/`audios`，因为网关拒绝混用任务类型。

本地图片路径通过会话文件系统服务读取，并以 `data:` URL 发送，字节不进入对话；图片支持 `jpg`、`jpeg`、`png`、`webp`、`bmp`，单张不超过 20 MB。参考视频和音频须使用 `https` 或 `oss://` 地址。单次请求的 JSON 总大小上限为 32 MiB，包含图片经 Base64 编码后的内容。

<a id="security-and-failure-boundaries"></a>
## 安全与失败边界

账户实扣以网关结算为准。聊天、媒体生成、网页检索和云端识别的提交请求以 `X-QC-Purpose` 标记用途，能确认来源时附加 `X-QC-Session-ID`、`X-QC-Turn` 和 `X-QC-Step`。可追溯的子任务还携带 `X-QC-Root-Session-ID`，仅在确认发起轮次时传递 `X-QC-Root-Turn`。标题生成与同时进行的聊天步骤分开统计。计费请求头不包含消息、文档或工具参数。

内部请求未指定会话时，只能从发起该请求的智能体取得仍然有效的会话。恢复后的子智能体按可核实的父子关系追溯来源。无法确认原始会话时，请求会携带固定的 `X-QC-Task-Source` 分类。工具和媒体请求还可用 `X-QC-Task-Name` 标记 `ocr`、`asr`、`search`、`fetch`、`image`、`video` 或 `audio`。这些字段不包含会话标题或插件名称。

同一模型步骤在网络中断后复用原 `Idempotency-Key`，仅在确认原请求已释放后才为这一步生成新键。重复订单待结算、已经扣费、状态不明或余额不足时，即使设置了 `always` 也会停止自动重试。云端 OCR 和云端音频转写在可取得会话及工具调用标识时按会话、步骤、操作和工具调用确定上传编号。新一轮用户请求或独立工具调用仍可能产生费用。

设备凭据仅发往当前登录的官网。请求模型目录时使用 `X-DSH-Auth-Token: Bearer <目录 JWT>`，请求聊天推理、直连媒体或直连工具时使用 `Authorization: Bearer <用户网关密钥>`。经官网转发的工具仅向签发凭证的官网发送目录 JWT 作为授权凭据。若额度已用完或被占用，官网无法发放网关密钥时，客户端可用 `X-QingClaw-Receipt-Token` 携带目录 JWT，向网关查询本人回执或下载视频。该凭证不能提交生成任务。向外部站点下载时不会携带这两种凭证。

客户端仅在当前会话标记为子智能体时，向推理网关的聊天请求添加 `X-QC-Task-Class: background`。主对话、旁聊、回退和找不到对应活跃会话的请求均省略此请求头。

客户端内每个青狮登录会话的各个模型共享子智能体聊天并发上限 `maxSubagentStreams`，取正整数，默认值为 3。其余子请求按先后顺序排队，主对话无需排队。排队期间取消请求、退出登录或切换账号，原请求都不会发给模型。

网关的 Chat Completions 路由需要启用消费者认证并授权桌面消费者组，才能将用量计入登录账号。

网关返回 HTTP 401 时，客户端清理被拒绝的消费者密钥，在下一次请求时重新向官网获取。

聊天、直连媒体或工具请求返回 HTTP 429（旧版为 402）且 `error.code` 为 `ACCOUNT_QUOTA_HELD`，或官网取密钥返回 HTTP 429 且 `data.reason` 为 `quota_held`，表示其他任务暂时占用了额度。客户端保留现有密钥，提示稍后手动重试。普通限流仍按重试策略处理。余额不足时刷新用量，下次请求重新获取密钥。

普通重试模式下，客户端按模型步骤累计青狮账号因超时、网络异常、服务端错误或限流而失败的请求耗时，对应错误码为 `TIMEOUT`、`TRANSPORT`、`SERVER` 和 `RATE_LIMIT`。从 `totalMs` 中扣除本地排队时间后，累计达到 5 分钟时，客户端返回最后一次错误，停止自动重试。每次失败后才检查累计值，因此正在执行的请求可以超过 5 分钟。两次请求之间的退避等待不计入。检查前若已切换提供方或模型，客户端也会停止自动重发原请求。进入下一步或在新一轮手动重试时重新计时。显式选择 `always` 模式时，上述传输错误仍按该模式的策略重试。

会话日志的 `assistant/attempt` 和 `assistant/message` 在流末尾的 `finish.requestTiming` 中分别保留每次青狮账号请求的计时。`startedAt` 是进入账号适配器时的 Unix 毫秒时间戳。凭据就绪、历史整理完成、请求体准备完成、发起请求、开始发送请求头、本机发完请求体、收到响应头、首段响应数据、首个内容块、首段非空正文和结束均记录为距起点的毫秒数。相邻读数之差表示两阶段之间的耗时。首个内容块可以是推理或工具调用。传输层未提供的读数和未到达的阶段会省略。主动停止时可能没有终止分片。

子智能体请求的排队时长为 `subagentAdmittedMs` 减去 `credentialReadyMs`，没有排队时省略前者。成功响应提供有效的输出上限时，记录请求上限 `requestedMaxTokens` 和网关实际放行的上限 `effectiveMaxTokens`。实际用量以供应商回执为准。

请求体字节数按 UTF-8 计算。计时记录还可包含图片数、HTTP 状态码、UUID 格式的请求标识、从 `X-QC-Request-ID` 校验后写入 `qcRequestId` 的网关请求标识，以及响应头报告的独立耗时 `gatewayCostMs` 和 `upstreamServiceMs`。本机发完请求体的时间无法证明网关何时收完。计时记录不包含消息内容、凭据或原始请求头。

<a id="dev-note"></a>
## 开发备注

提供方测试通过已注册的账号模型入口验证平台凭据换取、模型发现和流式聊天请求。

<a id="model-experience"></a>
## 模型体验

### 已鉴权的模型请求

#### What the model sees

`POST /v1/chat/completions` 传输会话、附件和工具定义。鉴权信息只随请求头发送。使用青狮账号模型时，媒体生成提示只列出当前会话的智能体可用的生成工具。首次查看 PDF 和 Office 预览及重试时，请求会携带预览图。助手回复或调用工具后，能映射到本地附件的旧图改用只读引用。普通视觉请求若声明了 `read_image`，也会按[同一规则](../qingclaw-document-previews/README.zh.md#model-experience)处理该工具直接读取的临时图片。模型可用 `read_image` 回读只读副本。重新渲染或重读时会再次发送图片。用户上传的图片和非临时文件的读图结果沿用 DSH 的原有限制。会话保留原始附件。青狮账号对话保留当前和上一轮用户请求的完整内容。更早的 `grep`、`glob` 和 `web_search` 成功结果仅在包含单个文本块、每条超过 6,000 个 UTF-16 单元且合计达到 16,000 个单元时才进入预览范围。当前请求须同时提供原工具和 `qingclaw_recall_search`，模型可从当前会话按页取回原结果，或按字面关键词取回最多四处匹配片段。预览还会带上与用户最新问题字面匹配的至多三处原文。若匹配位置更分散，则保留整条结果。若检测到用户回指上文但未找到字面匹配，也保留整条结果。同一次用户请求内，若反复调用 `read`、`parse_document`、`web_fetch`、`web_search`、`grep` 或 `glob`，适配器保留首份完整结果。工具仍可用、参数和成功返回的单段文本完全相同，且文本不少于 2,048 个 UTF-16 码元时，后续重复结果改为引用首次调用。第三次出现相同结果时提示模型复用或调整参数。发生变化的结果、错误、图片和已经缩短的预览均原样保留。此处理减少了输入量，首次重复处的提示词前缀会变化。所有实际调用、消费和会话记录均保留。

#### Token effect

鉴权和目录获取不增加输入 token。解析后的目录仍决定上下文窗口和默认输出上限。上下文用量表读取缓存目录，调用目录中对应模型的 Chat Completions 适配器估算图片 token。估算过程无需请求凭据，也不会改变模型选择或网关用量。图片引用消耗文本 token，可减少重复的视觉输入。生成预览无需调用模型。每次单独取回搜索结果会增加一条工具结果和一次推理请求。

#### KV Cache effect

设备会话和模型 JWT 都不会进入模型输入，因此凭据换取或刷新不会改变提示词前缀。预览图改为引用后，从该工具结果起的请求前缀会发生变化。增减回查工具也会改变工具目录前缀。

### 图片无损传输

#### What the model sees

在默认青狮网关上，`deepseek-flash` 发送 64 KiB 至 2 MiB、最多 2,097,152 像素的普通 8 位 RGB 或 RGBA PNG 时，客户端会尝试无损 WebP 编码。只有文件至少缩小 10%、解码后的尺寸和每个 RGBA 值都相同时，才会替换本次请求的图片数据。动画、带色彩配置或方向标记的图片、编码失败和编码器繁忙时都沿用原图。附件原件不变。`requestTiming` 用 `pngConverted` 和 `pngBytesSaved` 记录实际替换数量和内联数据地址节省的字节数。

#### Token 影响

无损编码减少传输字节，不减少图片数量或像素数。

#### KV Cache 影响

图片编码结果在同一凭据有效期间按内容短暂缓存。编码格式变化可能影响后续前缀命中。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- token 与列表缓存只在当前进程中保存，重启后会重建。
- 账号权限和额度由推理网关校验。
- 官网目录首次应答前不公布任何模型，因此登录后无法访问官网的客户端无法开始对话。
- `video_generate` 未开放 `file` 和 `link` 素材槽位，因此暂不能用文档和网页作视频参考。
