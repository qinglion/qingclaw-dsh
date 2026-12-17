# Exercise the production NSIS directory transaction with private installation directories.
param(
  [Parameter(Mandatory)][string]$Makensis,
  [Parameter(Mandatory)][string]$SevenZip,
  [string]$FrameLibrary,
  [string]$PreviousHelperDirectory,
  [string]$NewHelperDirectory,
  [scriptblock]$SignExecutable
)
$ErrorActionPreference = 'Stop'
$Makensis = [System.IO.Path]::GetFullPath($Makensis)
$SevenZip = [System.IO.Path]::GetFullPath($SevenZip)
if ($FrameLibrary) { $FrameLibrary = [System.IO.Path]::GetFullPath($FrameLibrary) }
if (($PreviousHelperDirectory -or $NewHelperDirectory) -and !($PreviousHelperDirectory -and $NewHelperDirectory -and $FrameLibrary)) {
  throw 'The upgrade smoke requires both private helper builds and the installer UI library'
}
$scratch = [System.IO.Directory]::CreateTempSubdirectory('dsh-directory-smoke-').FullName
$fixture = Join-Path $PSScriptRoot '../tests/fixtures/installer-directory-smoke.nsi'

function Invoke-Checked([string]$Executable, [string[]]$Arguments) {
  & $Executable @Arguments | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "$Executable exited with $LASTEXITCODE" }
}

