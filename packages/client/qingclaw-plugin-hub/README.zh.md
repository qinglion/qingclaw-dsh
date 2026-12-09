---
description: "青狮插件入口：把各平台插件的动作收进输入框旁的一个入口。"
kind: "package-reference"
---

# 青狮插件入口

[English](README.md) | 中文

## 概述

输入框工具行的左侧区域宽度固定，而以往每个需要在输入框旁放一键入口的平台插件，都会向 `conversation.input.left` 添加自己的单元，装一个插件就宽一分。本包在该区域只占用一个单元——“插件”入口，并把其它插件通过 `qingclawPluginHub` 客户端服务注册的条目渲染成菜单行。无论装了多少平台插件，这一行宽度都不变，插件也不必再直接操作宿主输入框。

## 目录

- [使用此包](#use-this-package)
- [平台插件入口规范](#the-platform-plugin-entry-rule)
- [从输入框单元迁移](#migrating-a-composer-entry)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用此包

插件挂载 `ctx.qingclawPluginHub`，并占用一个 `conversation.input.left` 单元（id 为 `qingclaw-plugin-hub`）。没有任何条目注册时该单元不渲染，因此不含平台插件的配置不会显示空集合。输入框这一行有空间时，入口显示图标与“插件”文案；行宽收紧到与旁边权限标签相同的临界值时，只保留图标。入口在输入框上方展开菜单，名称和插件提供的 16px 图标在同一行。按 Escape 或点击外部关闭菜单，方向键、Home、End 在行间移动，选中某行时先关闭菜单再执行动作，动作打开的面板或对话框因此接管焦点。

贡献方每个用户可见动作只注册一行数据。行本身不含渲染内容：菜单的结构、尺寸、焦点与本地化席位都由本包负责，这正是所有平台插件在界面上读作同一个集合的原因。

```ts client
import type { Context } from '@deepseek-ai/cordis'
import type { PluginHubItem } from '@qinglion/dsh-client-ui-qingclaw-plugin-hub/client'

export function registerPanel(
  ctx: Context,
  label: PluginHubItem['label'],
  openPanel: (sessionId: string) => void,
): void {
  ctx.inject(['qingclawPluginHub'], scope => scope.effect(() => scope.qingclawPluginHub.register({
    id: 'my-plugin.open',
    order: 100,
    label,
    run: ({ sessionId }) => openPanel(sessionId),
  })))
}
```

`id` 在这个入口内唯一，重复或为空会在注册时抛错。切换语言时，菜单会重新读取 `label`。既有插件仍可传入 `description` 字段。`run` 收到打开这个入口的会话；注册随贡献插件的 fiber 释放，动作抛出的错误报告到控制台且不会重新打开菜单。`qingclaw-plugin-hub` 这个 id 与对应 `conversation.input.left` 单元归本包所有。

<a id="the-platform-plugin-entry-rule"></a>
## 平台插件入口规范

平台插件通过这个入口贡献动作，而不再自行占用输入框插槽。创作者中心的发布页已经这样做：右栏页面保留，输入框里通过这个入口的一行进入。

1. 不要向 `conversation.input.left`、`conversation.input.right`、`conversation.input.dock`、`conversation.composer.dock`、`conversation.input.overlay` 注册插件自用的动作单元。
2. 每个用户可见动作通过 `ctx.qingclawPluginHub` 注册一行，给出稳定的 `id` 与解析后的标签。
3. 一级界面留在原位：工作台页面（`sidebar.panellist`）、右栏标签（`sidebar.right.pane.tab`）、设置分区和对话节点是目的地，不是这个入口的行。
4. 通过服务注册，不要注册进这个入口自身的插槽；该单元与菜单结构由本包负责。

<a id="migrating-a-composer-entry"></a>
## 从输入框单元迁移

目前占用输入框单元的插件，把动作收进一行即可。

```ts client
import type { Context } from '@deepseek-ai/cordis'
import type { PluginHubItem } from '@qinglion/dsh-client-ui-qingclaw-plugin-hub/client'

export function mountAction(ctx: Context, action: PluginHubItem, mountCell: () => () => void): void {
  const hub = ctx.get('qingclawPluginHub')
  ctx.effect(() => hub ? hub.register(action) : mountCell())
}
```

如果插件同时要装在没有这个入口的发行版上，可以保留该宿主的插槽单元，并在服务存在时补上这一行。服务缺失时 `ctx.get('qingclawPluginHub')` 返回 undefined；这个入口随青狮发行包提供，其组合顺序早于配置包，因此配置包里的插件在自己的 apply 阶段就能读到该服务。

<a id="model-experience"></a>
## 模型体验

无，这个入口只派发本地界面动作，不注册模型输入。

#### KV Cache effect

不改变模型请求前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 行是数据而非界面：贡献方无法在菜单内渲染自定义内容，更丰富的界面属于插件自己的面板或标签。
- 行的有无不随会话变化。暂时不能执行的动作由它自己的界面说明；插件在菜单打开期间卸载时，该行是静默空操作。
- 菜单没有插件管理入口，也没有每行的使用信息。
- 入口是输入框左区的一个单元；对左区另作布局的宿主（例如移动端编辑条）仍会得到该入口，但没有为它准备的专门布局。

<a id="dev-note"></a>
### 开发备注

服务测试检查菜单行的排序和卸载清理。入口测试覆盖键盘焦点、点击外部关闭，以及菜单关闭后执行插件动作。
