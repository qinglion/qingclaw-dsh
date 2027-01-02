import type { KeyboardEvent, ReactNode } from 'react'
import css from './WorkbenchPage.module.css'

interface TabOption<Value extends string> {
  value: Value
  label: string
  icon?: ReactNode
  count?: number
}

/**
 * Render the page navigation or a category strip with the same keyboard behavior.
 * @param props - controlled selection and the id prefix shared with its panel.
 * @returns the named tab list with one keyboard focus target.
 */
export function WorkbenchTabs<Value extends string>({ id, label, value, options, onChange, disabled, primary }: {
  id: string
  label: string
  value: Value
  options: readonly TabOption<Value>[]
  onChange: (value: Value) => void
  disabled?: boolean
  primary?: boolean
}): ReactNode {
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const length = options.length
    let next: number
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % length; break
      case 'ArrowLeft': next = (index + length - 1) % length; break
      case 'Home': next = 0; break
      case 'End': next = length - 1; break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    const item = options[next]
    if (item && value !== item.value) {
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]').item(next).focus()
      onChange(item.value)
    }
  }
  return <div role="tablist" aria-label={label} className={primary ? css.sections : css.categories}>
    {options.map((item, index) => <button key={item.value} type="button" role="tab"
      id={`${id}-${item.value}`} aria-controls={`${id}-${item.value}-panel`} disabled={disabled}
      tabIndex={item.value === value ? 0 : -1} aria-selected={item.value === value}
      onKeyDown={(event) => { move(event, index) }}
      onClick={() => { if (item.value !== value) onChange(item.value) }}>
      {item.icon}{item.label}
      {item.count !== undefined && item.count > 0 && <span aria-hidden="true" className={css.count}>{item.count}</span>}
    </button>)}
  </div>
}
