<# The private NSIS owner keeps its status window until the installed application presents a window. #>
param([Parameter(Mandatory)][string]$OwnerExe)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-installer-ui.ps1')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RestartFixture {
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
}
'@
$primary = 'HarnessInstaller.PrimaryWindow'
$marker = Join-Path (Split-Path $OwnerExe) 'finish-owner'
$release = Join-Path (Split-Path $OwnerExe) 'release-directory'
$released = Join-Path (Split-Path $OwnerExe) 'directory-released'
$installation = Join-Path (Split-Path $OwnerExe) 'install-root'
$backup = "$installation.old"
$launch = Join-Path (Split-Path $OwnerExe) 'launch-target'
$hold = Join-Path $installation 'hold-window'
$targetExe = Join-Path $installation 'restart-target.exe'
$otherExe = Join-Path (Split-Path $OwnerExe) 'restart-target.exe'
$testFiles = @($marker, $release, $released, $launch, $hold, $targetExe, $otherExe)
foreach ($path in $testFiles + @($installation, $backup)) {
    if (Test-Path -LiteralPath $path) { throw "Expected a fresh test directory, found $path" }
}

function Wait-VisibleText([Diagnostics.Process]$Application, [string]$Text) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($Application.HasExited) { throw "Process exited before showing '$Text'" }
        if ([InstallerCapture]::FindText($Application.Id, $Text) -ne [IntPtr]::Zero) { return }
        Start-Sleep -Milliseconds 40
    } while ($timer.Elapsed.TotalSeconds -lt 15)
    throw "Missing '$Text' in $([InstallerCapture]::VisibleText($Application.Id))"
}

function Assert-RestartPending([IntPtr]$Handle, [string]$State, [bool]$Marked, [bool]$Visible, [bool]$Minimized) {
    # Keep each negative case in place across multiple window searches.
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        if (-not [InstallerCapture]::IsWindow($Handle) -or
            ([InstallerCapture]::GetProp($Handle, $primary).ToInt64() -eq 1) -ne $Marked -or
            [InstallerCapture]::IsWindowVisible($Handle) -ne $Visible -or
            [RestartFixture]::IsIconic($Handle) -ne $Minimized) {
            throw "Unexpected test window state for $State"
        }
        if ($owner.HasExited -or $window.HasExited -or [InstallerCapture]::FindText($window.Id, $starting) -eq [IntPtr]::Zero) {
            throw "The $State dismissed the status window"
        }
        if ($elapsed.ElapsedMilliseconds -ge 600) { return }
        Start-Sleep -Milliseconds 40
    }
}

foreach ($interrupt in 'window', 'owner', 'handoff') {
    $owner = Start-Process -FilePath $OwnerExe -WindowStyle Hidden -PassThru
    $window = $null
    $target = $null
    $other = $null
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            $row = Get-CimInstance Win32_Process -Filter ("ParentProcessId={0} AND Name='rundll32.exe'" -f $owner.Id)
            if ($row) { $window = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue }
            if ($window -and $window.MainWindowHandle -ne 0) { break }
            if ($owner.HasExited -or $timer.Elapsed.TotalSeconds -gt 12) { throw 'No status window under the private owner' }
            Start-Sleep -Milliseconds 40
        } while ($true)
        New-Item -ItemType File -Path $release | Out-Null
        while (-not (Test-Path -LiteralPath $released)) {
            if ($owner.HasExited -or $timer.Elapsed.TotalSeconds -gt 15) { throw 'Owner did not release its working directory' }
            Start-Sleep -Milliseconds 40
        }
        # The window is alive while the installer promotes the staged application.
        if ($window.HasExited) { throw 'Status process exited before directory replacement' }
        Move-Item -LiteralPath $installation -Destination $backup
        Move-Item -LiteralPath $backup -Destination $installation
        if ($window.HasExited) { throw 'Status process exited during directory replacement' }
        if ($interrupt -eq 'window') {
            $window.Kill()
            New-Item -ItemType File -Path $marker | Out-Null
            if (-not $owner.WaitForExit(5000) -or $owner.ExitCode -ne 0) { throw 'Window failure changed owner completion' }
        } elseif ($interrupt -eq 'owner') {
            $owner.Kill()
            if (-not $owner.WaitForExit(5000)) { throw 'Owner did not exit after termination' }
        } else {
            Wait-VisibleText $window 'Installing the "update". It''s almost ready.'
            Copy-Item -LiteralPath $OwnerExe -Destination $otherExe
            Copy-Item -LiteralPath $OwnerExe -Destination $targetExe
            $dialog = 'The restart test application is visible.'
            $other = Start-Process -FilePath $otherExe -WindowStyle Normal -PassThru
            Wait-VisibleText $other $dialog

            New-Item -ItemType File -Path $hold | Out-Null
            New-Item -ItemType File -Path $launch | Out-Null
            $starting = 'Starting the updated application.'
            Wait-VisibleText $window $starting
            $peer = [InstallerCapture]::TopLevel([InstallerCapture]::FindText($other.Id, $dialog))
            Assert-RestartPending $peer 'other installation' $true $true $false

            $target = Start-Process -FilePath $targetExe -WindowStyle Normal -PassThru
            Wait-VisibleText $target $dialog
            $handle = [InstallerCapture]::TopLevel([InstallerCapture]::FindText($target.Id, $dialog))
            Assert-RestartPending $handle 'unmarked auxiliary window' $false $true $false

            [InstallerCapture]::Click([InstallerCapture]::FindButton($target.Id, 'Prepare hidden primary'))
            $timer.Restart()
            while ([InstallerCapture]::GetProp($handle, $primary) -eq [IntPtr]::Zero) {
                if ($target.HasExited -or $timer.Elapsed.TotalSeconds -gt 5) { throw 'Target did not mark its hidden primary window' }
                Start-Sleep -Milliseconds 40
            }
            Assert-RestartPending $handle 'hidden primary window' $true $false $false
            [void][RestartFixture]::ShowWindow($handle, 7) # SW_SHOWMINNOACTIVE
            Assert-RestartPending $handle 'minimized primary window' $true $true $true

            [void][RestartFixture]::ShowWindow($handle, 9) # SW_RESTORE
            Wait-VisibleText $target $dialog
            if ([RestartFixture]::IsIconic($handle)) { throw 'Target primary window did not restore' }
            if (-not $owner.WaitForExit(5000) -or $owner.ExitCode -ne 0) { throw 'Visible application did not complete the handoff' }
        }
        if (-not $window.WaitForExit(5000)) { throw 'The status window survived its owner' }
    } finally {
        if (-not $owner.HasExited) { $owner.Kill(); $owner.WaitForExit() }
        if ($window -and -not $window.HasExited) { $window.Kill(); $window.WaitForExit() }
        foreach ($application in @($target, $other)) {
            if ($application) {
                if (-not $application.HasExited) { $application.Kill(); $application.WaitForExit() }
                $application.Dispose()
            }
        }
        foreach ($file in $testFiles) {
            if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
        }
        if (Test-Path -LiteralPath $installation) { [IO.Directory]::Delete($installation) }
        if (Test-Path -LiteralPath $backup) { [IO.Directory]::Delete($backup) }
        $owner.Dispose()
        if ($window) { $window.Dispose() }
    }
}
