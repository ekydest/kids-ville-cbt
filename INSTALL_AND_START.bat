@echo off
title Kids-Ville CBT Setup
echo ===========================================
echo       KIDS-VILLE ACADEMY CBT
echo ===========================================
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node.js LTS from https://nodejs.org/
  pause
  exit /b 1
)
echo Installing project dependencies...
call npm install
if errorlevel 1 (
  echo Installation failed. Check the error above.
  pause
  exit /b 1
)
echo.
echo Starting Kids-Ville CBT...
call npm start
pause
