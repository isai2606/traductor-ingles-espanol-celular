#!/usr/bin/env node
/*
 * Servidor local del Traductor inglés → español.
 *
 * Uso:  node servidor.js
 *
 * - Sirve la app en http://127.0.0.1:4173 (necesario para que sea instalable como PWA).
 * - Al arrancar, abre la app en una ventana propia (modo app) usando Edge o Chrome.
 * - Si ya había otra instancia funcionando en ese puerto, simplemente abre la ventana.
 * - Expone el motor de traducción local (motor-local.js) en /api/traducir, para traducir
 *   sin internet y sin cuota. Si el motor local no está instalado, la app usa MyMemory.
 * - No tiene dependencias externas obligatorias: solo módulos incluidos en Node.
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { crearMotor } = require('./motor-local.js');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 4173;
const ROOT = __dirname;
const URL_APP = `http://${HOST}:${PORT}/index.html`;
const WINDOW_SIZE = '1060,900';
const MAX_CUERPO_API = 256 * 1024; // 256 KB
const MAX_TEXTO_API = 12000;       // caracteres por petición

const motor = crearMotor();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

// Archivos que conviene revalidar siempre para que las actualizaciones se vean al momento.
const NO_CACHE = new Set(['.html', '.webmanifest']);
const NO_CACHE_NAMES = new Set(['sw.js', 'servidor.js']);

function findBrowser() {
  const env = process.env;
  const candidates = [];

  if (process.platform === 'win32') {
    const bases = [env['ProgramFiles(x86)'], env['ProgramFiles'], env['LOCALAPPDATA']].filter(Boolean);
    for (const base of bases) {
      candidates.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }

  for (const exe of candidates) {
    try {
      if (fs.existsSync(exe)) return exe;
    } catch (e) { /* sigue buscando */ }
  }
  return null;
}

function openAppWindow() {
  // Variable pensada para pruebas automáticas: no abrir ninguna ventana.
  if (process.env.TRADUCTOR_NO_OPEN === '1') return;

  const browser = findBrowser();

  if (browser) {
    // Ventana propia tipo app (sin barra de direcciones ni pestañas).
    const args = [`--app=${URL_APP}`, `--window-size=${WINDOW_SIZE}`];
    const child = spawn(browser, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => openWithDefaultBrowser());
    child.unref();
    return;
  }
  openWithDefaultBrowser();
}

function openWithDefaultBrowser() {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', URL_APP] : [URL_APP];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch (e) { /* sin navegador disponible: el servidor sigue funcionando */ }
}

function send(res, status, body, headers) {
  res.writeHead(status, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  }, headers || {}));
  res.end(body);
}

function sendJson(res, status, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, extra || {}));
  res.end(body);
}

function leerCuerpo(req, limite) {
  return new Promise((resolve, reject) => {
    const partes = [];
    let total = 0;
    let terminado = false;
    req.on('data', (trozo) => {
      if (terminado) return;
      total += trozo.length;
      if (total > limite) {
        terminado = true;
        const err = new Error('Cuerpo demasiado grande');
        err.code = 'MUY-GRANDE';
        reject(err);
        return;
      }
      partes.push(trozo);
    });
    req.on('end', () => {
      if (terminado) return;
      terminado = true;
      resolve(Buffer.concat(partes).toString('utf8'));
    });
    req.on('error', (err) => {
      if (terminado) return;
      terminado = true;
      reject(err);
    });
  });
}

// Solo la propia app (servida desde este mismo servidor) puede usar el motor local.
function origenPermitido(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // p. ej. pruebas locales con curl
  return origin === `http://${HOST}:${PORT}` || origin === `http://localhost:${PORT}`;
}

