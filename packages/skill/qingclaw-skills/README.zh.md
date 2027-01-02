---
description: "青狮随客户端提供的 Office、前端设计和技能创建流程，含完整性检查与本地脚本。"
kind: "package-reference"
---

# @qinglion/dsh-qingclaw-skills

[English](README.md) | 中文

## 概述

青狮发行版挂载一个 [DSH Office 提供者](../skill-office/README.zh.md)，提供 Word、Excel、PowerPoint 和 PDF 指南。另有前端设计和项目技能创建两个独立技能。说明和脚本随客户端分发。宿主启动无需下载，也不写入用户的技能目录。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

「青狮插件·技能」按当前会话列出用户可调用的技能。点击「创建技能」会将内置助手命令和提示词追加到当前对话草稿。发送后，助手会引导你在当前项目的 `.dsh/skills/` 中创建技能。

本机个人技能位于 `$DSH_HOME/skills/`。附属脚本和资源需随原目录一起放置。停用时文件名会加上 `.qingclaw-disabled`，启用时恢复。在「我的」中点击删除并二次确认后，宿主只删除选中的指令文件，保留配套脚本和其他文件。

在工作会话中直接描述任务，或手动调用技能。

| 调用 | 示例 |
|---|---|
| `/office` | 检查合计是否漏掉末笔流水、排查幻灯片中残留的旧项目名，或在副本中填写 PDF 表单。 |
| `/qingclaw-frontend-design` | 设计支持筛选、适配手机的交互报告。 |
| `/qingclaw-skill-creator` | 把会议纪要流程整理成项目技能，测试触发条件。 |

读取 Word 用 `read` 打开原始路径。提取普通 PDF 文本时用 `parse_document`，遵循其本地处理或付费云 OCR 策略。渲染、转换和重算由宿主文档工具完成。

可按需用 `check_word.py` 检查 DOCX 内部引用、修订标记和节尺寸。仅做排版时可传 `--original 原稿.docx`，比对文字、表格边界、页眉页脚引用和媒体元数据。检查不渲染页面，不读取图片像素，无法确认实际分页、遮挡或所有样式。单个 XML 上限为 32 MiB，每份文件合计 64 MiB，超限返回 `incomplete`。

<a id="understand-the-implementation"></a>
## 理解实现

[青狮发行版](../../bundle/qingclaw/README.zh.md) 用 `qingclaw-skills` 替代原来的单独挂载，沿用 Python 环境选择，并指定本地 `assetRoot` 调用原有 Office 提供者。启动时若 Office 资源缺失或校验失败，回退到原版资源。显式指定的绝对路径 `assetRoot` 优先。将 `office` 加入 `disabledSkills` 可关闭增强功能，加入其他两个技能名称则隐藏对应技能。项目和个人技能沿用注册表的优先级。

更新前核对[上游版本和许可](assets/UPSTREAM.json)。指南根据 Anthropic 以 Apache 2.0 许可提供的技能改编。本地脚本沿用现有 Python 环境。审查改动后，在本目录运行 `node scripts/index-assets.mjs` 并检查生成的目录。使用桌面端 Python 运行 `python -I -B -m unittest discover -s tests` 检查脚本。

<a id="further-exploration"></a>
## 进一步探索

- [技能发现与优先级](../skill/README.zh.md)
- [文档操作](../../document/tool-document/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

### 技能目录和 Office 资源

#### 模型看到什么

目录提供三条摘要。加载 `office` 后，模型获得简短的任务指引，下一步可用文档工具。专项任务可按需从技能目录读取 `docx.md`、`xlsx.md`、`pptx.md` 或 `pdf.md`。

#### Token 影响

只有选中的技能正文和读取的参考文件会进入会话。专项任务可能增加一次读取。简单 Word 阅读沿用 Markdown 预览。

#### KV Cache 影响

技能正文追加到历史中。激活工具会改变原生工具列表或 PTC 绑定。禁用技能会改变下一次目录更新。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 表格的缓存值可能过期。可选的独立合计核对只支持单列数字常量。
- 幻灯片检查无法核实图片中的文字。PDF 字段校验完成后仍需目检填写页。
- 前端设计或技能创建的资源缺失或被改动时，对应技能加载失败后会隐藏，直到插件重新加载。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

脚本需要置于 Electron 归档外，以便 Python 读取技能说明中的物理路径。

</details>
