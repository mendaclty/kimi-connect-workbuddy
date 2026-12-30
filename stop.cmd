@echo off
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*kimi-cnt-workbuddy*src*server.js*' -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*src\server.js*' -and $_.CommandLine -like '*kimi-cnt-workbuddy*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
