/* Service Worker del Traductor inglés → español
   Guarda en caché la "cáscara" de la app (incluido el lector de PDF pdf.js) para que abra
   al instante y funcione sin conexión. Las llamadas a la API de MyMemory (otro dominio) y las
   del motor local (/api/...) nunca se cachean: van directas al servidor. */

const CACHE_NAME = 'traductor-en-es-v14';
const APP_SHELL = [
  './',
  './index.html',
  './archivos.js',
  './motor-movil.js',
  './worker-movil.js',
  './tokenizer-tc-big.json',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './pdfjs/pdf.min.mjs',
  './pdfjs/pdf.worker.min.mjs',
  './pdfjs/pdf.renderer.min.mjs',
  './pdfjs/standard_fonts/FoxitDingbats.pfb',
  './pdfjs/standard_fonts/FoxitFixed.pfb',
  './pdfjs/standard_fonts/FoxitFixedBold.pfb',
  './pdfjs/standard_fonts/FoxitFixedBoldItalic.pfb',
  './pdfjs/standard_fonts/FoxitFixedItalic.pfb',
  './pdfjs/standard_fonts/FoxitSerif.pfb',
  './pdfjs/standard_fonts/FoxitSerifBold.pfb',
  './pdfjs/standard_fonts/FoxitSerifBoldItalic.pfb',
  './pdfjs/standard_fonts/FoxitSerifItalic.pfb',
  './pdfjs/standard_fonts/FoxitSymbol.pfb',
  './pdfjs/standard_fonts/LiberationSans-Bold.ttf',
  './pdfjs/standard_fonts/LiberationSans-BoldItalic.ttf',
  './pdfjs/standard_fonts/LiberationSans-Italic.ttf',
  './pdfjs/standard_fonts/LiberationSans-Regular.ttf'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith('traductor-') && key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Todo lo que no sea de nuestro propio servidor (p. ej. la API de MyMemory) va directo a la red.
  // Librería del motor móvil: se guarda para funcionar sin internet.
  if (url.hostname === 'cdn.jsdelivr.net') {
    event.respondWith(caches.open('motor-cdn').then((c) => c.match(request).then((m) => m || fetch(request).then((r) => {
      if (r.ok) c.put(request, r.clone());
      return r;
    }))));
    return;
  }
  if (url.origin !== self.location.origin) return;

  // La API del motor local (/api/estado, /api/traducir) va siempre directa a la red, sin caché.
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;

  // Navegación: red primero (para tener siempre la última versión) y caché como respaldo.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // El código de la app: siempre la versión del disco; la caché solo si no hay servidor.
  if (url.pathname.endsWith('/archivos.js')) {
    event.respondWith(fetch(request, { cache: 'no-cache' }).catch(() => caches.match(request)));
    return;
  }

  // Recursos estáticos propios: caché primero, red como respaldo.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
