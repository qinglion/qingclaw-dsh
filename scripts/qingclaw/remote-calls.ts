/** Discover direct Host method references in the QingClaw plugins and native Desktop bridges. */
import { globSync, readFileSync } from 'node:fs'
import { posix, resolve, sep } from 'node:path'
import ts from 'typescript'

/** A Host method reference and its one-based source location. */
export interface RemoteCall {
  readonly endpoint: string
  readonly file: string
  readonly line: number
}

const desktop = 'apps/desktop/src'
const account = `${desktop}/account-backend.ts`
const welcome = `${desktop}/welcome-backend.ts`

function sources(root: string): string[] {
  const patterns = [account, welcome, `${desktop}/mobile/**/*.ts`]
  for (const path of globSync('packages/*/*/package.json', { cwd: root })) {
    const file = path.split(sep).join('/')
    const { name } = JSON.parse(readFileSync(resolve(root, file), 'utf8')) as { name: string }
    if (name.startsWith('@qinglion/') || name === '@deepseek-ai/dsh-qingclaw-bundle'
      || name === '@deepseek-ai/dsh-client-ui-brand-qingclaw') {
      patterns.push(`${posix.dirname(file)}/src/**/*.{ts,tsx}`)
    }
  }
  return globSync(patterns, { cwd: root }).map(file => file.split(sep).join('/')).sort()
}

function literal(node: ts.Node | undefined): string | undefined {
  if (node !== undefined && ts.isStringLiteralLike(node)) return node.text
}

function field(object: ts.ObjectLiteralExpression, key: string): string | undefined {
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property)) continue
    if ((ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) && property.name.text === key) {
      return literal(property.initializer)
    }
  }
}

function member(node: ts.Expression): { owner: ts.Expression; name: string } | undefined {
  if (ts.isPropertyAccessExpression(node)) return { owner: node.expression, name: node.name.text }
  if (ts.isElementAccessExpression(node)) {
    const name = literal(node.argumentExpression)
    if (name !== undefined) return { owner: node.expression, name }
  }
}

function pluginEndpoint(call: ts.CallExpression): string | undefined {
  const method = member(call.expression)
  if (!method) return
  const group = member(method.owner)
  if (!group) return
  if (group.name === 'remoteAccess' && method.name === 'whenAccess') return literal(call.arguments[0])
  if (member(group.owner)?.name === 'remote') return `${group.name}/${method.name}`
}

/**
 * Read literal RPC names and direct remote calls, without resolving aliases or data flow.
 * @param root - repository root containing the Desktop app and workspace packages.
 * @returns all call sites in repository path order, retaining repeated uses of each endpoint.
 * @throws when an expected call family disappears from the source scan.
 */
export function collectRemoteCalls(root: string): RemoteCall[] {
  const calls: RemoteCall[] = []
  const missing = new Set(['plugin', 'welcome', 'account', 'account stream', 'mobile', 'mobile stream'])
  for (const file of sources(root)) {
    const source = ts.createSourceFile(file, readFileSync(resolve(root, file), 'utf8'), ts.ScriptTarget.Latest)
    const plugin = file.startsWith('packages/')
    function add(kind: string, node: ts.Node, endpoint: string | undefined): void {
      if (endpoint === undefined || endpoint.startsWith('$')) return
      missing.delete(kind)
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      calls.push({ endpoint, file, line })
    }
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const arg = node.arguments[0]
        if (plugin) add('plugin', node, pluginEndpoint(node))
        else if (ts.isIdentifier(node.expression)) {
          const name = node.expression.text
          if (file === account && name === 'call') {
            const method = literal(arg)
            if (method !== undefined) add('account', node, `account/${method}`)
          } else if (file === welcome && name === 'invoke' && arg && ts.isObjectLiteralExpression(arg)) {
            const namespace = field(arg, 'namespace')
            const method = field(arg, 'method')
            if (namespace && method) add('welcome', node, `${namespace}/${method}`)
          } else if (file.startsWith(`${desktop}/mobile/`) && name === 'invoke') {
            add('mobile', node, literal(arg))
          }
        }
      } else if (!plugin && file !== welcome && ts.isObjectLiteralExpression(node)) {
        add(file === account ? 'account stream' : 'mobile stream', node, field(node, 'endpoint'))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  if (missing.size) throw new Error(`No Host method references found for: ${[...missing].join(', ')}`)
  return calls
}
