/** A signed-in account with model-specific options and a legacy image receipt, all on loopback. */
import { Buffer } from 'node:buffer'
import { applyLoopbackServerEffect } from '../loopback-fixture-server.mjs'

export const name = 'qingclaw-media-receipt-fixture'

const deviceToken = 'snapshot-device'
const id = 'mc_snapshot_image'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

const models = [
  { kind: 'image', model: 'snapshot-image', version: 'v1', modes: ['generate', 'edit'], fields: {
    images: { type: 'array', description: 'Reference images in prompt order.', items: { type: 'string' }, minItems: 1, maxItems: 3 },
    size: { type: 'string' }, watermark: { type: 'boolean' },
  } },
  { kind: 'video', model: 'snapshot-video', version: 'v1', modes: ['animate'], fields: {
    firstFrame: { type: 'string', description: 'Starting image.' }, seconds: { type: 'string', enum: ['4', '5', 'smart'] },
    size: { type: 'string', enum: ['720P'] }, sound: { type: 'boolean' },
  } },
  { kind: 'audio', model: 'snapshot-audio', version: 'v1', modes: ['synthesize'], fields: {
    voice: { type: 'string' }, speechRate: { type: 'integer', minimum: -50, maximum: 100 },
  } },
]

/** Mount the website test endpoint. All file operations use the profile's real filesystem provider. */
export async function apply(ctx) {
  const exp = Math.floor(Date.now() / 1000) + 900
  const token = 'snapshot.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.fixture'
  let origin
  let restoreFetch = () => {}
  await applyLoopbackServerEffect(ctx, {
    label: name,
    onListening: (address) => {
      origin = `http://127.0.0.1:${address.port}`
      const fetch = globalThis.fetch
      const route = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input)
        if (url.origin === origin) return fetch(input, init)
        if (url.href !== 'https://media.example.invalid/v1/media/generations') {
          throw new Error('Unexpected network request during media replay')
        }
        const endpoint = origin + url.pathname
        return fetch(input instanceof Request ? new Request(endpoint, input) : endpoint, init)
      }
      globalThis.fetch = route
      restoreFetch = () => {
        if (globalThis.fetch !== route) throw new Error('QingClaw snapshot lost its fetch registration')
        globalThis.fetch = fetch
      }
    },
    onCleanup: () => restoreFetch(),
    requestListener(request, response) {
      const send = (body) => {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      const grant = biz_data => send({ code: 0, data: { biz_code: 0, biz_data } })
      if (request.method === 'POST' && request.headers['x-dsh-auth-token'] === deviceToken) {
        request.resume()
        if (request.url === '/auth-api/v0/dsh/model_key') return grant({ api_key: 'snapshot-gateway', direct_tools: true })
        if (request.url === '/auth-api/v0/dsh/model_token') return grant({ token, token_type: 'Bearer', expires_in: 900, expires_at: exp })
      }
      if (request.method === 'GET' && request.headers['x-dsh-auth-token'] === 'Bearer ' + token) {
        const selected = models.find(item => request.url === '/auth-api/v0/dsh/models?kind=' + item.kind)
        if (selected) return send({ data: [{ id: selected.model, kind: selected.kind, default: true }] })
      }
      if (request.method === 'POST' && request.url === '/v1/media/generations'
        && request.headers.authorization === 'Bearer snapshot-gateway' && !request.headers['x-dsh-auth-token']) {
        let body = ''
        request.setEncoding('utf8')
        request.on('data', (chunk) => { body += chunk })
        request.on('end', () => {
          if (body !== JSON.stringify({ kind: 'capabilities', model: '*' })) return response.writeHead(400).end()
          send({ schema_version: 1, models, tools: {} })
        })
        return
      }
      if (request.method !== 'GET' || request.url !== '/auth-api/v0/dsh/media/generations/' + id
        || request.headers['x-dsh-auth-token'] !== deviceToken) {
        response.writeHead(404).end()
        return
      }
      grant({
        id, model: 'snapshot-image', status: 'completed', billing: { kind: 'image' },
        data: [{ content_type: 'image/png', b64_json: png }],
      })
    },
  })
  ctx.provide('deepseekAccount', {
    getPlatformSession: async () => ({ origin, token: deviceToken, userId: null, requestHeaders: {} }),
  })
}
