/** Windows PDF rendering and Chinese OCR in a local process. @module */
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'

const BATCH_SIZE = 8
const OUTPUT_LIMIT = 16 * 1024 * 1024

// Keep the command fixed. Only the validated page indexes, edge and kind enter the environment.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$buffer = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($buffer)
$buffer.Position = 0
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$decoderType = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
$bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime]
$engineType = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$resultType = [Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
$recognizers = @($engineType::AvailableRecognizerLanguages | Where-Object { $_.LanguageTag -match '^zh(-|$)' })
$language = $recognizers | Where-Object { $_.LanguageTag -match '^zh-(Hans|CN|SG)' } | Select-Object -First 1
if (!$language) { $language = $recognizers[0] }
if (!$language) { exit 41 }
$engine = $engineType::TryCreateFromLanguage($language)
if (!$engine) { exit 41 }
$limit = [Math]::Min([int]$env:QC_OCR_MAX_EDGE, [int]$engineType::MaxImageDimension)
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
} | Select-Object -First 1
$asAction = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and !$_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
} | Select-Object -First 1
function Wait-Result($operation, $result) {
  $task = $asTask.MakeGenericMethod($result).Invoke($null, @($operation))
  return $task.GetAwaiter().GetResult()
}

function Read-Image($stream) {
  $decoder = Wait-Result ($decoderType::CreateAsync($stream)) $decoderType
  if ([double]$decoder.PixelWidth * $decoder.PixelHeight -gt 64000000) { throw 'Image too large.' }
  $scale = [Math]::Min(1.0, $limit / [Math]::Max($decoder.PixelWidth, $decoder.PixelHeight))
  $transform = [Windows.Graphics.Imaging.BitmapTransform,Windows.Foundation,ContentType=WindowsRuntime]::new()
  $transform.ScaledWidth = [uint32][Math]::Max(1.0, $scale * $decoder.PixelWidth)
  $transform.ScaledHeight = [uint32][Math]::Max(1.0, $scale * $decoder.PixelHeight)
  $operation = $decoder.GetSoftwareBitmapAsync(
    [Windows.Graphics.Imaging.BitmapPixelFormat,Windows.Foundation,ContentType=WindowsRuntime]::Bgra8,
    [Windows.Graphics.Imaging.BitmapAlphaMode,Windows.Foundation,ContentType=WindowsRuntime]::Premultiplied,
    $transform,
    [Windows.Graphics.Imaging.ExifOrientationMode,Windows.Foundation,ContentType=WindowsRuntime]::RespectExifOrientation,
    [Windows.Graphics.Imaging.ColorManagementMode,Windows.Foundation,ContentType=WindowsRuntime]::DoNotColorManage)
  $bitmap = Wait-Result $operation $bitmapType
  try {
    $recognition = Wait-Result ($engine.RecognizeAsync($bitmap)) $resultType
    return (($recognition.Lines | ForEach-Object { $_.Text }) -join [Environment]::NewLine)
  } finally { ([IDisposable]$bitmap).Dispose() }
}

# Verify Chinese and digits with a generated test image, independent of the user's file.
Add-Type -AssemblyName System.Drawing
$sample = [Drawing.Bitmap]::new(500, 110)
$graphics = [Drawing.Graphics]::FromImage($sample)
$font = [Drawing.Font]::new('Microsoft YaHei', 36)
$probe = [IO.MemoryStream]::new()
try {
  $graphics.Clear([Drawing.Color]::White)
  $graphics.DrawString('中文合同 7316', $font, [Drawing.Brushes]::Black, 20, 16)
  $sample.Save($probe, [Drawing.Imaging.ImageFormat]::Png)
  $probe.Position = 0
  $check = Read-Image ([IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($probe))
  if (($check -replace '\s', '') -ne '中文合同7316') { exit 42 }
} finally {
  $probe.Dispose()
  $font.Dispose()
  $graphics.Dispose()
  $sample.Dispose()
}

function Read-Page($document, $index) {
  $page = $document.GetPage($index)
  try {
    $size = $page.Size
    if ($size.Width -le 0 -or $size.Height -le 0) { throw 'Invalid page size.' }
    $scale = [Math]::Min(2.5, $limit / [Math]::Max($size.Width, $size.Height))
    $options = [Windows.Data.Pdf.PdfPageRenderOptions,Windows.Data.Pdf,ContentType=WindowsRuntime]::new()
    $options.DestinationWidth = [uint32][Math]::Max(1.0, $scale * $size.Width)
    $options.DestinationHeight = [uint32][Math]::Max(1.0, $scale * $size.Height)
    $pixels = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]::new()
    try {
      $render = $page.RenderToStreamAsync($pixels, $options)
      $asAction.Invoke($null, @($render)).GetAwaiter().GetResult() | Out-Null
      $pixels.Seek(0)
      return Read-Image $pixels
    } finally { ([IDisposable]$pixels).Dispose() }
  } finally { ([IDisposable]$page).Dispose() }
}

