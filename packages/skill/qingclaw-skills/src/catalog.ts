/** Packaged descriptions and SHA-256 checksums. Regenerate with node scripts/index-assets.mjs. */
export const catalog = [
  {
    name: 'office',
    description: '制作、编辑和核验 Excel、PowerPoint、Word，读取表格和幻灯片，处理 PDF 表单、拆合与复杂表格。转换、渲染、重算前先加载。普通 Word 阅读用 read，PDF 文本提取用 parse_document。',
    files: {
      'SKILL.md': '45bbab829a9f366c3ed4a986c7f7e646866e294c8b135957972dc2bc8214a180',
      'docx.md': '44c35d37aab0c92c6ca72e58028ba8692757a59b6825dabe5744a237555ff87f',
      'check_word.py': 'f3ea2a10d985b7fb2a0709132c68f7d5edf8453bd00d91cba17892cff78eb731',
      'xlsx.md': '98f72f85ec32f92c60f2eb1b480c5da8914b2b8390a6ddefc39035c33c1b4e17',
      'verify.py': 'b681d9974942b356357ebbc50bfa36293792b48597834d8f7a319a1a62d3c4bb',
      'pptx.md': '1e597b9b460e335db3870b50c115ff4dca8ed5edfc2d5f9c4ba34c377d541bed',
      'inspect_slides.py': '0b9894f57a86587f0f27cc00bd5eda724616bff330164083caf6c2a7a1279fd5',
      'pdf.md': 'a44d98f0218016854628569521170958b9c0d4104ee4e8deeac164b2ab3211f6',
      'pdf_fields.py': '0f15aec7ff944a6bad20380ef5bf4ff32f7731f69fedccfa528f1b722bbd2bd8',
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
      'SKILL.md': 'b981f15a77feee65185c4760b0772a4fdf2d8ef2f052e49e78e4062f28f70384',
      'create_skill.py': 'ac2fd70240793259e105b3c82d2c1d1552b72385502d4d316bb93a41fa419a0a',
    },
  },
] as const
