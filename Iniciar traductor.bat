@echo off
rem Inicia el Traductor ingles -> espanol como aplicacion.
rem - Si el servidor local ya esta funcionando, solo abre la ventana de la app.
rem - Si no, lo arranca en segundo plano y despues abre la app.
rem - Si Node.js no esta disponible, abre la app directamente desde index.html.
rem Para cerrar el servidor: ejecuta "Detener traductor.bat".

setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0lanzar.ps1"
exit /b 0
