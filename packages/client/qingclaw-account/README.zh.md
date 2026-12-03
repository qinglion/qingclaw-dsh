---
description: "青狮新会话行的方案胶囊、输入框上方的授权与额度提醒，以及侧栏底部的额度控件。"
kind: "package-reference"
---

# 青狮账号额度

[English](README.md) | 中文

## 概述

青狮龙虾在两处展示账号剩余额度：余额为空或即将用完时，输入框上方出现提醒横幅；侧栏底部有一个圆环控件，点开可看额度构成，反馈控件旁另有一个细线礼盒样式的特惠快捷入口，青色蝴蝶结、竖丝带与盖上的横丝带拼出人民币符号的感觉，直接打开用量页。账号的套餐显示在新会话控件旁，专业版临期或过期时输入框上方另有授权提醒。插件占用上游已经声明的 `conversation.hero.options`、`conversation.input.dock` 与 `sidebar.footer.action` 三个单元，因此不需要改动账号包。

## 目录

- [使用方式](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用方式

在 **设置 → 媒体模型** 可以分别选择官网上架的图片、视频和语音模型。新选择对所有会话生效。选择「官网默认」会跟随对应类型的默认模型。

插件从账号服务读取已登录账号：`accountUi` 提供登录态与 Platform 链接，`deepseek-account` 远程服务提供携带 `quotaRemaining`、`quotaTotal`、`trialTokens`、`topupTokens` 的资料。每次收到 `account-ui/change` 帧以及每次打开圆环菜单都会重新读取；读取失败时保留上一次结果。

余额为空、或降到上次充值以来授予额度的 5% 时显示横幅，按钮打开 Platform 充值页；圆环显示剩余占比，菜单以“额度”开头，列出总额度、可用额度与用量页入口，特惠快捷入口则一键打开该页，并使用 `offerEntry` 文案。两处侧栏控件只在已保存登录态时出现。文案来自 `qingclaw.account` 字典；日语、西班牙语、法语、德语、俄语、葡萄牙语回落到英文。

方案胶囊读取同一份资料里的 `plan`、`subscriptionEndsAt` 与 `subscriptionActive`：免费账号显示升级入口，团队账号只显示标签，未知或缺失的套餐不渲染。专业版在剩余十天之前只显示“专业版”，进入十天倒计时后显示剩余天数；已结束或已停用的授权显示为已到期。两处方案界面都打开 Platform 定价页，并在返回时重新读取账号。授权提醒复用额度横幅的样式，额度横幅在场时让位，输入框上方不会叠两条。

<a id="model-experience"></a>
## 模型体验

无，两处界面只读取账号事实并渲染本地文案。

#### KV Cache 影响

不改变任何模型请求前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 额度数字来自资料读取，网关上报小数时这里取整显示，网关侧仍保留精确值。
- 输入框横幅不知道原生 Platform 页面是否盖住了输入框；账号包内的旧实现用页面声明做过这个判断。
- 倒计时按渲染时的资料快照计算，窗口跨过午夜且一直空闲时，要等下一次账号帧或重新渲染才会更新天数。

<a id="dev-note"></a>
### 开发备注

所有界面都渲染额度 store 发布的资料，不持有自己的格式；胶囊、授权提醒与额度横幅共用的两个判断放在 `plan-state.ts` 与 `quota-warning.ts`。工作台门禁在 Host 侧套用同一条授权规则，改动这条规则要同时改两端。
