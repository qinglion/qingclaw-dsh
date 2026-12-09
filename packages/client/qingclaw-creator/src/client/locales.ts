/** Namespace for Creator center messages. */
export const NS = 'qingclaw.creator'
/** Simplified Chinese Creator center messages. */
export const zh = {
  local: '本机项目', noWorkspaces: '还没有工作区，请先打开一个目录。',
  unrecognizedRoot: '会话目录的根目录未识别到插件。',
  scanFailed: '部分工作区读取失败，可刷新重试。',
  center: '创作者中心', packages: '我的插件', publish: '发布',
  publishTitle: '青狮插件发布',
  publishDescription: '把这个会话目录里的插件包发布到青狮 npm',
  publishDirectory: '子目录，如 dsh-codex', publishUse: '使用该目录', publishChange: '更换目录',
  publishSource: '解析目录', publishReadFailed: '无法读取这个会话的目录，可刷新重试。',
  publishNext: '发布将递增到',
  publishPrompt: '请使用 qingclaw-plugin-publish 技能发布这个包：{bump}，构建并测试，打包后用 qingclaw_publish_package 发布新版本，发布成功后提交并推送版本改动。目标包信息：{target}',
  publishBump: '先把版本号递增（用户指定了版本号时按用户说的）',
  publishBumpPatch: '先把版本号按 patch 递增到 {next}（用户指定了版本号或要求 minor / major 时按用户说的）',
  publishDirectoryHint: '填写包所在的子目录（相对会话目录），可写成 dsh-codex、./dsh-codex 或 .。',
  publishRootWarning: '读取根目录清单失败，仍可直接指定包目录：',
  publishList: '申请上架',
  noticeReadFailed: '读取失败', noticeListingRefused: '上架申请被拒绝',
  publishMissing: '该目录里没有可发布的插件包。', publishDirectoryMissing: '这个子目录不存在，请检查相对路径：',
  publishEmpty: '已注册的工作区里没有找到可发布的插件包。',
  reload: '刷新', history: '版本历史', packageListEmpty: '你还没有发布到青狮 npm 的包。', loading: '加载中…',
  marketVersion: '市场当前', request: '申请上架',
  unlisted: '未申请', pending: '待审核', publishing: '上架中', published: '已上架', superseded: '历史版本', rejected: '已退回',
  failed: '上架失败', delisted: '已下架', back: '返回我的插件', submitted: '已提交上架申请',
  versionBlocked: '已有同级或更高版本上架，无法上架此版本', highestListed: '历史最高上架版本',
  loadFailure: '暂时无法读取创作者数据，请稍后刷新。',
}
/** Message keys used by the Creator center views. */
export type CreatorKey = keyof typeof zh
/** English Creator center messages. */
export const en: Record<CreatorKey, string> = {
  local: 'Local projects', noWorkspaces: 'No workspaces yet. Open a directory first.',
  unrecognizedRoot: 'No plugin was found at the root of the session directory.',
  scanFailed: 'Some workspaces could not be read. Refresh to retry.',
  center: 'Creator center', packages: 'My plugins', publish: 'Publish',
  publishTitle: 'Publish a QingClaw plugin',
  publishDescription: 'Publish the plugin package of this session directory to QingClaw npm',
  publishDirectory: 'Subdirectory, for example dsh-codex', publishUse: 'Use this directory', publishChange: 'Change directory',
  publishSource: 'Directory', publishReadFailed: 'This session directory could not be read. Refresh to retry.',
  publishNext: 'Publishes as',
  publishPrompt: 'Use the qingclaw-plugin-publish skill to publish this package. {bump} Build and test the package, then pack it and use qingclaw_publish_package to publish the new version. After publishing succeeds, commit and push the version changes. Target package: {target}',
  publishBump: 'First bump the version, using the version the user specified if provided.',
  publishBumpPatch: 'First bump the patch version to {next}, unless the user specified a version or requested a minor or major bump.',
  publishDirectoryHint: 'Name the subdirectory that holds the package relative to the session directory: dsh-codex, ./dsh-codex, or .',
  publishRootWarning: 'The root manifest could not be read; name the package directory instead:',
  publishList: 'Request listing',
  noticeReadFailed: 'Could not read', noticeListingRefused: 'The listing request was refused',
  publishMissing: 'That directory holds no publishable plugin package.', publishDirectoryMissing: 'That subdirectory does not exist. The path checked was',
  publishEmpty: 'No publishable plugin package was found in the registered workspaces.',
  reload: 'Refresh', history: 'Version history', packageListEmpty: 'You have not published any packages to the QingClaw registry yet.', loading: 'Loading…',
  marketVersion: 'Market version', request: 'Request listing',
  unlisted: 'Not submitted', pending: 'In review', publishing: 'Listing in progress', published: 'Listed', superseded: 'Superseded', rejected: 'Returned',
  failed: 'Listing failed', delisted: 'Delisted', back: 'Back to my plugins', submitted: 'Listing requested',
  versionBlocked: 'A release with the same or higher version precedence has already been listed.', highestListed: 'Highest listed version',
  loadFailure: 'Creator data is unavailable. Refresh to try again.',
}
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'qingclaw.creator': CreatorKey }
}
