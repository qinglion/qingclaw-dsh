import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './TopUpButton.module.css'

/**
 * Open the provider's credit dashboard in the user's browser.
 * @param props - localized button copy supplied by the slot.
 * @returns the provider card's recharge action.
 */
export function TopUpButton({ t }: PropsLocale<'openclacky.billing'>) {
  return (
    <div className={css.topUp}>
      <Button size="sm" variant="outline" onClick={() => {
        window.open('https://www.openclacky.com/llm_keys', '_blank', 'noopener,noreferrer')
      }}>
        {t('topUp')}
      </Button>
    </div>
  )
}
