@echo off
setlocal
cd /d "%~dp0"
if not exist ".runtime\node\node.exe" (
  echo EDGE_NODE_24_REQUIRED: instale Node 24 em .runtime\node ou use Node 24 pelo terminal.
  exit /b 1
)
".runtime\node\node.exe" --import tsx src/server.ts %*
exit /b %errorlevel%
