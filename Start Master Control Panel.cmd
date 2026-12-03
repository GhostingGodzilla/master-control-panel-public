@echo off
where node >nul 2>nul
if errorlevel 1 (
  echo The panel needs Node.js 22 or newer. Install it from https://nodejs.org and open this file again.
  pause
  exit /b 1
)
node "%~dp0scripts\launch.js" %*
if errorlevel 1 (
  echo Could not open the Master Control Panel. Read the error above.
  pause
)
