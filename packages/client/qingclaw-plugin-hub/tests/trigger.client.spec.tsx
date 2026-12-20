// @vitest-environment jsdom
/** The composer cell renders one trigger, one menu, and dispatches the picked row. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { PluginHubItem } from '../src/client/contract.ts'
import { PluginHubTrigger, type PluginHubTriggerProps } from '../src/client/PluginHubTrigger.tsx'

afterEach(cleanup)

const t = (key: string): string => key

/** Props with only the shares this component reads; the rest of the composed set is unused. */
function props(rows: readonly PluginHubItem[], run = vi.fn()): PluginHubTriggerProps {
  return {
    useItems: <S,>(select: (value: readonly PluginHubItem[]) => S): S => select(rows),
    run,
    t,
  } as PluginHubTriggerProps
}

const rows: readonly PluginHubItem[] = [
  {
    id: 'litigation', label: () => '诉讼可视化', description: () => '绘制诉讼图表',
    icon: <svg aria-label="图表"><rect width="16" height="16" /></svg>,
    run: vi.fn(),
  },
  { id: 'plain', label: () => 'Plain row', run: vi.fn() },
]

it('renders nothing while no platform plugin contributes a row', () => {
  const { container } = render(<PluginHubTrigger {...props([])} />)
  expect(container.firstChild).toBeNull()
})

it('shows each row’s icon and name without its description', () => {
  render(<PluginHubTrigger {...props(rows)} />)
  fireEvent.click(screen.getByRole('button', { name: 'trigger.label' }))
  expect(screen.getByRole('menu').textContent).toContain('menu.title')
  const illustrated = screen.getByRole('menuitem', { name: '诉讼可视化' })
  expect(illustrated.querySelector('svg')).not.toBeNull()
  expect(screen.getByRole('menuitem', { name: 'Plain row' })).toBeTruthy()
  expect(screen.queryByText('绘制诉讼图表')).toBeNull()
})

it('dispatches the picked row and closes before the action runs', () => {
  const run = vi.fn()
  render(<PluginHubTrigger {...props(rows, run)} />)
  fireEvent.click(screen.getByRole('button', { name: 'trigger.label' }))
  fireEvent.click(screen.getAllByRole('menuitem')[0]!)
  expect(run).toHaveBeenCalledExactlyOnceWith('litigation')
  expect(screen.queryByRole('menu')).toBeNull()
})

it('closes on Escape, returns focus to the trigger, and dismisses on an outside press', () => {
  render(<PluginHubTrigger {...props(rows)} />)
  const trigger = screen.getByRole('button', { name: 'trigger.label' })

  fireEvent.click(trigger)
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(trigger)

  fireEvent.click(trigger)
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('menu')).toBeNull()
})

const many = [
  ...rows,
  ...Array.from({ length: 6 }, (_, n) => ({ id: `row-${n}`, label: () => `工具 ${n}`, run: vi.fn() })),
  { id: 'ocr-win', label: () => '本地 OCR（仅 Win）', run: vi.fn() },
  { id: 'ocr-mac', label: () => '本地 OCR（仅 Mac）', run: vi.fn() },
]

it('keeps up to eight actions compact and follows changes to an open registry', () => {
  const { rerender } = render(<PluginHubTrigger {...props(many.slice(0, 8))} />)
  fireEvent.click(screen.getByRole('button', { name: 'trigger.label' }))
  expect(screen.queryByRole('searchbox')).toBeNull()
  expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0])
  rerender(<PluginHubTrigger {...props(many)} />)
  const field = screen.getByRole('searchbox')
  fireEvent.change(field, { target: { value: 'ocr' } })
  expect(screen.getAllByRole('menuitem').map(row => row.textContent)).toEqual(['本地 OCR（仅 Win）', '本地 OCR（仅 Mac）'])
  rerender(<PluginHubTrigger {...props(rows)} />)
  expect(screen.getByText('menu.empty')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'menu.clear' }))
  expect(screen.getAllByRole('menuitem')).toHaveLength(2)
  rerender(<PluginHubTrigger {...props([])} />)
  rerender(<PluginHubTrigger {...props(many)} />)
  expect(screen.queryByRole('menu')).toBeNull()
})

it('searches visible names, ignores descriptions and opens only the selected action', () => {
  const run = vi.fn()
  render(<PluginHubTrigger {...props(many, run)} />)
  const trigger = screen.getByRole('button', { name: 'trigger.label' })
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  const field = screen.getByRole('searchbox', { name: 'menu.search' })
  expect(document.activeElement).toBe(field)
  fireEvent.change(field, { target: { value: '绘制' } })
  expect(screen.getByText('menu.empty')).toBeTruthy()
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(run).not.toHaveBeenCalled()
  fireEvent.change(field, { target: { value: 'ＯＣＲ mac' } })
  expect(screen.getByRole('menuitem').textContent).toBe('本地 OCR（仅 Mac）')
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(run).toHaveBeenCalledExactlyOnceWith('ocr-mac')
  expect(screen.queryByRole('searchbox')).toBeNull()
  fireEvent.click(trigger)
  expect(screen.getAllByRole('menuitem')).toHaveLength(many.length)
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
  expect(document.activeElement).toBe(trigger)
})

it('leaves Chinese input confirmation to the IME, then lets the keyboard select a result', () => {
  const run = vi.fn()
  render(<PluginHubTrigger {...props(many, run)} />)
  fireEvent.click(screen.getByRole('button', { name: 'trigger.label' }))
  const field = screen.getByRole('searchbox')
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: '本地' } })
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
  fireEvent.compositionEnd(field)
  fireEvent.keyUp(field, { key: 'Enter' })
  expect(run).not.toHaveBeenCalled()
  fireEvent.keyDown(field, { key: 'ArrowUp' })
  const mac = screen.getByRole('menuitem', { name: '本地 OCR（仅 Mac）' })
  expect(document.activeElement).toBe(mac)
  fireEvent.click(mac)
  expect(run).toHaveBeenCalledExactlyOnceWith('ocr-mac')
})
