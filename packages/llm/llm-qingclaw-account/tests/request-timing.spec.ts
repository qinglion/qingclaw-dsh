/** Local transport checks for concurrent requests and observer cleanup. */
import { channel } from 'node:diagnostics_channel'
import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { AccountRequestTiming } from '../src/request-timing.ts'

function finish(timing: AccountRequestTiming) {
  const result = timing.observe({ type: 'finish', reason: { kind: 'stop' } })
  if (result.type !== 'finish') throw new Error('missing terminal chunk')
  return result.requestTiming
}

describe('QingClaw transport milestones', () => {
  it.each([
    [200, '256', '256', true],
    [200, '4096', '1', true],
    [402, '4096', '256', false],
    [200, null, '256', false],
    [200, '4096', null, false],
    [200, '256', '257', false],
    [200, '4096', '0', false],
    [200, '-1', '1', false],
    [200, '4096', '1.5', false],
    [200, '4096', '2e2', false],
    [200, '4096', '256, 256', false],
    [200, '9007199254740992', '1', false],
    [200, '4096', '256 private', false],
  ] as const)('records only valid paired token limits for HTTP %i (%s to %s)', async (status, requested, effective, valid) => {
    const headers = new Headers()
    if (requested !== null) headers.set('X-QC-Requested-Max-Tokens', requested)
    if (effective !== null) headers.set('X-QC-Effective-Max-Tokens', effective)
    using fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status, headers }))
    const timing = new AccountRequestTiming()
    await timing.fetch('https://gateway.qingclaw.test/test', {})
    const fields = finish(timing)
    expect(fetchSpy).toHaveBeenCalledOnce()
    if (valid) {
      expect(fields).toMatchObject({ requestedMaxTokens: Number(requested), effectiveMaxTokens: Number(effective) })
    } else {
      expect(fields).not.toHaveProperty('requestedMaxTokens')
      expect(fields).not.toHaveProperty('effectiveMaxTokens')
    }
    expect(JSON.stringify(fields)).not.toContain('private')
  })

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

describe('QingClaw queue and delivery evidence', () => {
  it.each(['-1', '1.2', '60001', '4, 9', '0001', 'private', undefined])('omits unsupported wait values (%s)', async (raw) => {
    const headers = new Headers()
    if (raw) headers.set('x-qc-quota-wait-ms', raw)
    headers.set('x-qc-admission-wait-ms', '0')
    using fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 429, headers }))
    const timing = new AccountRequestTiming()
    await timing.fetch('https://gateway.qingclaw.test/test', {})
    const fields = finish(timing)
    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(fields?.gatewayAdmissionWaitMs).toBe(0)
    expect(fields).not.toHaveProperty('gatewayQuotaWaitMs')
    expect(fields).not.toHaveProperty('sseEnd')
    expect(fields).not.toHaveProperty('responseBodyEndMs')
  })

  it('requires a complete HTTP response and a standalone terminal frame on the same connection', async () => {
    const ended = channel('undici:request:trailers')
    const before = ended.hasSubscribers
    const server = createServer((req, res) => {
      res.setHeader('X-QC-Quota-Wait-Ms', '60000')
      res.setHeader('X-QC-Admission-Wait-Ms', '49')
      res.setHeader('Content-Type', req.url === '/json' ? 'application/json' : 'text/event-stream; charset=utf-8')
      res.write('data: private\r\n\r\n')
      if (req.url === '/partial') res.end('data: [DONE]\n')
      else if (req.url === '/inline') res.end('data: text\ndata: [DONE]\n\n')
      else if (req.url === '/late') res.end('data: [DONE]\n\nmore')
      else {
        res.write('data: [DO')
        setImmediate(() => { res.end('NE]\r\n\r\n') })
      }
    })
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('no test port')
      const ids = await Promise.all(['complete', 'json', 'partial', 'inline', 'late'].map(async (path) => {
        const timing = new AccountRequestTiming()
        const response = await timing.fetch('http://127.0.0.1:' + address.port + '/' + path, {})
        await response.text()
        const fields = finish(timing)
        expect(fields).toMatchObject({ gatewayQuotaWaitMs: 60000, gatewayAdmissionWaitMs: 49 })
        expect(fields?.responseBodyEndMs).toBeGreaterThanOrEqual(Number(fields?.firstBodyChunkMs))
        expect(fields?.sseEnd).toBe(path === 'complete' ? 'done' : undefined)
        expect(JSON.stringify(fields)).not.toContain('private')
        return fields?.deliveryOperationId
      }))
      expect(new Set(ids).size).toBe(5)
      expect(ended.hasSubscribers).toBe(before)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
