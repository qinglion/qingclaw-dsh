/** Packaged descriptions and SHA-256 checksums. Regenerate with node scripts/index-assets.mjs. */
export const catalog = [
  {
    name: 'office',
    description: '制作、编辑和核验 Excel、PowerPoint、Word，读取表格和幻灯片，处理 PDF 表单、拆合与复杂表格。转换、渲染、重算前先加载。普通 Word 阅读用 read，PDF 文本提取用 parse_document。',
    files: {
      'SKILL.md': '45bbab829a9f366c3ed4a986c7f7e646866e294c8b135957972dc2bc8214a180',
      'docx.md': '44c35d37aab0c92c6ca72e58028ba8692757a59b6825dabe5744a237555ff87f',
      'check_word.py': 'f3ea2a10d985b7fb2a0709132c68f7d5edf8453bd00d91cba17892cff78eb731',
      'xlsx.md': '533b8510a8ec23884e18a9ea09107b78d783584236c55992db71895bc1250b2a',
      'verify.py': 'da5f279e13a7c1966614823528bd70b6edf3ad79d3a5977ffeae25d891202ba1',
      'pptx.md': '1e597b9b460e335db3870b50c115ff4dca8ed5edfc2d5f9c4ba34c377d541bed',
      'inspect_slides.py': '0b9894f57a86587f0f27cc00bd5eda724616bff330164083caf6c2a7a1279fd5',
      'pdf.md': 'd007f418e0835d6badeab95e0de96d0a9204f42c5d7c8696028b658f425bb537',
      'pdf_fields.py': '27c1f0b8861d393c145d6c22e360174d07812d77d6f2958e51078b47289e2518',
    },
  },
  {
    name: 'qingclaw-frontend-design',
    description: '设计或重做网站、交互报告、工作台和前端组件的视觉层次、排版及交互。适用于实际界面设计，普通文档与幻灯片沿用各自流程。',
    files: {
      'SKILL.md': 'e1f3da40d4cc608b0f9441c6b56bac2ddd043b48f29665d3976d7631c75d9f64',
    },
  },
  {
    name: 'qingclaw-skill-creator',
    description: '创建、改进和评测可复用的本地技能（skill-creator），将工作流程整理成 SKILL.md，优化触发描述与执行效果。发布已有技能走独立发布流程。',
    files: {
      'SKILL.md': 'c58991eecec8991ad56aa92d0b34d12e91f67ebbcd7388e7f8af695370666433',
      'create_skill.py': '8a7f98e400eb02c370e4b0768b6c38a777a37513c13149b4711413ee9319822f',
    },
  },
] as const
