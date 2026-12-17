/** Regenerate the local catalog after reviewing changes to the packaged guides and helpers. */
import { hash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { parse } from 'yaml'
import { inspect } from 'node:util'

const catalog = []
for (const [name, resources] of [
  ['office', ['docx.md', 'check_word.py', 'xlsx.md', 'verify.py', 'pptx.md', 'inspect_slides.py', 'pdf.md', 'pdf_fields.py']],
  ['qingclaw-frontend-design', []],
  ['qingclaw-skill-creator', ['create_skill.py']],
]) {
  const files = {}
  let description
  for (const file of ['SKILL.md', ...resources]) {
    const data = await readFile(new URL(`../assets/${name}/${file}`, import.meta.url))
    files[file] = hash('sha256', data)
    if (file !== 'SKILL.md') continue
    const [, header, body] = data.toString().split(/^---\r?$/mu)
    const metadata = parse(header)
    if (metadata.name !== name || typeof metadata.description !== 'string' || !metadata.description.trim() || !body?.trim()) {
      throw new Error(`Check the name, description and instructions in ${name}/SKILL.md`)
    }
    description = metadata.description
  }
  catalog.push({ name, description, files })
}
const literal = inspect(catalog, { depth: null, breakLength: 100, compact: false })
  .replace(/([^,\[{])(?=\n *[}\]])/gu, '$1,')
await writeFile(new URL('../src/catalog.ts', import.meta.url),
  '/** Packaged descriptions and SHA-256 checksums. Regenerate with node scripts/index-assets.mjs. */\n'
  + 'export const catalog = ' + literal + ' as const\n')
