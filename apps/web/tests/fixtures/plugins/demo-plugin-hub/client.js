/** Contribute enough actions to scroll several screens in the built client. */
window.__ModuleLoader__.load({
  id: '@fixture/plugin-hub',
  factory(require) {
    const { createElement } = require('react')
    const names = [
      ...Array.from({ length: 32 }, (_, i) => `文档工具 ${i + 1}`),
      '超长名称的插件需要在较窄的输入框中保持单行并且不能遮挡其他操作',
      '漫画生成器', '封皮生成器', '诉讼可视化', '本地 OCR（仅 Mac）', '本地 OCR（仅 Win）',
      '语音转文字', '制作幻灯片', '输出 Word 修订模式', '笔录生成器', '威科先行', '北大法宝',
    ]
    return {
      inject: ['qingclawPluginHub'],
      apply(ctx) {
        names.forEach((name, index) => {
          ctx.qingclawPluginHub.register({
            id: `demo-${index}`,
            label: () => name,
            icon: createElement('svg', { viewBox: '0 0 16 16', width: 16, height: 16 },
              createElement('path', { d: 'M2 1h8l4 4v10H2zM5 8h6M5 11h4', stroke: 'currentColor', fill: 'none' })),
            run: () => { document.body.dataset.pickedPlugin = name },
          })
        })
      },
    }
  },
})
