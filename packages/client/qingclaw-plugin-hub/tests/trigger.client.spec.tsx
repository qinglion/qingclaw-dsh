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
  { id: 'litigation', label: () => '诉讼可视化', description: () => '绘制诉讼图表', run: vi.fn() },
  { id: 'plain', label: () => 'Plain row', run: vi.fn() },
]

it('renders nothing while no platform plugin contributes a row', () => {
  const { container } = render(<PluginHubTrigger {...props([])} />)
  expect(container.firstChild).toBeNull()
})

it('opens one menu listing every row with its label and description', () => {
  render(<PluginHubTrigger {...props(rows)} />)
  fireEvent.click(screen.getByRole('button', { name: 'trigger.label' }))
  expect(screen.getByRole('menu').textContent).toContain('menu.title')
  const items = screen.getAllByRole('menuitem')
  expect(items.map(item => item.textContent)).toEqual(['诉讼可视化绘制诉讼图表', 'Plain row'])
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
