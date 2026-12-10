@echo off
setlocal
pushd "%~dp0" || exit /b 1
bun src\cli.ts %*
set "rc=%errorlevel%"
popd
exit /b %rc%
