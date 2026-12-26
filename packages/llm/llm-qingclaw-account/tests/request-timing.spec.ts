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
        const response = await timing.fetch('http://127.0.0.1:' + String(address.port) + '/' + path, {})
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

describe('QingClaw chat stream monitor', () => {
  const url = 'https://api.qingclaw.com/v1/chat/completions'
  const headers = { 'content-type': 'text/event-stream' }
  const done = 'data: [DONE]\n\n'
  const interrupted = 'data: {"error":{"code":"incomplete_stream"}}\n\n'

  it.each([
    [done, undefined],
    [done.replaceAll('\n', '\r\n'), undefined],
    ['data: {"content":"incomplete_stream"}\n\n' + done, undefined],
    ['data: text\n' + interrupted + done, undefined],
    [interrupted, 'gateway'],
    [interrupted + done, 'gateway'],
    [interrupted.replaceAll('\n', '\r\n'), 'gateway'],
    ['data: text\n' + done, 'eof'],
    ['data: [DONE]\n', 'eof'],
  ] as const)('checks the decoded terminal frame byte by byte for %s', async (body, expected) => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of Buffer.from(body)) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    using fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(source, { headers }))
    const timing = new AccountRequestTiming()
    const response = await timing.fetch(url, { method: 'POST' })
    expect(await response.text()).toBe(body)
    expect(source.locked).toBe(false)
    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(timing.interruption).toBe(expected)
    const fields = finish(timing)
    expect(fields?.decodedSseEnd).toBe(expected ? undefined : 'done')
    expect(fields).not.toHaveProperty('sseEnd')
  })

  it('keeps decoded completion separate from raw HTTP evidence for compressed responses', async () => {
    const body = 'data: {"content":"private-reply"}\n\n' + done
    using fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, {
      headers: { ...headers, 'content-encoding': 'gzip' },
    }))
    const timing = new AccountRequestTiming()
    const response = await timing.fetch(url, { method: 'POST' })
    expect(await response.text()).toBe(body)
    const fields = finish(timing)
    expect(fields?.decodedSseEnd).toBe('done')
    expect(fields).not.toHaveProperty('sseEnd')
    expect(fields).not.toHaveProperty('responseBodyEndMs')
    expect(JSON.stringify(fields)).not.toContain('private-reply')
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it('stops the upstream reader on local cancellation without classifying the body as a gateway failure', async () => {
    const cancelled = vi.fn()
    const stream = new ReadableStream<Uint8Array>({ cancel: cancelled })
    using fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream, { headers }))
    const timing = new AccountRequestTiming()
    const response = await timing.fetch(url, { method: 'POST' })
    const reader = response.body!.getReader()
    const pending = reader.read()
    await reader.cancel('leave')
    expect((await pending).done).toBe(true)
    expect(cancelled).toHaveBeenCalledWith('leave')
    expect(stream.locked).toBe(false)
    expect(timing.interruption).toBeUndefined()
    expect(finish(timing)).not.toHaveProperty('decodedSseEnd')
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it('does not infer an interruption from absent transport milestones or a non-SSE body', async () => {
    using fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}))
    const timing = new AccountRequestTiming()
    const response = await timing.fetch(url, { method: 'POST' })
    await response.json()
    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(timing.interruption).toBeUndefined()
    expect(finish(timing)).not.toHaveProperty('decodedSseEnd')
    expect(finish(timing)).not.toHaveProperty('sseEnd')
  })
})
