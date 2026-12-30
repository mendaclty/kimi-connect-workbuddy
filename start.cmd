@echo off
cd /d "%~dp0"
if not exist data mkdir data
start "kimi-cnt-workbuddy" /min cmd /c "node src\server.js >> data\server.log 2>&1"
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:17891/admin"
