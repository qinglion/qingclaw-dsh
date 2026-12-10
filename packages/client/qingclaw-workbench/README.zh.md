---
description: "从 DSH 侧栏浏览并安装青狮插件。"
kind: "package-reference"
---

# @qinglion/dsh-qingclaw-workbench

[English](README.md) | 中文

## 概述

从侧栏的「青狮插件」进入目录。在「市场」「我的收藏」「已安装」中，可以按名称、包名、作者或分类搜索。点击搜索框旁的「试验性插件」进入试验性插件列表，点击列表的返回按钮可回到青狮插件目录。

点击卡片查看插件简介和截图，点击任意截图可放大查看。从插件详情返回时，目录会保留原先的标签页、搜索词和分类筛选。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在产品包中启用 Host 插件并加载其 Client 组件。Host 从 `QINGCLAW_PLATFORM_ORIGIN` 指定的官网读取 `/workbenches/index.json`，默认官网是 `https://qingclaw.com`。每个条目指定 `https://npm.qingclaw.com/` 中一个 `@qinglion` 包的确切版本，以及它打开主面板时使用的 `panelId`。该私有 npm 只对持有有效专业版授权的账号开放（`plan` 为 `pro`、未到期，且钱包里仍有对应的订阅）：免费账号拿不到读取授权，Host 也就换不到那个短期 npm 令牌，因此读不了工作台 README、也无法通过原生插件管理器安装。免费账号仍可浏览目录和查看公开的预览图。已登录但没有有效授权时，市场卡片把「安装」换成「升级到专业版」，点击打开官网首页的专业版价格区块（与账号里的充值页分开），返回后重新读取授权，授权生效后同一张卡片即可安装或更新。读取 README 或安装被拒绝时仍会提示需要专业版。令牌只留在 Host 进程内。插件注册对应的 `main` 面板后即可直接打开。已安装且已加载的面板会自动出现在侧栏，可通过侧栏自带的按钮固定或隐藏。开启缓存后，客户端离线时可用同一官网上次通过校验的目录恢复已有面板。安装新工作台需要在线目录。

安装并启用的插件在卡片和详情页显示「已安装」。有新版本时，可通过更新操作用同一私服安装新版本。停用的插件显示「已停用」。详情页提供启用开关和带确认的卸载操作。卸载完成后目录立即更新。操作失败以浮窗提示，目录加载失败时可在列表重试。

青狮保留包名已有其他来源的安装时，可点击「安装官方版本」，将当前配置切换到目录发布的版本。插件管理器会在替换前核对当前来源，并保留原有本地插件文件和工作区。使用保留包名并按版本从 registry 安装的历史版本可以通过目录更新。自行开发的独立插件应使用不同的包名。

插件目录会用运行中的内核版本检查上架版本声明的 `engines.dsh` 范围。客户端低于要求时，请先升级青狮龙虾，仍兼容的已装插件可以继续使用。客户端升级后，已装插件如不兼容会保留在本地。若有支持当前客户端的新版插件，可从卡片更新；若上架版本也不兼容，卡片显示「等待插件适配」，点击插件名称可查看具体版本要求。目录缺少声明时，宿主会从同一官网的公开插件索引按包名、私服和确切版本补全。安装和启用时，插件管理器仍会检查实际插件。

安装与更新在 Host 内运行，状态保存在客户端 store 中：切换页面或重载客户端不会中断安装，也不会丢失进度。运行期间卡片与详情页在操作按钮上方显示一行阶段：阶段文字（「安装中」「启用中」）加一条不确定态进度条。这里不显示百分比，因为 pnpm 没有可作分母的总数：`Progress: resolved, reused, downloaded, added` 统计的是当前已解析的包数，按它算出的比例会随依赖图增长而回退，在绝大多数包都被复用时长期贴近 0，只在结束时才到 100。安装途中挂载的客户端通过 `getActiveInstalls()` 接管该安装，并等待管理器的 `waitForInstall(requestId)`，而不是再发起一次安装；发起安装的客户端提供的 `requestId` 用于关联管理器的 `install-state` 事件。

