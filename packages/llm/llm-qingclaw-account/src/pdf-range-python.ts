/** Seekable PDF input for the desktop's bundled pypdf, without handing it a filesystem path. @module */
import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { PdfCatalogAttachmentError } from './local-pdf.ts'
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
  readonly inspect?: 'whole' | 'selection'
}

// Only fixed program text and integer arguments reach the interpreter. A fresh
// process for each export discards the parser's object cache between batches.
const program = String.raw`
import base64, io, sys
try:
    from pypdf import PdfReader, PdfWriter
except ImportError:
    sys.exit(21)
size, budget, cap, max_pages, block, inspect, *pages = map(int, sys.argv[1:])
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
            # Rebuilding a compressed selection can expand annotations past the limit.
            if inspect == 2:
                sys.exit(28)
            raise Limit()
        return super().write(value)
def emit(out):
    out.seek(0)
    while data := out.read(49152):
        print("d", base64.b64encode(data).decode("ascii"))
def inspect_upload(reader, selected, rewritten=False, *, allow_pruning=True):
    from pypdf.generic import ArrayObject, ContentStream, DictionaryObject, IndirectObject, StreamObject
    # Follow the serialized object graph, including objects inside compressed
    # streams. Page counts and visible text cannot account for embedded files.
    pending = [reader.root_object]
    seen, dictionaries, graphics = set(), {}, set()
    prune = allow_pruning and selected and not rewritten
    while pending:
        obj = pending.pop()
        if isinstance(obj, IndirectObject):
            key = (obj.idnum, obj.generation)
            if key in seen:
                continue
            seen.add(key)
            obj = obj.get_object()
        if isinstance(obj, ArrayObject):
            pending.extend(obj)
        elif isinstance(obj, DictionaryObject):
            # Resource names are arbitrary. A font called /AF is not an
            # associated-files array, including when referenced indirectly.
            if any(k in obj and not (isinstance(obj[k], DictionaryObject) and obj[k].get("/Type") == "/Font")
                   for k in ("/AF", "/EF", "/EmbeddedFiles")) or (
                "/Type" in obj and obj["/Type"] == "/EmbeddedFile"
            ) or ("/Subtype" in obj and obj["/Subtype"] == "/FileAttachment"):
                sys.exit(23)
            if rewritten and isinstance(obj, StreamObject) and "/Subtype" in obj and obj["/Subtype"] in ("/Image", "/Form"):
                graphics.add(id(obj))
            if prune and (any(k in obj for k in ("/OC", "/OCProperties", "/CharProcs", "/Pattern", "/AcroForm",
                                                 "/SMask", "/Alternates", "/AA", "/AP", "/Ref"))
                          or ("/Annots" in obj and obj["/Annots"])):
                # Other appearance streams and drawing contexts may resolve
                # names from the page. Never remove their resources by guesswork.
                prune = False
            if selected and "/XObject" in obj:
                resources = obj["/XObject"]
                if type(resources) is not DictionaryObject:
                    sys.exit(24)
                dictionaries[id(resources)] = resources
            pending.extend(obj.values())
    if not dictionaries and not graphics:
        return
    # A shared resource dictionary can carry a different page's form or
    # image. Require a drawing operator on a submitted page or nested form.
    visited, painted, used = set(), set(), {}
    def drawings(stream, resources, owner):
        if "/XObject" not in resources:
            return
        objects = resources["/XObject"]
        names = used.setdefault(id(objects), set())
        key = (id(owner), id(objects))
        if stream is None or key in visited:
            return
        visited.add(key)
        if not isinstance(stream, ContentStream):
            stream = ContentStream(stream, reader)
        for args, op in stream.operations:
            if op != b"Do":
                continue
            name, = args
            item = objects[name]
            names.add(name)
            painted.add(id(item))
            if item["/Subtype"] == "/Form":
                drawings(item, item["/Resources"] if "/Resources" in item else resources, item)
    def stamp_drawings(item, page):
        # A viewer paints a visible stamp's normal appearance separately from
        # page content. Do not treat other states or hidden stamps as drawn.
        if not isinstance(item, DictionaryObject) or item.get("/Subtype") != "/Stamp" or "/AP" not in item:
            return
        flags = item["/F"] if "/F" in item else 0
        if flags & (1 | 2 | 32 | 256) or "/OC" in item or "/AS" in item:
            return
        if "/CA" in item and not 0 < item["/CA"] <= 1:
            return
        appearance = item["/AP"]
        if type(appearance) is not DictionaryObject or set(appearance) != {"/N"}:
            return
        normal = appearance["/N"]
        if not isinstance(normal, StreamObject) or normal.get("/Subtype") != "/Form" or "/OC" in normal:
            return
        x0, y0, x1, y1 = item["/Rect"]
        for left, bottom, right, top in (page.mediabox, page.cropbox):
            if max(x0, left) >= min(x1, right) or max(y0, bottom) >= min(y1, top):
                return
        left, bottom, right, top = normal["/BBox"]
        if left < right and bottom < top and "/Resources" in normal:
            drawings(normal, normal["/Resources"], normal)
    for page in reader.pages:
        if "/Resources" in page and "/XObject" in page["/Resources"]:
            drawings(page.get_contents(), page["/Resources"], page)
        if "/Annots" in page:
            for entry in page["/Annots"]:
                stamp_drawings(entry.get_object(), page)
    # A thumbnail or another reference outside the resource table can
    # keep a removed image or form alive in the rebuilt file.
    if not graphics.issubset(painted):
        sys.exit(26)
    if all(id(objects[name]) in painted for objects in dictionaries.values() for name in objects):
        return
    if not prune:
        sys.exit(26)
    # Only the dictionaries of actual page and form content streams can
    # be edited. A shared dictionary keeps the union of all their Do calls.
    for key, names in used.items():
        objects = dictionaries[key]
        for name in list(objects):
            item = objects[name]
            if not isinstance(item, StreamObject) or item["/Subtype"] not in ("/Image", "/Form"):
                sys.exit(26)
            if name not in names:
                del objects[name]
    # Rebuild from reachable pages only. An incremental save could leave
    # detached streams in the payload even after removing their references.
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    out = Output()
    writer.write(out)
    out.seek(0)
    checked = PdfReader(out, strict=True)
    if len(checked.pages) != len(reader.pages):
        sys.exit(26)
    inspect_upload(checked, True, rewritten=True)
    emit(out)
    return True
def trim_document_properties(reader):
    # This reader holds only the temporary page selection, after inspection.
    # Root cloning preserves its form fields without copying the trailer Info.
    root = reader.root_object
    keys = ("/PageLabels", "/Outlines", "/Metadata")
    # The page exporter sets its own creator, producer and creation time.
    properties = set(reader.trailer["/Info"]) if "/Info" in reader.trailer else set()
    thumbnails = [page for page in reader.pages if "/Thumb" in page]
    if not thumbnails and not any(k in root for k in keys) and properties <= {"/CreationDate", "/Creator", "/Producer"}:
        return
    for page in thumbnails:
        # PdfReader.pages exposes a flattened view. The catalog clone follows its original page object.
        if page.indirect_reference is None:
            sys.exit(26)
        page.indirect_reference.get_object().pop("/Thumb", None)
    for key in keys:
        root.pop(key, None)
    writer = PdfWriter()
    writer.clone_reader_document_root(reader)
    out = Output()
    writer.write(out)
    out.seek(0)
    checked = PdfReader(out, strict=True)
    if len(checked.pages) != len(reader.pages) or any(k in checked.root_object for k in keys):
        sys.exit(26)
    if any("/Thumb" in page for page in checked.pages):
        sys.exit(26)
    # Metadata removal preserves the checked page graph, including widget appearances.
    # Reject any new unused resource instead of pruning and emitting a second payload.
    inspect_upload(checked, True, allow_pruning=False)
    emit(out)
try:
    reader = PdfReader(Document(Source()), strict=True)
    root = reader.root_object
    if "/AF" in root or ("/Names" in root and "/EmbeddedFiles" in root["/Names"]):
        sys.exit(27 if inspect else 23)
    count = int(root["/Pages"]["/Count"])
    if not 1 <= count <= max_pages or count != len(reader.pages):
        sys.exit(25)
    print("n", count)
    if inspect:
        rebuilt = inspect_upload(reader, inspect == 2)
        if inspect == 2 and not rebuilt:
            trim_document_properties(reader)
    elif pages:
        from math import isfinite
        from pypdf.generic import ArrayObject, DictionaryObject, NameObject, TextStringObject
        lengths = {"/Rect": (4,), "/C": (0, 1, 3, 4), "/IC": (0, 1, 3, 4), "/Border": (3,)}
        def number(value):
            return isinstance(value, (int, float)) and isfinite(value)
        def square(item, page):
            # Only direct values can enter the new annotation. add_annotation
            # supplies the destination page reference without cloning the source.
            if type(item) is not DictionaryObject or "/Subtype" not in item or "/Rect" not in item:
                raise Limit()
            if "/P" in item and item.raw_get("/P") != page.indirect_reference:
                raise Limit()
            mark = DictionaryObject()
            for key, value in item.items():
                if key == "/P":
                    continue
                if key in ("/Type", "/Subtype"):
                    valid = isinstance(value, NameObject) and value == ("/Annot" if key == "/Type" else "/Square")
                elif key in lengths:
                    valid = isinstance(value, ArrayObject) and len(value) in lengths[key] and all(map(number, value))
                    if valid and key in ("/C", "/IC"):
                        valid = all(0 <= n <= 1 for n in value)
                    if valid and key == "/Border":
                        valid = all(n >= 0 for n in value)
                elif key == "/Contents":
                    valid = isinstance(value, TextStringObject) and len(value) <= 4096
                elif key == "/F":
                    valid = isinstance(value, int) and 0 <= value < 2**32
                elif key == "/CA":
                    valid = number(value) and 0 <= value <= 1
                else:
                    raise Limit()
                if not valid:
                    raise Limit()
                mark[key] = value
            return mark
        writer = PdfWriter()
        for index in pages:
            page = reader.pages[index]
            if "/AF" in page:
                raise Limit()
            target = writer.add_page(page, excluded_keys=("/AA", "/AF", "/Annots"))
            if "/Annots" in page:
                annotations = page["/Annots"]
                if not isinstance(annotations, ArrayObject):
                    raise Limit()
                for entry in annotations:
                    writer.add_annotation(target, square(entry.get_object(), page))
        out = Output()
        writer.write(out)
        emit(out)
except Limit:
    sys.exit(22)
except Exception:
    sys.exit(24)
`

