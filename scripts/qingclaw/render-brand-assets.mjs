/**
 * Render the QingClaw tile icon and every bitmap derived from it.
 *
 * The distribution draws one tile (teal field, yellow mark) wherever a surface
 * carries its own background: the application icon of each platform, the tray
 * bitmap and the installer's brand bitmaps. Surfaces that sit on the product's
 * own background keep the flat teal/slate mark (`welcome-brand.svg`), so this
 * script owns only the tile.
 *
 * Run from the repository root: `node scripts/qingclaw/render-brand-assets.mjs`.
 * @module scripts/qingclaw/render-brand-assets
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
// sharp ships with the Desktop workspace; the repository root has no graphics dependency of its own.
const sharp = createRequire(join(root, 'apps/desktop/package.json'))('sharp')

/** Canonical tile artwork: the product icon every background surface shows. */
const TILE = join(root, 'assets/branding/desktop/icon-tile.png')

/** Finder and the Dock display the entire legacy ICNS canvas, including its margins. */
const MAC_ICON = join(root, 'assets/branding/desktop/icon-macos.png')

/** Installer artwork directory, named as the upstream preparation step expects. */
const INSTALLER = join(root, 'assets/branding/installer')

/** Tray icon path; Windows picks a bitmap by display scale. */
const TRAY = join(root, 'assets/branding/desktop/tray-windows.ico')

/** Edge lengths bundled in the tray icon, from 100 % through 400 % display scale. */
const TRAY_SIZES = [16, 20, 24, 32, 40, 48, 64]

/** Brand area of the installer window: 600x196 logical pixels, doubled for high-DPI displays. */
const BRAND = { width: 600, height: 196, tile: 140 }

/** Uninstaller sidebar: the upstream light panel with the tile centered in it. */
const SIDEBAR = { width: 164, height: 314, tile: 96, background: '#f5f6f8' }

/**
 * Render the tile at one edge length.
 * @param edge - Rendered edge in pixels.
 * @returns PNG bytes of the tile.
 */
async function renderTile(edge) {
  return sharp(TILE).resize(edge, edge, { fit: 'contain' }).png().toBuffer()
}

/**
 * Compose the tile centered on a canvas.
 * @param canvas - Output size in pixels.
 * @param tile - PNG bytes of the rendered tile.
 * @param background - Flat background color; omit for transparency.
 * @returns the composed PNG bytes.
 */
async function compose(canvas, tile, background) {
  const { width = 0, height = 0 } = await sharp(tile).metadata()
  return sharp({ create: { ...canvas, channels: 4, background: background ?? { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: tile, left: Math.round((canvas.width - width) / 2), top: Math.round((canvas.height - height) / 2) }])
    .png()
    .toBuffer()
}

/**
 * Pack PNG bitmaps into one ICO file.
 * @param entries - Bitmaps in ascending edge length.
 * @returns the ICO bytes.
 */
function packIco(entries) {
  const header = Buffer.alloc(6 + 16 * entries.length)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(entries.length, 4)
  let offset = header.length
  entries.forEach((entry, index) => {
    const at = 6 + 16 * index
    header.writeUInt8(entry.size % 256, at)
    header.writeUInt8(entry.size % 256, at + 1)
    header.writeUInt8(0, at + 2)
    header.writeUInt8(0, at + 3)
    header.writeUInt16LE(1, at + 4)
    header.writeUInt16LE(32, at + 6)
    header.writeUInt32LE(entry.png.length, at + 8)
    header.writeUInt32LE(offset, at + 12)
    offset += entry.png.length
  })
  return Buffer.concat([header, ...entries.map(entry => entry.png)])
}

await mkdir(INSTALLER, { recursive: true })

// Packaging applies the checked-in PNG before the desktop dependencies are installed.
await writeFile(MAC_ICON, await compose({ width: 1024, height: 1024 }, await renderTile(824)))
console.log(`render-brand-assets: ${relative(root, MAC_ICON)}`)

const trayEntries = []
for (const size of TRAY_SIZES) trayEntries.push({ size, png: await renderTile(size) })
await writeFile(TRAY, packIco(trayEntries))
console.log(`render-brand-assets: ${relative(root, TRAY)} (${TRAY_SIZES.join(', ')})`)

// The 1x and 2x bitmaps differ only in resolution; both installer themes show the same tile.
for (const [name, scale] of [['brand.png', 1], ['brand-2x.png', 2], ['brand-dark.png', 1], ['brand-dark-2x.png', 2]]) {
  const canvas = { width: BRAND.width * scale, height: BRAND.height * scale }
  const bytes = await compose(canvas, await renderTile(BRAND.tile * scale))
  await sharp(bytes).toFile(join(INSTALLER, name))
  console.log(`render-brand-assets: installer/${name}`)
}

const sidebar = await compose(
  { width: SIDEBAR.width, height: SIDEBAR.height },
  await renderTile(SIDEBAR.tile),
  SIDEBAR.background,
)
await sharp(sidebar).toFile(join(INSTALLER, 'uninstaller-sidebar.png'))
console.log('render-brand-assets: installer/uninstaller-sidebar.png')
