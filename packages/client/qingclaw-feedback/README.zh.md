---
description: "青狮侧边栏的意见反馈入口、微信二维码和桌面端诊断导出功能。"
kind: "package-reference"
---

# 青狮反馈

[English](README.md) | 中文

## 概述

点击侧边栏底部的纸飞机图标打开“意见反馈”，微信扫码即可添加创始人。支持诊断导出的桌面版还可以在这里保存本机诊断报告。

## 目录

- [使用此包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用此包

插件将按钮注册在 `sidebar.footer.action`，将弹窗注册在 `shell.overlay`。点击关闭按钮、按 Escape 或点击遮罩关闭弹窗，焦点回到意见反馈按钮。二维码以 500 × 500 px 的 WebP 资源随包提供。

点击“导出客户端诊断”选择报告并保存到本机。桌面主进程负责系统对话框，反馈插件不会收到报告内容和文件路径。报告不含对话、附件或登录凭证。请先检查内容，再手动通过微信发送。客户端不会自动上传报告。

系统对话框关闭前，导出按钮保持禁用。如果对话框无法打开，反馈弹窗会提示重试。`qingclaw.feedback` 字典提供八种语言的界面文案。

<a id="model-experience"></a>
## 模型体验

无，打开意见反馈和导出报告都在本机完成。

#### KV Cache effect

不改变模型请求前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 二维码是静态包资源：更换联系方式需要替换 `src/client/assets/feedback-qrcode.webp`，所有用户看到同一张码。
- Web 版和不支持导出命令的桌面版只显示二维码及联系说明。

<a id="dev-note"></a>
### 开发备注

二维码资源通过包的 `./assets/*` 导出解析，因此用相对路径导入并输出到 `lib/assets/`；放在文档目录里的副本不会进入构建产物。
