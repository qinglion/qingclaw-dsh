/** QingClaw policy for model-reported goal blocks. */
import type {} from '@deepseek-ai/dsh-goal'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { ToolGuard } from '@deepseek-ai/dsh-tools'
import { isPrimaryConversation } from './primary-conversation.ts'

// Match explicit session limits only. Disk space, account credit and tool failures can independently block work.
function claimsExhaustion(reason: string): boolean {
  return /(?:执行容量|上下文(?:窗口|容量|空间)?|剩余轮数|执行轮数|token\s*预算)已?(?:耗尽|不足|用完|满了?|不够|达到?上限|超限)/i.test(reason)
    || /(?:超[过出]|无法在|不能在|已达)(?:本次|当前|本)?(?:会话)?的?(?:剩余)?(?:执行容量|上下文(?:窗口|容量|上限)|轮数上限)/.test(reason)
    || /\b(?:insufficient|not enough|out of) (?:remaining )?(?:execution capacity|context window|token budget|goal rounds)\b/i.test(reason)
    || /\b(?:execution capacity|context window|token budget|goal rounds) (?:is |are )?(?:exhausted|full|insufficient)\b/i.test(reason)
}

/**
 * Remove this guard and its bundle registration when upstream tool-goal checks
 * model-reported exhaustion against live goal rounds and context pressure.
 * Upstream owns compaction, round-limit stops and human pause/resume throughout.
 * @param exec - model tool call before the goal mutation.
 * @returns A denial with live counts for an unsupported capacity claim, or undefined to defer to DSH.
 */
export const guardGoalCapacity: ToolGuard = (exec) => {
  if (exec.name !== 'update_goal' || !exec.toolStep) return
  const { agent } = exec
  const args = exec.arguments
  if (!agent || !isPrimaryConversation(agent.session)
    || !args || typeof args !== 'object' || !('action' in args) || args.action !== 'blocked'
    || !('blocked_reason' in args) || typeof args.blocked_reason !== 'string' || !claimsExhaustion(args.blocked_reason)) return

  const goal = agent.ctx.get('goals')?.get(agent)
  if (goal?.phase !== 'active' || goal.activation !== 'armed' || goal.roundsStarted >= goal.maxGoalRounds
    || !('goal_id' in args) || args.goal_id !== goal.id || !('revision' in args) || args.revision !== goal.revision) return

  // Re-read each call. A route change or compaction can change both values between steps.
  const meter = agent.ctx.get('tokenMeter')
  if (!meter) return
  const { pressureTokens, contextWindow } = meter.contextPressure(agent.session)
  if (pressureTokens === undefined || contextWindow === undefined || pressureTokens >= contextWindow
    || meter.measure(agent.session).totalTokens >= contextWindow) return
  return {
    info: { name: 'GoalCapacityError', code: 'QINGCLAW_GOAL_CAPACITY' },
    reason: `目标仍在进行。已启动 ${goal.roundsStarted}/${goal.maxGoalRounds} 轮，最近一次输入占用 ${pressureTokens}/${contextWindow} tokens。`
      + '请继续推进可验证的下一步。若确有持续阻塞，请仅报告已验证的具体障碍，不要用工作量推断容量耗尽。',
  }
}