try {
  $payload = Join-Path $scratch 'payload'
  New-Item -ItemType Directory -Path $payload | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $payload 'asset.txt'), 'new asset')
  $deepPayload = Join-Path $payload (('nested-' * 20) + '\asset-' + ('x' * 60) + '.txt')
  [IO.Directory]::CreateDirectory((Split-Path $deepPayload -Parent)) | Out-Null
  [IO.File]::WriteAllText($deepPayload, 'long path asset')
  $archive = Join-Path $scratch 'payload.7z'
  Invoke-Checked $SevenZip @('a', '-bd', '-t7z', $archive, "$payload/*")
  $brokenArchive = Join-Path $scratch 'broken.7z'
  [System.IO.File]::WriteAllText($brokenArchive, 'invalid archive')

  $modes = @('first', 'upgrade', 'transient-lock', 'locked', 'locked-stage', 'missing-stage', 'restore-conflict', 'broken', 'cancelled')
  if ($FrameLibrary) {
    $strings = Join-Path $scratch 'strings.nsh'
    $render = @'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const { renderInstallerStrings, readInstallerLocales } = await import(pathToFileURL(process.argv[1]))
writeFileSync(process.argv[2], renderInstallerStrings(readInstallerLocales()))
'@
    Invoke-Checked node @('--input-type=module', '-e', $render, (Join-Path $PSScriptRoot 'installer-locales.mjs'), $strings)
    if ($PreviousHelperDirectory) { $modes = @('legacy-helper') + $modes }
  }
  foreach ($mode in $modes) {
    $caseRoot = Join-Path $scratch $mode
    $target = Join-Path $caseRoot 'Application'
    New-Item -ItemType Directory -Path $caseRoot | Out-Null
    if ($mode -ne 'first') {
      New-Item -ItemType Directory -Path $target | Out-Null
      [System.IO.File]::WriteAllText((Join-Path $target 'asset.txt'), 'old asset')
      [System.IO.File]::WriteAllText((Join-Path $target 'obsolete.txt'), 'old only')
      $oldDeep = Join-Path $target ([IO.Path]::GetRelativePath($payload, $deepPayload))
      [IO.Directory]::CreateDirectory((Split-Path $oldDeep -Parent)) | Out-Null
      [IO.File]::WriteAllText($oldDeep, 'old long path asset')
    }
    $probe = Join-Path $caseRoot 'probe.exe'
    $caseArchive = if ($mode -eq 'broken') { $brokenArchive } else { $archive }
    $reportDir = Join-Path $caseRoot 'installer-logs'
    $compileArgs = @('/V2', "/DOUTPUT_FILE=$probe", "/DPAYLOAD_FILE=$caseArchive", "/DTARGET_DIR=$target", "/DDSH_SEVENZIP_PATH=$SevenZip")
    if ($FrameLibrary) { $compileArgs += @("/DSOURCE_DLL=$FrameLibrary", "/DREPORT_DIR=$reportDir", "/DSTRINGS_FILE=$strings") }
    if ($mode -eq 'legacy-helper') {
      $relativeBin = 'resources\app.asar.unpacked\dsh\node_modules\@deepseek-ai\dsh-cua-windows\native\bin\win-x64'
      $staged = Join-Path $payload $relativeBin
      New-Item -ItemType Directory -Path $staged -Force | Out-Null
      Copy-Item -Path (Join-Path $NewHelperDirectory '*') -Destination $staged -Recurse
      $upgrade = Join-Path $scratch 'upgrade.7z'
      Invoke-Checked $SevenZip @('a', '-bd', '-t7z', $upgrade, "$payload/*")
      $compileArgs = $compileArgs -replace '^/DPAYLOAD_FILE=.*$', "/DPAYLOAD_FILE=$upgrade"
      $compileArgs += '/DLEGACY_HELPER'
    }
    if ($mode -eq 'missing-stage') { $compileArgs += '/DMISSING_STAGE' }
    if ($mode -eq 'locked-stage') { $compileArgs += '/DLOCKED_STAGE' }
    if ($mode -eq 'restore-conflict') { $compileArgs += '/DRESTORE_CONFLICT' }
    if ($mode -eq 'cancelled') { $compileArgs += '/DCANCELLED' }
    Invoke-Checked $Makensis ($compileArgs + $fixture)
    if ($null -ne $SignExecutable) { & $SignExecutable $probe }
    $handle = $null
    $process = $null
    $helper = $null
    try {
      if ($mode -eq 'legacy-helper') {
        $bin = Join-Path $target $relativeBin
        New-Item -ItemType Directory -Path $bin -Force | Out-Null
        Copy-Item -Path (Join-Path $PreviousHelperDirectory '*') -Destination $bin -Recurse
        $binary = Join-Path $bin 'dsh-cua-windows.exe'
        $key = (Get-FileHash -LiteralPath $binary).Hash.ToLowerInvariant()
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $scope = [Text.Encoding]::UTF8.GetBytes("$sid`:$([Diagnostics.Process]::GetCurrentProcess().SessionId)")
        $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($scope)).ToLowerInvariant()
        $helper = Start-Process -FilePath $binary -WorkingDirectory $bin -WindowStyle Hidden -PassThru -ArgumentList @(
          '--shared-server','--runtime-key',$key,'--connect-timeout-ms','600000','--grace-ms','60000')
        $lease = [IO.Pipes.NamedPipeClientStream]::new('.', "dsh-cua-$hash-$key", 'InOut')
        try {
          $lease.Connect(10000)
          $reader = [IO.StreamReader]::new($lease)
          $hello = [Text.Encoding]::UTF8.GetBytes((@{ type = 'lease'; runtimeKey = $key } | ConvertTo-Json -Compress) + "`n")
          $lease.Write($hello)
          $ready = $reader.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(5)).GetAwaiter().GetResult() | ConvertFrom-Json
          if ($ready.pid -ne $helper.Id) { throw 'Use a private legacy build with no running service' }
          $maintenance = Join-Path $NewHelperDirectory 'dsh-cua-windows.exe'
          & $maintenance --retire-idle-server $binary
          if ($LASTEXITCODE -ne 1 -or $helper.HasExited) { throw 'Active lease was not protected' }
        } finally { $lease.Dispose() }
        $other = Join-Path $caseRoot 'dsh-cua-windows.exe'
        Copy-Item -LiteralPath $binary -Destination $other
        & $maintenance --retire-idle-server $other
        if ($LASTEXITCODE -ne 1 -or $helper.HasExited) { throw 'Another installation lost its helper' }
        $elapsed = [Diagnostics.Stopwatch]::StartNew()
      }
      if ($mode -in @('locked', 'transient-lock')) {
        $handle = [System.IO.File]::Open((Join-Path $target 'asset.txt'), 'Open', 'Read', 'Read')
      }
      $process = Start-Process -FilePath $probe -ArgumentList '/S' -WindowStyle Hidden -PassThru
      if ($mode -eq 'transient-lock') {
        $deadline = [Diagnostics.Stopwatch]::StartNew()
        $observedFailure = $false
        while (-not $process.HasExited -and $deadline.Elapsed.TotalSeconds -lt 30) {
          $pluginPath = "$target.plugin-dir"
          if (Test-Path -LiteralPath $pluginPath) {
            $trace = Join-Path ([IO.File]::ReadAllText($pluginPath)) 'directory-operations.log'
            if (Test-Path -LiteralPath $trace) {
              $stream = [IO.File]::Open($trace, 'Open', 'Read', 'ReadWrite')
              $reader = [IO.StreamReader]::new($stream)
              try { $attempts = $reader.ReadToEnd() } finally { $reader.Dispose() }
              if ($attempts -match 'Windows error: (5|32|33)\b') {
                $observedFailure = $true
                break
              }
            }
          }
          Start-Sleep -Milliseconds 20
        }
        if (-not $observedFailure) { throw 'Transient-lock smoke did not observe the failed operation before release' }
        $handle.Dispose()
        $handle = $null
      }
      if (-not $process.WaitForExit(60000)) {
        $process.Kill($true)
        $process.WaitForExit()
        throw "Directory smoke $mode did not exit within 60 seconds"
      }
      $expectedExit = if ($mode -in @('first', 'upgrade', 'transient-lock', 'legacy-helper')) { 0 } else { 2 }
      if ($process.ExitCode -ne $expectedExit) {
        throw "Directory smoke $mode exited with $($process.ExitCode), expected $expectedExit"
      }
      if ($helper) {
        if (-not $helper.HasExited) { throw 'Old service survived the update' }
        if ((Get-FileHash $binary).Hash -ne (Get-FileHash $maintenance).Hash) { throw 'Wrong helper after promotion' }
        Write-Output "Legacy service removal and test payload upgrade took $($elapsed.ElapsedMilliseconds) ms"
      }
    } finally {
      if ($helper) {
        if (-not $helper.HasExited) { $helper.Kill(); $helper.WaitForExit() }
        $helper.Dispose()
      }
      if ($null -ne $handle) { $handle.Dispose() }
      if ($null -ne $process) {
        if (-not $process.HasExited) { $process.Kill($true); $process.WaitForExit() }
        $process.Dispose()
      }
    }
    if ($mode -eq 'restore-conflict') {
      $backups = @(Get-ChildItem -LiteralPath $caseRoot -Directory -Filter 'Application.old-*')
      if ($backups.Count -ne 1 -or [IO.File]::ReadAllText((Join-Path $backups[0].FullName 'asset.txt')) -ne 'old asset' -or
          [IO.File]::ReadAllText((Join-Path $backups[0].FullName 'obsolete.txt')) -ne 'old only' -or
          [IO.File]::ReadAllText((Join-Path "$target.conflict" 'unrelated.txt')) -ne 'unrelated file') {
        throw 'Failed restoration did not preserve the backup and the conflicting destination'
      }
      if ((Test-Path -LiteralPath $target) -or @(Get-ChildItem -LiteralPath $caseRoot -Directory -Filter 'Application.new-*').Count -ne 0) {
        throw 'Reported restoration failure retried recovery or retained its unlocked staging directory'
      }
      if ($FrameLibrary) {
        $reports = @(Get-ChildItem -LiteralPath $reportDir -File)
        if ($reports.Count -ne 1) { throw 'Failed restoration did not save exactly one report' }
        $report = Get-Content -LiteralPath $reports[0].FullName -Raw -Encoding UTF8
        foreach ($expected in @('promote: Windows error: 183', 'restore: Windows error: 183', 'Restoration error: 183', "Preserved backup: $($backups[0].FullName)")) {
          if (-not $report.Contains($expected)) { throw "Failed restoration report lacks '$expected'" }
        }
      }
      Write-Output "Directory replacement smoke passed: $mode"
      continue
    }
    $expectedAsset = if ($expectedExit -eq 0) { 'new asset' } else { 'old asset' }
    if ([System.IO.File]::ReadAllText((Join-Path $target 'asset.txt')) -ne $expectedAsset) {
      throw "Directory smoke $mode changed the wrong version"
    }
    $expectObsolete = $expectedExit -ne 0
    if ((Test-Path -LiteralPath (Join-Path $target 'obsolete.txt')) -ne $expectObsolete) {
      throw "Directory smoke $mode did not preserve the expected old-only file state"
    }
    if (@(Get-ChildItem -LiteralPath $caseRoot -Directory | Where-Object Name -notin @('Application', 'installer-logs')).Count -ne 0) {
      throw "Directory smoke $mode left transaction directories behind"
    }
    if ($FrameLibrary) {
      $reports = @(if (Test-Path -LiteralPath $reportDir) { Get-ChildItem -LiteralPath $reportDir -File })
      if ($mode -eq 'broken') {
        if ($reports.Count -ne 1 -or $reports[0].Name -notmatch '^extract-failure-20\d{6}-\d{6}\.log$') {
          throw "Directory smoke $mode did not save exactly one extraction report"
        }
        $report = Get-Content -LiteralPath $reports[0].FullName -Raw -Encoding UTF8
        foreach ($expected in @('Result: 7-Zip exit code 2 (fatal error)', "Archive: $caseArchive", 'Cannot open the file as [7z] archive')) {
          if (-not $report.Contains($expected)) { throw "Directory smoke $mode report lacks '$expected'" }
        }
      } elseif ($mode -in @('locked', 'locked-stage', 'missing-stage')) {
        if ($reports.Count -ne 1 -or $reports[0].Name -notmatch '^directory-failure-20\d{6}-\d{6}\.log$') {
          throw "Directory smoke $mode did not save exactly one directory report"
        }
        $report = Get-Content -LiteralPath $reports[0].FullName -Raw -Encoding UTF8
        $expectedError = if ($mode -ne 'missing-stage') { '(5|32|33)' } else { '2' }
        if ($report -notmatch "Windows error: $expectedError\b") { throw "Directory smoke $mode reported an unexpected Windows error" }
        foreach ($expected in @('Operation: MoveFileExW', 'Restoration error: 0')) {
          if (-not $report.Contains($expected)) { throw "Directory smoke $mode report lacks '$expected'" }
        }
        $attempts = ([regex]::Matches($report, 'Windows error: ')).Count - 1
        $expectedAttempts = if ($mode -ne 'missing-stage') { 10 } else { 1 }
        if ($attempts -ne $expectedAttempts) { throw "Directory smoke $mode recorded $attempts failed attempts, expected $expectedAttempts" }
      } elseif ($reports.Count -ne 0) {
        throw "Directory smoke $mode saved an unexpected extraction report"
      }
    }
    Write-Output "Directory replacement smoke passed: $mode"
  }
} finally {
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\') + '\'
  $resolvedScratch = [System.IO.Path]::GetFullPath($scratch)
  if (-not $resolvedScratch.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing cleanup outside the temporary root: $resolvedScratch"
  }
  Remove-Item -LiteralPath $resolvedScratch -Recurse -Force
}
