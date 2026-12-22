@echo off
rem Instala el motor de traduccion local (OPUS-MT grande, ingles -> espanol) en este equipo.
rem Solo hace falta una vez y necesita internet (unos 470 MB en %LOCALAPPDATA%\TraductorENES).
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0instalar-motor.ps1"
echo.
pause
exit /b 0