$source = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($buffer)
if ($env:QC_OCR_KIND -eq 'pdf') {
  $pdfType = [Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
  $pdf = Wait-Result ($pdfType::LoadFromStreamAsync($source)) $pdfType
}
$results = @(foreach ($value in $env:QC_OCR_INDEXES.Split(',')) {
  $index = [uint32]$value
  try {
    if ($env:QC_OCR_KIND -eq 'pdf') { $text = Read-Page $pdf $index }
    else { $text = Read-Image $source }
  } catch { $text = $null }
  @{ index = $index; text = $text }
})
[Console]::Write((ConvertTo-Json -InputObject $results -Compress))
`

type WindowsOcrCode = 'OCR_UNAVAILABLE' | 'OCR_OUTPUT_LIMIT' | 'OCR_FAILED' | 'OCR_TIMEOUT' | 'OCR_INVALID_REQUEST' | 'OCR_INVALID_RESPONSE'

class WindowsOcrError extends HarnessError {
  constructor(message: string, code: WindowsOcrCode, cause?: unknown) {
    super(message, code, { cause })
  }
}

function runBatch(
  bytes: Uint8Array, indexes: readonly number[], kind: 'pdf' | 'image', maxBuffer: number, maxEdge: number, signal?: AbortSignal,
): Promise<string> {
  const root = process.env.SystemRoot
  if (!root || !win32.isAbsolute(root)) throw new WindowsOcrError('Windows OCR requires a system directory.', 'OCR_UNAVAILABLE')
  const shell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const stop = (): void => { child.kill('SIGKILL') }
    const child = execFile(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 60_000, maxBuffer, killSignal: 'SIGKILL',
      env: {
        SystemRoot: root, WINDIR: root, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE,
        QC_OCR_KIND: kind, QC_OCR_MAX_EDGE: String(maxEdge), QC_OCR_INDEXES: indexes.join(','),
      },
    }, (error, stdout) => {
      signal?.removeEventListener('abort', stop)
      // Never include stderr, the source path or a fragment of a malformed transcript in diagnostics.
      if (signal?.aborted) reject(signal.reason instanceof Error ? signal.reason : new DOMException('Cancelled', 'AbortError'))
      else if (!error) resolve(stdout)
      else if (error.code === 41) reject(new WindowsOcrError('Install a Chinese OCR language pack in Windows Settings.', 'OCR_UNAVAILABLE', error))
      else if (error.code === 42) reject(new WindowsOcrError('Windows OCR failed the Chinese text and number test.', 'OCR_UNAVAILABLE', error))
      else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(new WindowsOcrError('Windows OCR exceeded its output limit.', 'OCR_OUTPUT_LIMIT', error))
      else if (error.killed) reject(new WindowsOcrError('Windows OCR timed out.', 'OCR_TIMEOUT', error))
      else reject(new WindowsOcrError('Windows OCR failed. Check local Windows PowerShell and OCR availability.', 'OCR_FAILED', error))
    })
    signal?.addEventListener('abort', stop, { once: true })
    child.stdin?.on('error', stop)
    child.stdin?.end(bytes)
  })
}

function parseBatch(stdout: string, indexes: readonly number[]): ({ text: string } | null)[] {
  let result: unknown
  try {
    result = JSON.parse(stdout)
  } catch (cause) {
    throw new WindowsOcrError('Windows OCR returned invalid JSON.', 'OCR_INVALID_RESPONSE', cause)
  }
  if (!Array.isArray(result) || result.length !== indexes.length) throw new WindowsOcrError('Windows OCR returned incomplete page results.', 'OCR_INVALID_RESPONSE')
  return result.map((page: unknown, offset) => {
    if (typeof page !== 'object' || page === null || !('index' in page) || page.index !== indexes[offset]
      || !('text' in page) || (typeof page.text !== 'string' && page.text !== null)) {
      throw new WindowsOcrError('Windows OCR returned invalid page results.', 'OCR_INVALID_RESPONSE')
    }
    return page.text === null ? null : { text: page.text }
  })
}

/**
 * Recognize selected pages with a tested Windows Chinese OCR engine.
 * @param bytes - authorized local file contents, sent to the system process through stdin.
 * @param pageIndexes - zero-based PDF page indexes, or zero for an image.
 * @param kind - file format used to choose the system decoder.
 * @param signal - when provided, cancellation stops the process and discards partial output.
 * @param options - maximum recognition edge in pixels (512–4096). Defaults to 3200, capped by Windows.
 * @returns one transcript per index, with null for individual failures. Throws if no page could be processed.
 */
export async function recognizeWindowsPages(
  bytes: Uint8Array, pageIndexes: readonly number[], kind: 'pdf' | 'image', signal?: AbortSignal,
  options: { maxEdge?: number } = {},
): Promise<({ text: string } | null)[]> {
  signal?.throwIfAborted()
  const maxEdge = options.maxEdge ?? 3200
  if (!Number.isSafeInteger(maxEdge) || maxEdge < 512 || maxEdge > 4096) {
    throw new WindowsOcrError('Invalid OCR edge length.', 'OCR_INVALID_REQUEST')
  }
  if (process.platform !== 'win32') throw new WindowsOcrError('Windows OCR requires Windows.', 'OCR_UNAVAILABLE')
  if (pageIndexes.some(index => !Number.isSafeInteger(index) || index < 0 || index > 0xFFFFFFFF || (kind === 'image' && index !== 0))) {
    throw new WindowsOcrError('Invalid local OCR page index.', 'OCR_INVALID_REQUEST')
  }
  const pages: ({ text: string } | null)[] = []
  let remaining = OUTPUT_LIMIT
  let lastFailure: WindowsOcrError | undefined
  for (let start = 0; start < pageIndexes.length; start += BATCH_SIZE) {
    signal?.throwIfAborted()
    const indexes = pageIndexes.slice(start, start + BATCH_SIZE)
    try {
      if (remaining <= 0) throw new WindowsOcrError('Windows OCR exceeded its output limit.', 'OCR_OUTPUT_LIMIT')
      const stdout = await runBatch(bytes, indexes, kind, remaining, maxEdge, signal)
      signal?.throwIfAborted()
      remaining -= Buffer.byteLength(stdout)
      pages.push(...parseBatch(stdout, indexes))
    } catch (error) {
      signal?.throwIfAborted()
      const failure = error instanceof WindowsOcrError ? error : new WindowsOcrError('Cannot start Windows OCR.', 'OCR_UNAVAILABLE', error)
      if (failure.code === 'OCR_UNAVAILABLE' || failure.code === 'OCR_OUTPUT_LIMIT') {
        if (!pages.some(Boolean)) throw failure
        pages.push(...Array<null>(pageIndexes.length - start).fill(null))
        break
      }
      lastFailure = failure
      pages.push(...indexes.map(() => null))
    }
  }
  if (pages.length && pages.every(page => page === null)) throw lastFailure ?? new WindowsOcrError('Windows OCR could not recognize the selected pages.', 'OCR_FAILED')
  return pages
}
