import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { QingClawPublishError } from './publish-error.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type {} from '@deepseek-ai/dsh-workspace'
import { PROJECT_PATH } from './types.ts'
import type { PluginProject, PublishCandidate, WorkspacePluginState } from './project-types.ts'

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

async function readManifest(directory: string): Promise<Record<string, unknown>> {
  try {
    const path = join(directory, 'package.json')
    if (!(await lstat(path)).isFile()) return {}
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > 256 * 1024) return {}
      const data = Buffer.alloc(stat.size)
      const { bytesRead } = await file.read(data, 0, data.length, 0)
      const parsed: unknown = JSON.parse(data.toString('utf8', 0, bytesRead))
      return record(parsed)
    } finally {
      await file.close()
    }
  } catch {
    // An empty directory or a manifest still being written can become a plugin later.
    return {}
  }
}

function pluginProject(manifest: Record<string, unknown>): PluginProject | undefined {
  const dsh = record(manifest.dsh)
  const qingclaw = record(manifest.qingclaw)
  const panelId = text(record(qingclaw.workbench).panelId)
  const name = text(manifest.name)
  const version = text(manifest.version)
  const skill = qingclaw.resourceType === 'skill'
  const plugin = Object.keys(dsh).length > 0 || Object.keys(record(manifest.cordis)).length > 0 || qingclaw.resourceType === 'plugin'
    || !!record(manifest.engines).dsh || (Array.isArray(manifest.keywords) && manifest.keywords.includes('dsh-plugin'))
    || Object.keys(record(manifest.peerDependencies)).some(key => key.startsWith('@deepseek-ai/dsh-'))
  if (!name || !version || !(plugin || skill || panelId)) return
  const description = text(manifest.description)
  const author = text(manifest.author) ?? text(record(manifest.author).name)
  return {
    name, version, title: text(dsh.displayName) ?? text(manifest.displayName) ?? name,
    kind: panelId ? 'workbench' : skill ? 'skill' : 'plugin',
    ...(description && { description }), ...(author && { author }), ...(panelId && { panelId }),
  }
}

/**
 * Resolve one directory named relative to a root. A malformed path is a
 * refusal; a path that does not exist, or a link that leaves the root, is
 * simply not there.
 * @param root - the real path the request is relative to.
 * @param directory - the request's relative directory, `.` for the root.
 * @returns the real directory path, or undefined when nothing is there.
 */
export async function packageDirectory(root: string, directory: string): Promise<string | undefined> {
  // A relative path, written the way a shell writes one: `dsh-codex`,
  // `./dsh-codex`, or `.`. Any name a filesystem accepts is a valid segment —
  // Chinese and spaces included. Only paths that could leave the root are refused.
  if (directory.startsWith('/') || directory.includes('\\') || /[\x00-\x1f]/.test(directory)) {
    throw new ToolArgsError(['包目录必须是工作区内的相对路径。'])
  }
  const segments = directory.split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.some(segment => segment === '..')) throw new ToolArgsError(['包目录必须是工作区内的相对路径。'])
  const relative = segments.length === 0 ? '.' : segments.join('/')
  const resolved = join(root, relative)
  return await realpath(resolved).catch(() => undefined) === resolved ? resolved : undefined
}

/** The Session working-directory service this package reads when the composition mounts it. */
interface WorkingDirectoryReader {
  get(session: Session): string
}

/**
 * Directory a Session works in: its current directory, which is its branch
 * worktree for a Session created on a branch, or the directory it was created in.
 * @param ctx - Host context that may provide the working-directory service.
 * @param session - Session to locate.
 * @returns the absolute directory.
 */
export function sessionDirectory(ctx: Context, session: Session): string {
  const service = ctx.get('workingDirectory') as WorkingDirectoryReader | undefined
  const root = service?.get(session) ?? session.header.cwd
  if (root === undefined) throw new ToolContextUnavailableError('当前会话没有工作目录，无法定位要发布的包。')
  return root
}

/**
 * Read one directory's manifest. The creator center passes the workspace root;
 * publishing passes the package directory the request names, so a collection
 * workspace can publish any plugin package it holds.
 * @param directory - absolute directory holding a `package.json`.
 * @returns the recognized project, or undefined when the manifest declares none.
 */
