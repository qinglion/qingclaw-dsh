/** A signed-in test account and its previously paid image receipt on an ephemeral HTTP server. */
import { applyLoopbackServerEffect } from '../loopback-fixture-server.mjs'

export const name = 'qingclaw-media-receipt-fixture'

const deviceToken = 'snapshot-device'
const id = 'mc_snapshot_image'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

/** Mount the website test endpoint. All file operations use the profile's real filesystem provider. */
export async function apply(ctx) {
  let origin
  await applyLoopbackServerEffect(ctx, {
    label: name,
    onListening: address => { origin = `http://127.0.0.1:${address.port}` },
    onCleanup: () => {},
    requestListener(request, response) {
      if (request.method !== 'GET' || request.url !== '/auth-api/v0/dsh/media/generations/' + id
        || request.headers['x-dsh-auth-token'] !== deviceToken) {
        response.writeHead(404).end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: {
        id, model: 'snapshot-image', status: 'completed', billing: { kind: 'image' },
        data: [{ content_type: 'image/png', b64_json: png }],
      } } }))
    },
  })
  ctx.provide('deepseekAccount', {
    getPlatformSession: async () => ({ origin, token: deviceToken, userId: null, requestHeaders: {} }),
  })
}
