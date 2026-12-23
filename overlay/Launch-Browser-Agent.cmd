@echo off
setlocal
title Browser Agent Server
cd /d "%~dp0"
if errorlevel 1 goto missing
if not exist "node_modules\tsx\package.json" goto dependencies
where node >nul 2>nul
if errorlevel 1 goto missingnode
where npm >nul 2>nul
if errorlevel 1 goto missingnode
echo Checking the AI connection before starting the server...
call npm run doctor -w server
if errorlevel 1 goto failed
if exist "stt\.venv\Scripts\python.exe" (
  echo Starting local speech-to-text in a minimized window...
  start "Browser Agent speech-to-text" /min "stt\.venv\Scripts\python.exe" "stt\server.py"
  set "STT_BASE_URL=http://127.0.0.1:8788/v1"
)
echo.
echo Keep this window open while using Browser Agent.
echo In Chrome, return to your website and press Reconnect in the overlay.
echo Connected means the local server is available; send a task to test AI responses.
call npm run start -w server
set "AGENT_EXIT=%ERRORLEVEL%"
echo.
echo The server stopped. If port 8787 is already in use, close the other Browser Agent server first.
pause
exit /b %AGENT_EXIT%
:failed
echo.
echo The AI check failed. Review the explanation above; the server was not started.
echo No API key values have been printed.
pause
exit /b 1
:dependencies
echo Dependencies are missing. Open a terminal beside this launcher and run npm ci.
pause
exit /b 1
:missingnode
echo Node.js and npm must be available in PATH. Open this launcher after installing Node.js.
pause
exit /b 1
:missing
echo The project folder is unavailable. Keep this launcher in the overlay project folder.
pause
exit /b 1