export async function detectPluginProject(directory: string): Promise<PluginProject | undefined> {
  return pluginProject(await readManifest(await realpath(directory)))
}

/**
 * Directories one lookup may inspect before asking for an explicit directory.
 * A collection workspace stays far below this; dependency and VCS trees are
 * skipped rather than counted.
 */
const MAX_LOOKUP_DIRECTORIES = 10_000

/** Depth of one workspace-relative directory; `.` is the root. */
function depth(directory: string): number {
  return directory === '.' ? 0 : directory.split('/').length
}

/**
 * List every plugin package a workspace holds, shallowest first. The publish
 * panel offers these candidates; discovery keeps reading only the root.
 * Hidden, dependency, and linked directories are never entered.
 * @param root - the workspace real path.
 * @returns candidate directories, `.` for the root, in breadth-first order.
 */
export async function listPluginPackages(root: string): Promise<PublishCandidate[]> {
  const candidates: PublishCandidate[] = []
  let level: { relative: string; directory: string }[] = [{ relative: '.', directory: root }]
  let inspected = 0
  while (level.length) {
    const next: { relative: string; directory: string }[] = []
    for (const { relative, directory } of level) {
      if (++inspected > MAX_LOOKUP_DIRECTORIES) {
        throw new QingClawPublishError('工作区目录过多，请指定要发布的包目录。', 'PUBLISH_WORKSPACE_TOO_LARGE')
      }
      const project = await detectPluginProject(directory)
      if (project) candidates.push({ directory: relative, project })
      let entries
      try {
        entries = await readdir(directory, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
        next.push({ relative: relative === '.' ? entry.name : relative + '/' + entry.name, directory: join(directory, entry.name) })
      }
    }
    level = next
  }
  return candidates
}

/**
 * Find the workspace directories whose manifest declares exactly this package
 * and version. Publishing uses it when the request names no directory, so a
 * collection workspace resolves its own subdirectory instead of the model
 * guessing one. The shallowest directory wins because a copy nested deeper is
 * a pack or build artifact, not the project; equal depths report ambiguity.
 * @param root - the workspace real path.
 * @param name - exact package name.
 * @param version - exact package version.
 * @returns matching workspace-relative directories, `.` for the root; more than one means equal depth.
 */
export async function findPluginPackages(root: string, name: string, version: string): Promise<string[]> {
  const matches = (await listPluginPackages(root))
    .filter(candidate => candidate.project.name === name && candidate.project.version === version)
  if (matches.length === 0) return []
  const shallowest = Math.min(...matches.map(candidate => depth(candidate.directory)))
  return matches.filter(candidate => depth(candidate.directory) === shallowest).map(candidate => candidate.directory)
}

/**
 * Cache creator access per desktop grant for repeated local manifest scans.
 * @param ctx - Host context providing the signed-in account.
 * @returns a reader that reports creator access for the current grant.
 */
export function createProjectAccess(ctx: Context): () => Promise<boolean> {
  // Directory probes are local and repeat while the user edits. Share the role lookup for this
  // grant; writes (registry publish and listing) are independently authorized by their server.
  let role: { token: string; until: number; check: Promise<boolean> } | undefined
  const currentCheck = () => role?.check
  return async (): Promise<boolean> => {
    const session = await ctx.deepseekAccount.getPlatformSession()
    if (!session) { role = undefined; return false }
    if (role?.token === session.token && role.until > Date.now()) return role.check
    const check = ctx.deepseekAccount.getProfile({ version: process.env.DSH_CLIENT_VERSION ?? '0.0.0',
      locale: 'zh-CN', timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    }).then(profile => profile?.status === 'ready' && (profile.value.role === 'admin' || profile.value.role === 'creator')).catch(() => false)
    role = { token: session.token, until: Date.now() + 120_000, check }
    const allowed = await check
    if (!allowed && currentCheck() === check) role = undefined
    return allowed
  }
}

/** One registered workspace the project route may inspect. */
export interface ProjectWorkspace {
  readonly path: string
}

/** What the project route reads; the creator center owns it. */
export interface ProjectRouteInputs {
  /** Resolve the registered workspace named by the request's `workspace` parameter. */
  workspace(id: string | null): ProjectWorkspace | undefined
  /** Resolve the directory of the Session named by the request's `session` parameter. */
  session(id: string | null): string | undefined
}

/**
 * Resolve one absolute directory that must already exist. A Session keeps the
 * directory it started in after that directory moves or disappears, so every
 * candidate is checked before it becomes the root of a read.
 * @param value - a candidate directory from a Session, a Workspace, or the client.
 * @returns the real path, when it names an existing directory.
 */
async function existingDirectory(value: string | null | undefined): Promise<string | undefined> {
  try {
    if (typeof value !== 'string' || !isAbsolute(value)) return
    return await realpath(value)
  } catch {
    return
  }
}

/**
 * Answer one discovery request: the plugin the requested directory's manifest
 * declares, when any. The publish page asks with `session` for the Session's
 * own directory and names a `directory` inside it only when the root holds no
 * plugin; the creator center asks with `workspace` for its inventory.
 * @param inputs - workspace and session lookups.
 * @returns the Fetch handler for {@link registerProjectRoutes}.
 */
export function projectRoute(inputs: ProjectRouteInputs): (request: Request) => Promise<Response> {
  return async (request) => {
    // A local manifest read: the owner peer already reads these directories, and
    // the creator surfaces are mounted for creators only. The account gate stays
    // on the operations that publish, where the website authorizes each write.
    const params = new URL(request.url).searchParams
    const headers = { 'cache-control': 'no-store' }
    // A Session the Host has not materialized still has a directory the client
    // holds, so the client may supply it; the Session stays authoritative. Each
    // candidate must exist, because a Session keeps the directory it started in.
    const root = await existingDirectory(inputs.session(params.get('session')))
      ?? await existingDirectory(inputs.workspace(params.get('workspace'))?.path)
      ?? await existingDirectory(params.get('cwd'))
    if (root === undefined) {
      return Response.json({ error: 'target_not_found', detail: 'no_candidate' }, { status: 404 })
    }
    const directory = params.get('directory')
    let target = root
    if (directory !== null) {
      try {
        const resolved = await packageDirectory(root, directory)
        if (resolved === undefined) {
          // Nothing is at that path, so the page asks for a different one instead
          // of reporting a failed read, and names the path it looked at.
          const probed = join(root, directory.replace(/^(\.\/)+/, ''))
          return Response.json({ missing: true, path: probed }, { headers })
        }
        target = resolved
      } catch {
        return Response.json({ warning: '包目录必须是工作区内的相对路径。' }, { headers })
      }
    }
    try {
      const project = await detectPluginProject(target)
      const state: WorkspacePluginState = { ...(project && { project }) }
      return Response.json(state, { headers })
    } catch (error) {
      // An unreadable directory still leaves the page usable: it reports no root
      // project and names what failed, so the user can choose the package itself.
      const code = error instanceof Error ? (error as { code?: unknown }).code : undefined
      const reason = typeof code === 'string' ? code : error instanceof Error ? error.message : 'unreadable'
      const state: WorkspacePluginState = { warning: reason.slice(0, 200) }
      return Response.json(state, { headers })
    }
  }
}

/**
 * Serve the discovery route over registered workspaces received from the local desktop client.
 * @param ctx - Host context providing the connection and workspace registry.
 * @returns the effect disposer removing the route.
 */
export function registerProjectRoutes(ctx: Context): () => Promise<void> {
  return ctx.connection.fetch.register({
    path: PROJECT_PATH, methods: ['GET'], requestBody: 'buffered',
    fetch: projectRoute({
      workspace: (id) => {
        const workspace = ctx.workspaceRegistry.list().find(item => item.id === id)
        if (!workspace) return undefined
        return { path: ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId) }
      },
      session: (id) => {
        const session = id === null ? undefined : ctx.sessions.get(id as SessionId)
        if (session === undefined) return
        try {
          return sessionDirectory(ctx, session)
        } catch {
          return undefined
        }
      },
    }),
  })
}
