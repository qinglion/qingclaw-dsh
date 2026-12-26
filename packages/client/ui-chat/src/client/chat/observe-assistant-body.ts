/**
 * Observe the last settled Markdown block of the answer, excluding nested reasoning.
 * @param body - Mounted response container.
 * @param visible - Called once when the block intersects a visible document.
 * @returns React ref cleanup, or undefined for unsupported or empty replies.
 */
export function observeAssistantBody(body: HTMLElement, visible: () => void): (() => void) | undefined {
  if (typeof IntersectionObserver !== 'function') return
  const blocks = body.querySelectorAll<HTMLElement>(':scope > [data-text-interaction-source]')
  const block = blocks[blocks.length - 1]
  const target = block?.lastElementChild
  if (!block || !target) return
  const doc = body.ownerDocument
  let current: IntersectionObserver | undefined
  function stop(): void {
    current?.disconnect()
    current = undefined
    doc.removeEventListener('visibilitychange', watch)
  }
  function watch(): void {
    current?.disconnect()
    current = undefined
    if (doc.visibilityState !== 'visible' || !target) return
    current = new IntersectionObserver((entries, observer) => {
      const entry = entries.at(-1)
      if (current !== observer || doc.visibilityState !== 'visible' || !entry?.isIntersecting
        || entry.target !== target || entry.intersectionRect.width <= 0 || entry.intersectionRect.height <= 0
        || !target.isConnected || block.parentElement !== body || block.lastElementChild !== target
        || (typeof target.checkVisibility === 'function'
          && !target.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) return
      stop()
      visible()
    })
    current.observe(target)
  }
  doc.addEventListener('visibilitychange', watch)
  watch()
  return stop
}
