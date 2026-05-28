@echo off
title FB Group CRM Auto-Sync Server
echo Starting Facebook Group CRM Auto-Sync Server...

cd /d "%~dp0"

if not exist node_modules (
    echo node_modules not found. Installing dependencies...
    call npm install
)

echo Starting Node.js server...
start /b node server.js

echo Waiting for server to initialize...
timeout /t 3 /nobreak >nul

echo Opening dashboard in your default browser...
start http://localhost:3000

echo.
echo Server is running! Please keep this window open while using the CRM.
echo Press Ctrl+C to stop.
echo.
pause
