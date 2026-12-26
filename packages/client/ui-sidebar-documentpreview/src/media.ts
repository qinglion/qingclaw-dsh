/** Owner-authenticated endpoint for a single version of a workspace media file. */
export const WORKSPACE_MEDIA_PATH = '/api/workspace-media'

const formats: Readonly<Record<string, string>> = {
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
}

/** Suffixes registered by the local audio and video player. */
export const mediaExtensions = Object.keys(formats)

/**
 * Match the final file extension against the player's formats, ignoring case.
 *
 * @param path - Decoded file path in the addressed Session.
 * @returns The player's MIME type for an allowed suffix.
 */
export function mediaType(path: string): string | undefined {
  const suffix = /\.([^./\\]+)$/u.exec(path)?.[1]?.toLowerCase()
  return suffix !== undefined && Object.hasOwn(formats, suffix) ? formats[suffix] : undefined
}
