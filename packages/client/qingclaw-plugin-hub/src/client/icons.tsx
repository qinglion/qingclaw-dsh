import type { ReactElement } from 'react'

/**
 * Outline glyph for the composer's 插件 entry: a puzzle piece, the plugin mark.
 * @param props.size - edge length in pixels; the composer tool row uses 16.
 * @returns the inline SVG glyph in `currentColor`.
 */
export function PluginHubIcon({ size = 16 }: { size?: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      <path d="M6.3 2.4a1.2 1.2 0 0 1 2.4 0v.8h2.3c.55 0 1 .45 1 1v2.2h.8a1.2 1.2 0 0 1 0 2.4h-.8v2.3c0 .55-.45 1-1 1H8.7v-.8a1.2 1.2 0 0 0-2.4 0v.8H4c-.55 0-1-.45-1-1V9.6h.8a1.2 1.2 0 0 0 0-2.4H3V4.2c0-.55.45-1 1-1h2.3z" />
    </svg>
  )
}
