import { MediaArgumentError } from './media.ts'

/** Default workspace directory for generated QingClaw media. */
export const DEFAULT_MEDIA_OUTPUT_DIRECTORY = '生成素材'

/**
 * Normalize a workspace-relative path for use across desktop operating systems.
 * @param value - Directory relative to the active workspace. An empty field restores the default.
 * @returns The normalized relative directory, including "." for the workspace root.
 */
export function normalizedMediaOutputDirectory(value: string): string {
  const path = value.trim().replaceAll('\\', '/')
  if (!path) return DEFAULT_MEDIA_OUTPUT_DIRECTORY
  const parts = path.split('/')
  if (path.startsWith('/') || parts.some(part => part === '..' || /[<>:"|?*]/u.test(part)
    || Array.from(part).some(char => char.charCodeAt(0) < 32))) {
    throw new MediaArgumentError('请输入当前工作区内的相对目录，例如「项目/素材」。')
  }
  return parts.filter(part => part && part !== '.').join('/') || '.'
}
