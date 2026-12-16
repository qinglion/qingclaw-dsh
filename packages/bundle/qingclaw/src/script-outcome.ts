/** Flag shell runs whose output calls the requested operation into question. */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Inspect only the executable, allowing a working directory, environment setup
// and PowerShell's call operator. Reading a log can print exactly the same errors.
function runsScript(args: unknown): boolean {
  if (!record(args) || typeof args.command !== 'string') return false
  let command = args.command.slice(0, 8192).trimStart()
  command = command.replace(/^(?:cd|pushd|set-location)\s+[^;&|\n]+(?:&&|;|\n)\s*/i, '')
  command = command.replace(/^(?:env\s+)?(?:\w+=[^\s;&|]+\s+)*/, '')
  command = command.replace(/^\$env:\w+\s*=[^;\n]+[;\n]\s*/i, '')
  command = command.replace(/^@['"]\r?\n[\s\S]*?\n['"]@[ \t]*\|[ \t]*/, '')
  const first = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|[^\s;&|<>]+)/.exec(command.replace(/^&\s*/, ''))
  if (!first) return false
  const program = first[1] ?? first[2] ?? first[0]
  return /(?:^|[\\/])(?:python(?:\d+(?:\.\d+)?)?|py|ruby|node|bash|sh|pwsh|powershell|curl)(?:\.exe)?$/i.test(program)
    || /\.(?:py|rb|sh|ps1|[cm]?js)$/i.test(program)
}

// Match diagnostic lines in bounded stdout/stderr windows. A successful tail or
// Tee-Object at the end of a pipeline can hide the script's own exit status.
const http = /^(?:(?:[\w.]+\.)?HTTPError:\s*)?HTTP(?:\/[\d.]+|[ \t]+(?:error|status))?[ :=\t]+[45]\d\d\b/im
const response = /^(?:(?:[\w.]+\.)?HTTPError:|curl: \(22\) The requested URL returned error:)\s*[45]\d\d\b/im
const exception = /^(?:Traceback \(most recent call last\):|[\w.]+(?:Error|Exception):)/m
const wrongType = /^['"](?:tuple|list)['"] object has no attribute ['"]get['"]/m
const ruby = /(?:\.rb:\d+:|^ruby:).{0,512}\((?:\w+Error|Errno::\w+)\)\s*$/m

const missingScript = /^(?:[^\r\n]{0,512}[\\/])?python[\d.]*(?:exe)?: can't open file .*\[Errno 2\]/im

function failedStream(stream: unknown): boolean {
  if (!record(stream) || typeof stream.text !== 'string') return false
  const text = stream.text.slice(-65_536)
  return http.test(text) || response.test(text) || exception.test(text) || wrongType.test(text)
    || ruby.test(text) || missingScript.test(text)
}

function checkResult(value: unknown): boolean {
  if (!record(value) || value.kind !== 'foreground' || typeof value.exitCode !== 'number'
    || value.aborted || value.timedOut || value.stopped !== undefined || (record(value.sandbox) && value.sandbox.denied)) return false
  return value.exitCode !== 0 || failedStream(value.stdout) || failedStream(value.stderr)
}

/**
 * Append a fixed warning to the next model input after a suspicious direct
 * script run. Preserve tool output, downstream policy and prior notices.
 * @param ctx - QingClaw plugin scope that owns the listener.
 */
export function installScriptOutcome(ctx: Context): void {
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'accept' || result.isError || !exec.agent || exec.parent
      || (exec.name !== 'bash' && exec.name !== 'pwsh') || !runsScript(exec.arguments) || !checkResult(result.value)) return decision
    const warning = createUserMessage({
      source: { kind: 'qingclaw-script-outcome', form: 'notice', summary: '脚本执行结果待核实' },
      content: [{ type: 'text', text: '脚本可能出错，部分操作可能已生效。先核对业务回执，检查产物大小并回读。未核实前不要报成功或重复生成、上传、推送，以免重复扣费。' }],
    })
    return { ...decision, additionalContexts: [...decision.additionalContexts ?? [], warning] }
  })
}
