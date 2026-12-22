@echo off
rem Detiene el servidor local del Traductor (solo los procesos node que ejecutan servidor.js).
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*servidor.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo Traductor detenido.
exit /b 0
