@echo off
setlocal
rem Thin wrapper so you can type `kosa ...` from cmd/PowerShell.
rem Add this directory to PATH (System Properties -> Environment Variables).
set "SCRIPT_DIR=%~dp0"
for %%i in ("%SCRIPT_DIR%..") do set "REPO_DIR=%%~fi"
corepack pnpm -C "%REPO_DIR%" --filter @kosa/cli --silent kosa %*
