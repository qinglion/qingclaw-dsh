/** Seekable PDF input for the desktop's bundled pypdf, without handing it a filesystem path. @module */
import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { MediaArgumentError } from './media.ts'

interface RangeRequest {
  readonly runtime: string
  readonly size: number
  readonly read: (offset: number, length: number) => Promise<Uint8Array>
  readonly signal: AbortSignal
  readonly windowBytes: number
  readonly batchBytes: number
  readonly maxPages: number
  readonly readBytes: number
}

// Only fixed program text and integer arguments reach the interpreter. A fresh
// process for each export discards the parser's object cache between batches.
const program = String.raw`
import base64, io, sys
try:
    from pypdf import PdfReader, PdfWriter
except ImportError:
    sys.exit(21)
size, budget, cap, max_pages, block, *pages = map(int, sys.argv[1:])
class Limit(Exception):
    pass
class Source(io.RawIOBase):
    pos = 0
    def readable(self):
        return True
    def seekable(self):
        return True
    def tell(self):
        return self.pos
    def seek(self, offset, whence=0):
        pos = (0, self.pos, size)[whence] + offset
        if pos < 0:
            raise ValueError()
        self.pos = pos
        return pos
    def readinto(self, buf):
        global budget
        n = min(block, size - self.pos, len(buf))
        if n <= 0:
            return 0
        if n > budget:
            raise Limit()
        budget -= n
        print("r", self.pos, n)
        done = 0
        while done < n:
            got = sys.stdin.buffer.readinto(memoryview(buf)[done:n])
            if not got:
                raise EOFError()
            done += got
        self.pos += n
        return n
class Document(io.BufferedReader):
    def read(self, n=-1):
        if n is None or n < 0 or n > cap:
            raise Limit()
        return super().read(n)
    def readline(self, n=-1):
        return super().readline(min(n, cap) if n >= 0 else cap)
class Output(io.BytesIO):
    def write(self, value):
        if self.tell() + len(value) > cap:
            raise Limit()
        return super().write(value)
try:
    reader = PdfReader(Document(Source()), strict=True)
    root = reader.root_object
    if "/AF" in root or ("/Names" in root and "/EmbeddedFiles" in root["/Names"]):
        sys.exit(23)
    count = int(root["/Pages"]["/Count"])
    if not 1 <= count <= max_pages or count != len(reader.pages):
        sys.exit(25)
    print("n", count)
    if pages:
        writer = PdfWriter()
        for index in pages:
            page = reader.pages[index]
            # Cross-page links, embedded files and active actions do not belong
            # to the exported page content. Never follow them into other pages.
            if "/AF" in page or ("/Annots" in page and page["/Annots"]):
                raise Limit()
            writer.add_page(page, excluded_keys=("/AA", "/AF", "/Annots"))
        out = Output()
        writer.write(out)
        out.seek(0)
        while data := out.read(49152):
            print("d", base64.b64encode(data).decode("ascii"))
except Limit:
    sys.exit(22)
except Exception:
    sys.exit(24)
`

function unavailable(): MediaArgumentError {
  return new MediaArgumentError('The desktop PDF reader needs bundled Python with pypdf for this file. Restore the desktop runtime or split the PDF into smaller files.')
}

/**
 * Open the trusted primary runtime for documents too large for PDF.js addressing or memory.
 * @param request - file size, authorized read callback, cancellation and per-batch bounds.
 * @param indexes - zero-based selection, or an empty list for metadata only.
 * @returns page count and an optional bounded export. An unexportable selection has no bytes.
 */
export async function pythonPdf(
  request: RangeRequest, indexes: readonly number[],
): Promise<{ count: number; bytes?: Uint8Array }> {
  const { runtime, size, read, signal, windowBytes, batchBytes, maxPages, readBytes } = request
  signal.throwIfAborted()
  if (!isAbsolute(runtime)) throw unavailable()
  const python = join(runtime, 'dependencies/python', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
  const numbers = [size, windowBytes, batchBytes, maxPages, readBytes, ...indexes]
  const child = spawn(python, ['-I', '-B', '-u', '-c', program, ...numbers.map(String)], {
    cwd: runtime, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot },
  })
  const stop = (): void => { child.kill('SIGKILL') }
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', stop)
    child.once('close', resolve)
  })
  child.stdin.on('error', stop)
  signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(stop, 60_000)
  const invalid = new MediaArgumentError('Could not read this PDF with the bundled parser. Check the original or split it into smaller files.')
  try {
    let remaining = windowBytes
    let count = 0
    const output: Buffer[] = []
    let written = 0
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    for await (const line of lines) {
      signal.throwIfAborted()
      const [command, value, amount] = line.split(' ')
      if (command === 'r') {
        const offset = Number(value)
        const length = Number(amount)
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0
          || offset + length > size || length > readBytes || length > remaining || written) throw invalid
        remaining -= length
        const data = await read(offset, length)
        signal.throwIfAborted()
        if (data.byteLength !== length) throw new MediaArgumentError('The PDF changed during reading. Please reopen it.')
        child.stdin.write(data)
      } else if (command === 'n' && !count) {
        count = Number(value)
        if (!Number.isSafeInteger(count) || count < 1 || count > maxPages) throw invalid
      } else if (command === 'd' && count && indexes.length && value && value.length <= 65536) {
        const data = Buffer.from(value, 'base64')
        written += data.length
        if (written > batchBytes) throw invalid
        output.push(data)
      } else throw invalid
    }
    const code = await closed
    signal.throwIfAborted()
    if (code === 21 || !child.pid) throw unavailable()
    if (code === 23) throw new MediaArgumentError('Cannot export PDF pages containing file attachments.')
    if (code === 25) throw new MediaArgumentError(`A PDF must contain between 1 and ${maxPages} pages.`)
    if (count && indexes.length && (code === 22 || code === 24)) return { count }
    if (code !== 0 || !count) throw invalid
    return written ? { count, bytes: Buffer.concat(output) } : { count }
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', stop)
    stop()
    await closed
  }
}
