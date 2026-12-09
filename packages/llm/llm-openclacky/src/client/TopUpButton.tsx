import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'

function openCreditDashboard(): void {
  window.open('https://www.openclacky.com/llm_keys', '_blank', 'noopener,noreferrer')
}

/**
 * Open the provider's credit dashboard in the user's browser.
 * @param props - localized button copy supplied by the slot.
 * @returns the provider card's recharge action.
 */
export function TopUpButton({ t }: PropsLocale<'openclacky.billing'>) {
  return (
    <div data-provider-card-action="">
      <Button size="sm" variant="outline" onClick={openCreditDashboard}>
        {t('topUp')}
      </Button>
    </div>
  )
}