插件可以用同一个 ID 注册 `main` 主面板和 `sidebar.panellist` 侧栏入口，方便在本地打开。把这个 ID 填入 `package.json` 的 `qingclaw.workbench.panelId`。已上架的插件如果只注册了主面板，目录会为它补上侧栏入口。通过其他位置提供入口的插件可以省略 `panelId`。

每个上架版本都要在 `qingclaw` 中声明目录元数据：多语言的 `name` 与 `description`（当前必须提供中文 `zh`）；工作台还要提供 `workbench.icon` 和至少两张 `workbench.previews` 图片路径。图片随包分发（例如 `./assets/workbench/icon.svg`），图标和预览图可以是目录能提供的任意图片类型，包括 SVG、PNG、WebP 与 JPEG；创作者不需要官网仓库的写权限；上架时官网把图片存进配置好的对象存储（生产是 COS），目录从那里提供。缺少声明的字段或文件时上架申请会被拒绝并指出缺的是什么，目录按该版本声明的 `iconUrl` 与 `previews` 让侧栏入口和详情页展示它们。

版本还可以在 `qingclaw.links` 里声明最多 8 个相关资源链接（例如视频号内容）。链接可以只写网址，由发布时读取页面的标题和封面；也可以写成 `{ "url", "title", "image" }` 对象，从包里提供标题和封面——视频号这类页面不返回可读的预览信息，就需要这样写。详情页据此显示一张可点开原网页的资源卡片。

构建好插件后，打开「设置 → 插件管理 → 添加插件」，输入本地包目录的绝对路径并安装，然后从侧栏打开验证。需要分发时，可以用青狮的发布技能将插件发布到私有 npm。在「创作者中心 → 我的插件」选择已发布的版本申请上架，管理员审核后，该版本会进入青狮插件目录。[插件示例](https://github.com/qinglion/dsh-media-desk)

已有集成可以继续调用 `getFeed(refresh)` 读取 Feed v1，默认地址为 `https://qingclaw.com/api/workbench-feed`。刷新失败时，该接口可返回上次通过校验的内容。将 `cacheFile` 配置为仅当前用户可访问的绝对路径，即可跨重启保留这份缓存。`feedUrl` 可覆盖旧版 Feed 的地址。目录和 Feed 共用 `cacheTtlMs`、`fetchTimeoutMs` 和 `maxResponseBytes` 配置。`registry` 指定目录条目必须匹配的私有 npm，默认 `https://npm.qingclaw.com/`；只有该部署同时签发读取授权时，才应指向别的私服。

<a id="model-experience"></a>
## 模型体验

无。浏览和安装工作台只会更新目录与本机插件状态。

#### KV Cache 影响

无。读取目录或 Feed 不会增加模型请求的 token 数。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 读取工作台 README 与安装都需要有效的专业版授权：`plan` 必须是 `pro`、未到期，并且钱包里仍有对应的订阅，所以只改授权记录不会放行。免费账号拿不到私有 npm 的读取凭据，因此市场卡片提供升级入口并打开订阅页，而不是重试。
- 收藏保存在当前客户端的浏览器本地存储中。
- 需要重启时，「已安装」状态附带重启提示。
- 青狮插件目录根据配置保存的安装包地址识别并管理从青狮私服安装的版本。本地安装可在插件设置中管理。
- 未声明 `panelId` 的插件由其客户端组件注册自己的打开入口。

<a id="dev-note"></a>
### 开发备注

读取工作台目录请调用 `getWorkbenchCatalog(refresh)`。展示学习内容的已有集成依赖 `getFeed(refresh)` 的响应格式，后续修改应保持兼容。安装与更新由 `installWorkbench(name, version, requestId)`、`updateWorkbench(name, version, requestId)` 在 Host 内完成，npm 令牌不进入浏览器；调用方的 `requestId` 用于管理器的进度事件与恢复，`getActiveInstalls()` 列出 Host 仍在运行的安装，供重载后的客户端接管。`getWorkbenchReadme(name, version, language)` 使用同一令牌读取压缩包。产品内的其他 Host 插件通过 `registryAuthorization(registry)` 读取私服，该接口返回账号令牌且不进入 Remote 接口。卸载过程中 pnpm 校验私服依赖时，Host 插件管理器复用同一份短时读授权。
