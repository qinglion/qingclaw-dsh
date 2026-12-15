/** Local transport checks for concurrent requests and observer cleanup. */
import { channel } from 'node:diagnostics_channel'
import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import { AccountRequestTiming } from '../src/request-timing.ts'

function finish(timing: AccountRequestTiming) {
  const result = timing.observe({ type: 'finish', reason: { kind: 'stop' } })
  if (result.type !== 'finish') throw new Error('missing terminal chunk')
  return result.requestTiming
}

describe('QingClaw transport milestones', () => {
  it('correlates overlapping calls and cleans observers on early termination', async () => {
    const sent = channel('undici:request:bodySent')
    const received = channel('undici:request:bodyChunkReceived')
    const before = [sent.hasSubscribers, received.hasSubscribers]
    const slow = new AccountRequestTiming()
    const fast = new AccountRequestTiming()
    const controller = new AbortController()
    const server = createServer((req, res) => {
      req.resume()
      if (req.url === '/slow') res.flushHeaders()
      else res.end('ok')
    })
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('no test port')
      const url = 'http://127.0.0.1:' + String(address.port)
      const hanging = await slow.fetch(url + '/slow', { method: 'POST', body: '案件', signal: controller.signal })
      const reply = await fast.fetch(url + '/fast', { method: 'POST', body: 'abc' })
      expect(await reply.text()).toBe('ok')
      const complete = finish(fast)
      expect(complete).toMatchObject({ httpStatus: 200, requestBytes: 3 })
      expect(complete?.sendHeadersMs).toBeGreaterThanOrEqual(0)
      expect(complete?.bodySentMs).toBeGreaterThanOrEqual(Number(complete?.sendHeadersMs))
      expect(complete?.firstBodyChunkMs).toBeGreaterThanOrEqual(Number(complete?.responseHeadersMs))
      await hanging.body?.cancel()
      slow.close()
      const partial = finish(slow)
      expect(partial).toMatchObject({ httpStatus: 200, requestBytes: 6 })
      expect(partial?.bodySentMs).toBeGreaterThanOrEqual(0)
      expect(partial).not.toHaveProperty('firstBodyChunkMs')
      expect([sent.hasSubscribers, received.hasSubscribers]).toEqual(before)
    } finally {
      controller.abort()
      slow.close()
      fast.close()
      server.closeAllConnections()
      server.close()
    }
  })
})