/** A parser rejection can leave a page unresolved without masking a source I/O failure. */
export class PdfParserError extends MediaArgumentError {}

/** A pre-submission refusal that smaller page groups can resolve. */
export class PdfUploadRefusal extends PdfParserError {}

function unavailable(): MediaArgumentError {
  return new PdfParserError('The desktop PDF reader needs bundled Python with pypdf for this file. Restore the desktop runtime or split the PDF into smaller files.')
}

/**
 * Use the trusted desktop runtime for a bounded export, metadata or upload inspection.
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
  let mode = 0
  if (request.inspect === 'selection') mode = 2
  else if (request.inspect === 'whole') mode = 1
  if (mode && indexes.length) throw new MediaArgumentError('Inspect only the final PDF payload.')
  const numbers = [size, windowBytes, batchBytes, maxPages, readBytes, mode, ...indexes]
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
  const invalid = new PdfParserError('Could not read this PDF with the bundled parser. Check the original or split it into smaller files.')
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
        let data: Uint8Array
        try {
          data = await read(offset, length)
        } catch (error) {
          // A queued reader recognizes cancellation by the original signal reason.
          // Preserve unrelated source failures even if the caller cancelled too.
          if (signal.aborted) {
            const fs = await import('@deepseek-ai/dsh-fs').catch(() => undefined)
            if (fs && error instanceof fs.FsError && error.code === 'FS_ABORTED') signal.throwIfAborted()
          }
          throw error
        }
        signal.throwIfAborted()
        if (data.byteLength !== length) throw new MediaArgumentError('The PDF changed during reading. Please reopen it.')
        child.stdin.write(data)
      } else if (command === 'n' && !count) {
        count = Number(value)
        if (!Number.isSafeInteger(count) || count < 1 || count > maxPages) throw invalid
      } else if (command === 'd' && count && (indexes.length || mode === 2) && value && value.length <= 65536) {
        const data = Buffer.from(value, 'base64')
        written += data.length
        if (written > batchBytes) throw invalid
        output.push(data)
      } else throw invalid
    }
    const code = await closed
    signal.throwIfAborted()
    if (code === 21 || !child.pid) throw unavailable()
    if (code === 23) throw new PdfUploadRefusal('Cannot export PDF pages containing file attachments.')
    if (code === 25) throw new PdfParserError(`A PDF must contain between 1 and ${maxPages} pages.`)
    if (code === 26) throw new PdfUploadRefusal('The selected PDF retains unused graphics from shared resources. No file was uploaded.')
    if (code === 27) throw new PdfCatalogAttachmentError('Cannot export PDF pages containing file attachments.')
    if (code === 28) throw new PdfUploadRefusal('The rebuilt PDF exceeds the upload limit. Select fewer pages. No file was uploaded.')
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
