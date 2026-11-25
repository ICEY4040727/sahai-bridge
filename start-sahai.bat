@echo off
REM Sahai launcher - ASCII only (Windows Chinese locale safe).
REM Default: single process on port 49381 with built frontend assets.
REM Usage: start-sahai.bat        single process (recommended)
REM        start-sahai.bat dev    two-process hot-reload development mode
chcp 65001 >nul
setlocal

set ROOT=%~dp0
set PORT=49381
set API_PORT=49382
set HOST=::
set MODE=%~1

if /I "%MODE%"=="dev" goto :DEV_MODE

:SINGLE_MODE
if not exist "%ROOT%packages\frontend\dist\index.html" (
  echo Frontend build missing. Running bun run build ...
  pushd "%ROOT%" >nul
  call bun run build
  set BUILD_ERROR=%errorlevel%
  popd >nul
  if not "%BUILD_ERROR%"=="0" (
    echo Build failed. Aborting.
    exit /b 1
  )
)

netstat -ano | findstr /C:":%PORT% " | findstr /C:"LISTENING" >nul
if %errorlevel% equ 0 (
  echo Sahai is already running at http://localhost:%PORT%/sessions
  pause
  exit /b 0
)

echo Starting Sahai single process on http://localhost:%PORT%/sessions
pushd "%ROOT%" >nul
call bun run bin\sahai.ts --no-open
set RUN_ERROR=%errorlevel%
popd >nul
exit /b %RUN_ERROR%

:DEV_MODE
echo Starting dev mode: backend :%API_PORT% + frontend :%PORT%
start "Sahai Backend" /D "%ROOT%packages\backend" cmd /k "chcp 65001 >nul && bun run src\index.ts"
start "Sahai Frontend" /D "%ROOT%packages\frontend" cmd /k "chcp 65001 >nul && bun run dev"
echo Open http://localhost:%PORT%/sessions
pause
