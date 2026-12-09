@echo off
setlocal DisableDelayedExpansion
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0..\..\primary-runtime\dependencies\node\bin\node.exe" "%~dp0..\windows-launcher.cjs" %*
exit /b %errorlevel%
