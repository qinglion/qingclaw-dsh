/** Native Windows OCR. Only an explicit local Word picture read loads this module. @module */
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'

// Pass only authorized image bytes through stdin. No document path or content is part of the script.
const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$decoderType = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$engineType = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$resultType = [Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
$engine = $engineType::TryCreateFromUserProfileLanguages()
if (!$engine) { throw 'No local OCR language.' }
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
} | Select-Object -First 1
function Wait-Result($operation, $result) {
  $task = $asTask.MakeGenericMethod($result).Invoke($null, @($operation))
  return $task.GetAwaiter().GetResult()
}

$buffer = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($buffer)
$buffer.Position = 0
$stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($buffer)
$decoder = Wait-Result ($decoderType::CreateAsync($stream)) $decoderType
if ([double]$decoder.PixelWidth * $decoder.PixelHeight -gt 64000000) { throw 'Image too large.' }
$limit = [Math]::Min(3200, [int]$engineType::MaxImageDimension)
$scale = [Math]::Min(1.0, $limit / [Math]::Max([double]$decoder.PixelWidth, [double]$decoder.PixelHeight))
$transform = [Windows.Graphics.Imaging.BitmapTransform,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::new()
$transform.ScaledWidth = [uint32][Math]::Max(1.0, $scale * $decoder.PixelWidth)
$transform.ScaledHeight = [uint32][Math]::Max(1.0, $scale * $decoder.PixelHeight)
$operation = $decoder.GetSoftwareBitmapAsync(
  [Windows.Graphics.Imaging.BitmapPixelFormat,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::Bgra8,
  [Windows.Graphics.Imaging.BitmapAlphaMode,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::Premultiplied,
  $transform,
  [Windows.Graphics.Imaging.ExifOrientationMode,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::RespectExifOrientation,
  [Windows.Graphics.Imaging.ColorManagementMode,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::DoNotColorManage)
$bitmap = Wait-Result $operation $bitmapType
$recognition = Wait-Result ($engine.RecognizeAsync($bitmap)) $resultType
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::Write(($recognition.Lines | ForEach-Object { $_.Text }) -join [Environment]::NewLine)
`

/**
 * Read a single image with the local Windows OCR language pack in a separate process.
 * @param bytes - original raster image from an authorized Word source.
 * @param signal - cancellation terminates the recognizer.
 * @returns detected lines, or undefined when Windows cannot process this image.
 */
export async function recognizeWindowsImage(bytes: Uint8Array, signal: AbortSignal): Promise<string | undefined> {
  signal.throwIfAborted()
  const root = process.env.SystemRoot
  if (!root || !win32.isAbsolute(root)) return undefined
  const shell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const child = execFile(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 30_000, maxBuffer: 512 * 1024, killSignal: 'SIGKILL',
      env: { SystemRoot: root, WINDIR: root, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE },
    }, (error, stdout) => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(signal.reason instanceof Error ? signal.reason : new DOMException('Cancelled', 'AbortError'))
      else resolve(error ? undefined : stdout)
    })
    const stop = (): void => { child.kill('SIGKILL') }
    signal.addEventListener('abort', stop, { once: true })
    child.stdin?.on('error', stop)
    child.stdin?.end(bytes)
  })
}
