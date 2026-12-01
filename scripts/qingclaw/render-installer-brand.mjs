/**
 * Render the Windows installer artwork from the shipped brand mark.
 *
 * The upstream installer draws a brand bitmap on its welcome and progress pages.
 * QingClaw keeps that layout and replaces only the artwork: the bitmaps are the
 * product mark from `assets/branding/desktop/welcome-brand.svg`, the same vector
 * the first-run window shows. The outputs are committed because packaging copies
 * PNGs, and the Windows preparation step rasterizes them into BMPs.
 *
 * Run from the repository root: `node scripts/qingclaw/render-installer-brand.mjs`.
 * @module scripts/qingclaw/render-installer-brand
 */
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
// sharp ships with the Desktop workspace; the repository root has no graphics dependency of its own.
const sharp = createRequire(join(root, 'apps/desktop/package.json'))('sharp')

/** Centered brand strip holding the product mark on a transparent background. */
const SOURCE = join(root, 'assets/branding/desktop/welcome-brand.svg')

/** Output directory holding the installer bitmaps, named as the upstream installer expects. */
const OUTPUT = join(root, 'assets/branding/installer')

/** Brand area of the installer window: 600x196 logical pixels, doubled for high-DPI displays. */
const BRAND = { width: 600, height: 196, mark: 140 }

/** Uninstaller sidebar: the upstream light panel with the mark centered in it. */
const SIDEBAR = { width: 164, height: 314, mark: 104, background: '#f5f6f8' }

/**
 * Rasterize the mark itself: the source strip is mostly transparent padding.
 * @param height - Rendered mark height in pixels.
 * @returns PNG bytes of the trimmed, centered mark.
 */
async function renderMark(height) {
  return sharp(SOURCE, { density: 384 }).trim().resize({ height, fit: 'inside' }).png().toBuffer()
}

/**
 * Compose one canvas holding the mark centered.
 * @param canvas - Output size in pixels.
 * @param mark - PNG bytes of the rendered mark.
 * @param background - Flat background color; omit for transparency.
 * @returns the composed PNG bytes.
 */
async function compose(canvas, mark, background) {
  const { width = 0, height = 0 } = await sharp(mark).metadata()
  return sharp({ create: { ...canvas, channels: 4, background: background ?? { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: mark, left: Math.round((canvas.width - width) / 2), top: Math.round((canvas.height - height) / 2) }])
    .png()
    .toBuffer()
}

/**
 * Write one bitmap into the installer artwork directory.
 * @param name - File name the installer preparation step looks for.
 * @param bytes - PNG bytes.
 */
async function write(name, bytes) {
  await sharp(bytes).toFile(join(OUTPUT, name))
  console.log(`render-installer-brand: ${name}`)
}

await mkdir(OUTPUT, { recursive: true })

// The 1x and 2x bitmaps differ only in resolution, and both themes share one mark:
// the brand inks read on the white and the #151517 window alike.
for (const [name, scale] of [['brand.png', 1], ['brand-2x.png', 2], ['brand-dark.png', 1], ['brand-dark-2x.png', 2]]) {
  const canvas = { width: BRAND.width * scale, height: BRAND.height * scale }
  await write(name, await compose(canvas, await renderMark(BRAND.mark * scale)))
}

await write('uninstaller-sidebar.png', await compose(
  { width: SIDEBAR.width, height: SIDEBAR.height },
  await renderMark(SIDEBAR.mark),
  SIDEBAR.background,
))
