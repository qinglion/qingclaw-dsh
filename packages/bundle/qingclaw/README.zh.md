---
description: "叠加在 DSH 共用 Web 应用 bundle 之上的青狮龙虾发行 patch。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-qingclaw-bundle

[English](README.md) | 中文

## 概述

本 bundle 是青狮龙虾持有的 DSH Web 应用发行层。它保留上游 Web 组合，把账号与模型流量路由到青狮自有服务，停用上游的 Platform 通知与反馈入口，并把官方浏览器品牌行替换为青狮龙虾品牌插件。桌面端和浏览器部署可以选择同一层。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在青狮龙虾 profile 中，把本 bundle 放在 DSH Web 应用 bundle 之后。青狮龙虾 Desktop 会把它内置进自己的 profile bundle 列表，用户无需单独安装或启用。Web 部署也可以叠加同一末层，获得完全一致的运行时品牌与青狮账号路由。

本地开发与发布验收统一使用 `https://qingclaw.com` 授权账号，通过 `https://api.qingclaw.com` 进行推理。未打包的客户端可以设置 `QINGCLAW_PLATFORM_ORIGIN` 与 `QINGCLAW_INFERENCE_ORIGIN`。打包后的 Desktop 校验清单中的部署环境与来源，在读取登录 shell 后应用清单值。账号模型提供方从本次启动的环境快照读取推理来源。

-----

<a id="understand-the-implementation"></a>
## 理解实现

patch 定位已有的账号、模型、网页、通知、官方品牌与 Agent preset 行 id，只替换这些行的完整配置或启用状态，再插入青狮自有插件行。默认 preset 是 `standard`，青狮不再声明自己的 preset：它的 `preset-standard` 覆盖会去掉该声明中的 persona 行，其余插件行（包括标准文件系统和文档工具）与上游保持一致，因此部署人设继续生效，而不会被上游的 coding-agent 人设替换。账号服务继续复用 DSH 的浏览器授权、本机 PKCE 回调、凭据存储和账号模型选择，青狮 Rails 平台负责实现兼容的服务端协议。账号服务的 `inferenceOrigin` 令牌释放边界会刻意留在官网来源，因此通用账号令牌消费者无法把 30 天设备会话释放给 `api.qingclaw.com`。模型提供方在登录的官网换取当前用户的网关密钥，通过 Authorization 请求头向 `/v1/chat/completions` 发送推理请求。

青狮账号插件会注册 `qingclaw-tools` 搜索与抓取提供方，用短期模型 JWT 调用官网的 `/auth-api/v0/dsh/tools` 路由。发行插件只在该提供方已注册时保留每个 Agent 作用域的 `web_search`，因此 preset 不会在没有后端计费的情况下暴露付费工具；发行配置选择 `http` 提供方进行匿名 `web_fetch`。每次成功调用由官网计费。本 bundle 还会停用 DeepSeek 会话日志与活跃插件清单贡献器，因此青狮聊天请求不会携带 `dsh_session_log` 和 `dsh_plugin_packages` 顶层字段。本 bundle 不复制 Web roster。后续青狮业务能力可以作为额外插件行加入本 bundle，无需修改 DSH agent loop。

-----

<a id="further-exploration"></a>
## 进一步探索

- [青狮龙虾品牌包](../../client/ui-brand-qingclaw/README.zh.md)——持有运行时品牌填充。
- [Web 应用 bundle](../web-app/README.zh.md)——持有本层覆盖的共用 Web roster。
- [Profile bundles](../README.zh.md)——说明有序 bundle 层。

-----

<a id="model-experience"></a>
## 模型体验

### 青狮龙虾发行层

#### 模型看到什么

standard、PTC 与 Cordis 预设提供匿名 `web_fetch`，青狮检索提供方注册后才加入 `web_search` 及其使用说明。PTC 通过 `run_code` 调用这些工具。minimal 预设不含这两个网页工具。青狮账号模型使用官网目录。模型答复结束时，如果本轮清单仍有未完成项且 Agent 可以调用 `todo_write`，青狮会把清单发给模型复核一次。模型可以按实际进度更新清单，保留未完成项，然后结束复核，无需再次答复。用户明确要求通读时，青狮会在下一步提示本轮直接调用 `read` 读取 Markdown 和文本文件时尚未返回的行号。提示无法识别从未打开的文件、被截断的长行、行数未变的修订，以及脚本、PTC 和 OCR 内部的读取行为。行号覆盖无法证明模型已理解内容。对新发起的直接调用，青狮将 `office_render`、`office_convert` 和 `office_recalculate` 分别映射为 `document_render`、`document_convert` 和 `document_recalculate`。只有当前步骤提供新工具且未提供同名旧工具时才会映射，原有审批规则保持生效。

