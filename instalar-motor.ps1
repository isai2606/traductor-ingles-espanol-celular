<#
  Instalador del motor de traduccion local (OPUS-MT grande, ingles -> espanol).

  Que hace:
   1. Instala el programa del motor (transformers.js + ONNX Runtime) con npm
      en %LOCALAPPDATA%\TraductorENES\motor
   2. Descarga el modelo grande de alta calidad (~335 MB) en
      %LOCALAPPDATA%\TraductorENES\modelos

  No guarda nada en OneDrive. Solo hace falta ejecutarlo una vez y necesita
  conexion a internet; despues la app traduce sin internet y sin cuota.
  Requiere Node.js (ya necesario para Iniciar traductor.bat).
#>

$ErrorActionPreference = 'Continue'
$base = Join-Path $env:LOCALAPPDATA 'TraductorENES'
$motorDir = Join-Path $base 'motor'
New-Item -ItemType Directory -Force -Path $motorDir | Out-Null

Write-Host ''
Write-Host '=== Instalando el motor de traduccion local ==='
Write-Host "Carpeta: $base"
Write-Host ''

$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $npm) {
  Write-Host 'ERROR: no se encontro npm. Instala Node.js desde https://nodejs.org y vuelve a ejecutar este archivo.'
  exit 1
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host 'ERROR: no se encontro node. Instala Node.js desde https://nodejs.org y vuelve a ejecutar este archivo.'
  exit 1
}

Write-Host '1/2 Instalando el programa del motor (unos 460 MB)...'
& $npm.Source install --prefix $motorDir '@huggingface/transformers@4.3.2' --no-audit --no-fund --loglevel=error
if ($LASTEXITCODE -ne 0) {
  Write-Host ''
  Write-Host 'ERROR: no se pudo instalar el programa del motor. Comprueba la conexion a internet y vuelve a intentarlo.'
  exit 1
}

Write-Host '2/2 Descargando el modelo de traduccion (~335 MB). La primera vez tarda unos minutos...'
& $node.Source (Join-Path $PSScriptRoot 'motor-local.js') --descargar 2>$null
if ($LASTEXITCODE -ne 0) {
  Write-Host ''
  Write-Host 'ERROR: no se pudo descargar el modelo. Comprueba la conexion a internet y vuelve a intentarlo.'
  exit 1
}

Write-Host ''
Write-Host 'Listo. Abre la app con "Iniciar traductor.bat": la insignia debe decir "Motor local activo".'
exit 0
