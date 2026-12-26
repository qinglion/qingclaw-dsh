// @vitest-environment jsdom
/** Exercise visibility against actual settled Markdown and its React ref cleanup. */
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { AssistantMarkdown } from '../src/client/chat/AssistantMarkdown.tsx'
import { observeAssistantBody } from '../src/client/chat/observe-assistant-body.ts'
import { useDisclosure } from '../src/client/chat/use-disclosure.ts'
import { useSearchableHidden } from '../src/client/chat/searchable-hidden.ts'
import { zh } from '../src/client/locale.ts'
import { useDetailedPresentation } from './presentation-fixture.client.ts'
import { unusedImageLoader } from './reasoning-component-fixture.tsx'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function fixture() {
  const visible = vi.fn()
  const observers: Observer[] = []
  class Observer {
    readonly disconnect = vi.fn()
    target?: Element
    constructor(readonly notify: IntersectionObserverCallback) { observers.push(this) }
    observe(target: Element) { this.target = target }
    intersect(width = 40, height = 20) {
      const intersectionRect = new DOMRect(0, 0, width, height)
      this.notify([{
        target: this.target!, isIntersecting: true, intersectionRect, intersectionRatio: 1,
        rootBounds: null, boundingClientRect: intersectionRect, time: performance.now(),
      }], this)
    }
    readonly root = null
    readonly rootMargin = '0px'
    readonly scrollMargin = '0px'
    readonly thresholds = [0]
    takeRecords() { return [] }
    unobserve() {}
  }
  vi.stubGlobal('IntersectionObserver', Observer)
  const renderAnswer = (streaming = false) => render(
    <AssistantMarkdown renderSlot={() => null} useDisclosure={useDisclosure} useGroupAction={useSearchableHidden}
      usePresentation={useDetailedPresentation} t={makeTranslate(zh, commonZh)} loadImage={unusedImageLoader}
      blocks={[{ kind: 'text', text: 'First block' }, { kind: 'text', text: 'Opening paragraph\n\nFinal paragraph' }]}
      textInteractionSource={!streaming} streaming={streaming}
      bodyRef={body => body ? observeAssistantBody(body, visible) : undefined} />,
  )
  return { observers, visible, renderAnswer }
}

it('requires the final paragraph to intersect a visible document, and reports once', () => {
  const { observers, visible, renderAnswer } = fixture()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const view = renderAnswer()
  expect(observers).toHaveLength(0)
  visibility.mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  const first = observers[0]!
  expect(first.target).toBe(view.getByText('Final paragraph'))
  first.intersect(0)
  visibility.mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  first.intersect()
  visibility.mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  first.intersect()
  expect(visible).not.toHaveBeenCalled()
  observers[1]!.intersect()
  observers[1]!.intersect()
  expect(visible).toHaveBeenCalledOnce()
  expect(observers[1]!.disconnect).toHaveBeenCalledOnce()
})

it('checks CSS visibility when supported and keeps intersection as the fallback', () => {
  const { observers, visible, renderAnswer } = fixture()
  const last = renderAnswer().getByText('Final paragraph')
  Object.defineProperty(last, 'checkVisibility', { configurable: true, value: () => false })
  observers[0]!.intersect()
  expect(visible).not.toHaveBeenCalled()
  Object.defineProperty(last, 'checkVisibility', { value: undefined })
  observers[0]!.intersect()
  expect(visible).toHaveBeenCalledOnce()
})

it('ignores streamed output, unsupported browsers and late callbacks after unmount', () => {
  const { observers, visible, renderAnswer } = fixture()
  renderAnswer(true).unmount()
  expect(observers).toHaveLength(0)
  renderAnswer().unmount()
  observers[0]!.intersect()
  expect(observers[0]!.disconnect).toHaveBeenCalledOnce()
  vi.stubGlobal('IntersectionObserver', undefined)
  renderAnswer()
  expect(visible).not.toHaveBeenCalled()
})