#### Token 影响

清单复核会向对话追加一条含当前清单的指令，并需要一次模型请求。每个模型的目录条目带有网关卡片的 `max_output_tokens` 与 `context_window`，路由自身沿用插件默认上限，因此单次请求的输出由两者中较小者决定。实际推理用量仍由所选模型与请求决定。每轮最多追加六条提示，每条列出至多三个文件，每个文件至多三段缺口。提示不含文档正文，不单独发起模型请求。

#### KV Cache 影响

检索提供方已注册时，青狮请求前缀会包含 `web_search`，因此提供方缺失或切换 preset 都会改变工具目录及其请求前缀。工具名映射保留已存储的历史消息。通读提示追加到会话末尾，保留先前的消息。

### 会话标题与任务中途插话

#### What the model sees

普通会话在标题服务可用时提供 `rename_current_session`，PTC 通过 `run_code` 调用。用户要求改名或已有命名规则时，模型只提交新标题。工具返回实际保存的标题。标题服务按侧边栏规则清洗并固定标题。用户手动改名后，本轮后续工具调用不能覆盖该标题，直到收到新的用户消息。子代理和侧边会话不提供此工具。用户在任务中途插话时，青狮会在下一步提醒模型先回应新消息，再调用其他工具。有现成结果时优先交付。提醒无法中断执行中的工具，也不能保证模型在指定时间内答复。用户选择排队的消息仍会等到下一轮处理。

#### Token 影响

改名增加一个标题参数和一条返回实际标题的工具结果。同一步收到多条插话时，只在原请求中增加一条简短指令。

#### KV Cache 影响

普通会话的工具目录随标题服务的可用性变化。插话提醒跟在用户新消息之后，保留原有前缀。

### Office 文本预览

#### 模型看到什么

加载 `office` 技能后，模型可用 `office_read` 读取有权访问的 DOCX、PPTX 或 XLSX 文件。`start` 与 `end` 从 1 开始，指定 Word 段落（含页眉和页脚）、按演示顺序排列的幻灯片（含演讲者备注），或工作表行（含单元格坐标、公式和缓存值）。Excel 默认读取第一张可见表，并列出各表名称和可见性。读取隐藏表需用 `sheet` 指定确切表名。查看图片和版面用 `document_render`，缓存值缺失或过期时用 `document_recalculate`。

#### Token 影响

每次预览返回最多 7,500 个 UTF-16 码元的文本，包含图像位置标记。范围被截断时，末尾会给出 `next`。续读时保持文件、工作表和结束位置不变，使用返回的起始位置与偏移量。读取器限制文件不超过 20 MiB，选取的 XML 不超过 8 MiB。更大的文件用 Office 技能提供的 Python 环境处理。

#### KV Cache 影响

加载技能后，下一步会增加原生工具声明或 PTC 绑定，可能改变请求前缀。恢复原生会话时，只要已保存的工具列表包含渲染、转换或重算工具的新名或旧名，系统就会恢复文本读取工具。恢复 PTC 会话后需重新加载技能。按范围读取只追加结果，不改写此前消息。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 本 bundle 必须位于 Web 应用层之后，因为它定位后者声明的配置行。
- `preset-standard` 覆盖会替换完整的上游声明。上游修改该 preset 的插件列表时，需要同步到 [presets/standard.patch.yml](presets/standard.patch.yml)；composition 测试会在 id、顺序或配置偏离时失败。
- 推理网关需要在 OpenAI 兼容的 Chat Completions 路由上授权桌面消费者组，并按账号统计用量。
- 路由的输出上限只是客户端默认值与目录上限，不是安全边界。网关必须独立拒绝修改版客户端的超限请求，或把它们计入额度。
- 第一版停用账号通知，因为青狮尚未提供可选的通知端点。
- 用户可从侧栏底部打开青狮反馈。[发行配置](cordis.patch.yml)关闭上游 `/feedback` 命令的注册并隐藏其界面入口。输入框的 `/` 和 `+` 菜单均不再列出该命令，宿主侧的反馈服务继续可用。
- 官网按成功调用次数收取搜索和抓取费用，按页收取云端 OCR 费用，按秒收取音频转写费用。[文档读取](../../llm/llm-qingclaw-account/README.zh.md#document-and-audio-tools)默认先在本机处理，再自动调用云端 OCR 识别未读页。付费提供方未注册时，匿名本地 HTTP 抓取仍然可用。
- 青狮龙虾 1.0 本地数据迁移和已有免费、付费技能目录明确不在青狮龙虾 2.0 第一阶段范围内。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

青狮龙虾专属插件行应集中在本层。不要复制完整上游 Web patch，否则上游日常新增 roster 项都会转化为合并工作。

</details>
