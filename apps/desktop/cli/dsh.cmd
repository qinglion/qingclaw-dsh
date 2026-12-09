@echo off
setlocal DisableDelayedExpansion
rem Leave batch context before running the CLI so cmd does not prompt on Ctrl+C.
goto :qingclaw_end_batch 2>nul || "%~dp0..\..\primary-runtime\dependencies\node\bin\node.exe" "%~dp0..\windows-launcher.cjs" %*