async function atenderApi(req, res, pathname) {
  if (pathname === '/api/estado') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Método no permitido.' }, { Allow: 'GET, HEAD' });
      return;
    }
    sendJson(res, 200, motor.info());
    return;
  }

  if (pathname === '/api/traducir') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Método no permitido.' }, { Allow: 'POST' });
      return;
    }
    if (!origenPermitido(req)) {
      sendJson(res, 403, { error: 'Origen no permitido.' });
      return;
    }
    const tipo = String(req.headers['content-type'] || '');
    if (tipo && !/^application\/json\b/i.test(tipo)) {
      sendJson(res, 415, { error: 'Formato no admitido.' });
      return;
    }

    let crudo;
    try {
      crudo = await leerCuerpo(req, MAX_CUERPO_API);
    } catch (err) {
      if (err && err.code === 'MUY-GRANDE') sendJson(res, 413, { error: 'El texto es demasiado largo.' });
      else sendJson(res, 400, { error: 'No se pudo leer la petición.' });
      return;
    }

    let datos;
    try {
      datos = JSON.parse(crudo);
    } catch (e) {
      sendJson(res, 400, { error: 'Petición no válida.' });
      return;
    }
    const texto = datos && typeof datos.text === 'string' ? datos.text : '';
    if (!texto.trim()) {
      sendJson(res, 400, { error: 'No hay texto que traducir.' });
      return;
    }
    if (texto.length > MAX_TEXTO_API) {
      sendJson(res, 413, { error: 'El texto es demasiado largo.' });
      return;
    }

    const info = motor.info();
    if (!info.instalado) {
      sendJson(res, 503, { error: 'El motor local no está instalado en este equipo.', code: 'no-instalado' });
      return;
    }

    try {
      const traduccion = await motor.traducir(texto);
      sendJson(res, 200, { translation: traduccion, engine: 'local' });
    } catch (err) {
      const codigo = err && err.codigo;
      let mensaje;
      if (codigo === 'NO-INSTALADO') mensaje = 'El motor local no está instalado en este equipo.';
      else if (codigo === 'CARGA') mensaje = 'No se pudo cargar el motor local. ' + (motor.mensaje || '');
      else mensaje = 'El motor local no pudo traducir el texto.';
      sendJson(res, 503, { error: mensaje.trim(), code: 'local-error' });
    }
    return;
  }

  sendJson(res, 404, { error: 'No encontrado.' });
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, `http://${HOST}`).pathname);
  } catch (e) {
    send(res, 400, 'Petición no válida');
    return;
  }

  // Interfaz del motor local (siempre JSON, nunca se cachea).
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    atenderApi(req, res, pathname).catch(() => {
      try { sendJson(res, 500, { error: 'Error interno del servidor.' }); } catch (e) { /* ya respondido */ }
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Método no permitido', { Allow: 'GET, HEAD' });
    return;
  }

  if (pathname === '/') pathname = '/index.html';

  // Solo se sirven archivos dentro de la carpeta de la app (sin salir de ella).
  const filePath = path.resolve(ROOT, '.' + pathname);
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    send(res, 403, 'Prohibido');
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      send(res, 404, 'No encontrado');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const base = path.basename(filePath);
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': (NO_CACHE.has(ext) || NO_CACHE_NAMES.has(base)) ? 'no-cache' : 'public, max-age=3600'
    };

    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath);
    stream.on('error', () => { res.destroy(); });
    stream.pipe(res);
  });
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    // Ya hay una instancia del servidor funcionando: solo abrimos la ventana de la app.
    openAppWindow();
    setTimeout(() => process.exit(0), 300);
    return;
  }
  console.error('No se pudo iniciar el servidor:', err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`Traductor inglés → español disponible en ${URL_APP}`);
  console.log('Deja esta ventana abierta mientras usas la app. Para cerrarla, pulsa Ctrl+C o cierra la ventana.');

  // Precarga del motor local en segundo plano (si está instalado): la primera traducción será inmediata.
  const info = motor.info();
  if (info.instalado) {
    motor.cargar().then(() => {
      console.log('Motor local listo (OPUS-MT grande, inglés → español): traduce sin internet y sin cuota.');
    }).catch((err) => {
      console.log('Aviso: el motor local no está disponible (' + ((err && err.message) || err) + '). Se usará MyMemory.');
    });
  } else {
    console.log('Motor local no instalado: las traducciones se harán con MyMemory (requiere internet).');
  }

  openAppWindow();
});
