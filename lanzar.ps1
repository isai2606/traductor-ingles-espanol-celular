<#
  Lanzador del Traductor ingles -> espanol.

  Que hace:
   1. Comprueba si el servidor local (127.0.0.1:4173) ya esta respondiendo.
   2. Si no responde, lo arranca en segundo plano (oculto) con Node.js y espera a que este listo.
   3. Abre la app en una ventana propia (modo app) con Edge o Chrome.
   4. Si Node no esta instalado o el servidor no llega a arrancar, abre la app
      directamente desde el archivo index.html (no necesita servidor).
#>

param([switch]$NoOpen)

$ErrorActionPreference = 'SilentlyContinue'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$port = 4173
$baseUrl = "http://127.0.0.1:$port"
$appUrl = "$baseUrl/index.html"

function Test-Server {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/manifest.webmanifest" -TimeoutSec 1
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Find-Browser {
  $candidates = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  return $null
}

function Open-AppWindow([string]$target) {
  $browser = Find-Browser
  if ($browser) {
    Start-Process -FilePath $browser -ArgumentList "--app=`"$target`"", '--window-size=1060,900'
  } else {
    # Sin Edge/Chrome: se abre en el navegador predeterminado.
    Start-Process $target
  }
}

# 1 y 2. Servidor local
if (-not (Test-Server)) {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if ($node) {
    $env:TRADUCTOR_NO_OPEN = '1'   # la ventana la abre este lanzador, no el servidor
    $serverScript = Join-Path $dir 'servidor.js'
    Start-Process -FilePath $node.Source -ArgumentList "`"$serverScript`"" -WorkingDirectory $dir -WindowStyle Hidden

    # Espera hasta ~6 segundos a que el servidor conteste.
    for ($i = 0; $i -lt 24; $i++) {
      if (Test-Server) { break }
      Start-Sleep -Milliseconds 250
    }
  }
}

if (-not $NoOpen) {
  if (Test-Server) {
    # 3. Ventana de la app con el servidor local (permite instalar como PWA y funcionar sin conexion).
    Open-AppWindow $appUrl
  } else {
    # 4. Plan B: abrir directamente el archivo, sin servidor.
    $file = Join-Path $dir 'index.html'
    if (Test-Path -LiteralPath $file) {
      $fileUrl = ([System.Uri]$file).AbsoluteUri
      Open-AppWindow $fileUrl
    }
  }
}
