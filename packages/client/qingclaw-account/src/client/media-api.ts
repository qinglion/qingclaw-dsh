/** Send media requests through the signed-in desktop owner transport or the same-origin web host. */
export async function mediaApi(resource: 'models' | 'result', query: Record<string, string>, init: RequestInit) {
  const url = new URL('api/qingclaw-media/' + resource, document.baseURI)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  const shell = globalThis as typeof globalThis & { __DSH_TRANSPORT__?: { fetch?: typeof fetch } }
  const send = shell.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  return await send(url, init)
}
