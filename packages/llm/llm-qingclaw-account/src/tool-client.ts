/** Build metadata shared by the key exchange and the four paid tool routes. */
const version = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|dev|nightly|preview)(?:\.\d{1,10}){0,6})?$/u

/**
 * Read the build version shared with the website.
 * @returns The launcher's version or the literal unknown for unrecognized builds.
 */
export function toolClientVersion(): string {
  const value = process.env.DSH_CLIENT_VERSION
  return value && version.test(value) ? value : 'unknown'
}

/**
 * Advertise support independently of whether the account received a direct grant.
 * @param headers - Private header copy for one key exchange or tool submission.
 */
export function identifyToolClient(headers: Headers): void {
  headers.set('X-QingClaw-Client-Version', toolClientVersion())
  headers.set('X-QingClaw-Tools', 'direct-v1')
}
