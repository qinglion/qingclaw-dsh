/** A single device grant owns a media operation through its last write and tool result. */
import { createHmac } from 'node:crypto'
import type { DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { credentialSession, sessionKey } from './model-credential.ts'

/** In-memory grant. Only its opaque workspace index scope may enter the cache key. */
export interface MediaLogin {
  readonly binding: string
  readonly scope: string
  assert(this: void, binding: string): void
  current(): Promise<PlatformSession>
}

/**
 * Do not expose an old result, partial batch or error details to a replacement login.
 * The final check never repeats the operation, including when a paid submission is ambiguous.
 * @param account - Owner of the local device grant.
 * @param epoch - Sign-out generation of this provider instance.
 * @param signal - Calling tool's lifetime, independent of any internal generation deadline.
 * @param timeoutMs - Bound on an individual local credential read.
 * @param run - Execute the operation once under the original grant.
 * @returns A result belonging to the initiating login.
 */
export async function withMediaLogin(
  account: Pick<DeepSeekAccount, 'getPlatformSession'>, epoch: () => number,
  signal: AbortSignal, timeoutMs: number, run: (login: MediaLogin) => Promise<string>,
): Promise<string> {
  const started = epoch()
  const read = () => credentialSession(account, signal, Date.now() + timeoutMs)
  const initial = await read()
  if (!initial) throw new LlmError('请先登录青狮账号。', 'ACCOUNT_SIGN_IN_REQUIRED')
  const binding = sessionKey(initial)
  let changed = false
  function stop(): never {
    changed = true
    throw new LlmError('无法确认原登录账号，已停止交付。请切回原账号，用 media_get 或 video_get 查询原编号，请勿重复生成。', 'ABORTED')
  }
  function assert(key: string) {
    if (changed || started !== epoch() || key !== binding) stop()
  }
  async function current() {
    assert(binding)
    const session = await read().catch(() => {
      signal.throwIfAborted()
      return stop()
    })
    if (!session) stop()
    assert(sessionKey(session))
    return session
  }
  assert(binding)
  const scope = createHmac('sha256', initial.token).update(JSON.stringify(['qingclaw-media:v1', initial.origin])).digest('hex')
  try {
    return await run({ binding, scope, assert, current })
  } finally {
    await current()
  }
}
