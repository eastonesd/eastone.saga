@echo off
rem Stop all AIDPF services. Data is kept.
cd /d "%~dp0"
docker compose down
echo.
echo AIDPF stopped. Data is kept. Double-click START.bat to run again.
pause
