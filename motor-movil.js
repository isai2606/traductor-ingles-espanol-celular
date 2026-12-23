/* Motor de traducción dentro del navegador (celular / tablet sin servidor PC).
   No crea botones propios: expone window.MotorMovil para que la app lo controle. */
(function () {
  const red = window.fetch.bind(window);
  const CLAVE = 'motor-movil';
  const GRANDE = 'khabouss/opus-mt-tc-big-en-es-onnx';
  const LIVIANO = 'Xenova/opus-mt-en-es';

  let worker, cargaPromesa, estado = 'sin-iniciar', mensaje = '', n = 0, progresoActual = 0;
  const pendientes = new Map();
  const escuchantes = new Set();

  function avisar() {
    const ev = new CustomEvent('motor-movil-cambio', {
      detail: {
        texto: String(progresoActual),
        instalado: !!leer(),
        estado,
        mensaje,
        modelo: leer(),
        progreso: progresoActual,
        tamañoMB: tamanioMB()
      }
    });
    window.dispatchEvent(ev);
    for (const fn of escuchantes) { try { fn(); } catch (e) { /* ignora */ } }
  }

  function leer() {
    try { return localStorage.getItem(CLAVE); } catch (e) { return null; }
  }
  function escribir(modelo) {
    try { localStorage.setItem(CLAVE, modelo); } catch (e) { /* sin almacenamiento */ }
  }
  function borrarStorage() {
    try { localStorage.removeItem(CLAVE); } catch (e) { /* ignora */ }
  }
  function tamanioMB() {
    const m = leer();
    if (m === 'grande') return 335;
    if (m === 'liviano') return 90;
    return 0;
  }

  function pedir(datos) {
    if (!worker) {
      worker = new Worker('worker-movil.js', { type: 'module' });
      worker.onmessage = ({ data }) => {
        if (data.avance) {
          progresoActual = data.avance;
          avisar();
          return;
        }
        const p = pendientes.get(data.id);
        pendientes.delete(data.id);
        if (p) data.ok ? p.ok(data) : p.no(new Error(data.error));
        progresoActual = 0;
        avisar();
      };
      worker.onerror = (e) => {
        mensaje = 'Error del worker: ' + e.message;
        estado = 'error';
        progresoActual = 0;
        avisar();
        pendientes.forEach((p) => p.no(new Error(mensaje)));
        pendientes.clear();
      };
    }
    return new Promise((ok, no) => { pendientes.set(++n, { ok, no }); worker.postMessage({ ...datos, id: n }); });
  }

  async function cargar(modelo) {
    if (cargaPromesa) return cargaPromesa;
    estado = 'cargando';
    mensaje = '';
    progresoActual = 0;
    avisar();
    cargaPromesa = pedir({ tipo: 'cargar', grande: modelo === 'grande' })
      .then(() => { estado = 'listo'; mensaje = ''; progresoActual = 100; avisar(); })
      .catch((e) => {
        estado = 'error';
        mensaje = e.message || 'No se pudo cargar el modelo.';
        progresoActual = 0;
        cargaPromesa = null; // solo un fallo permite reintentar
        avisar();
        throw e;
      })
    return cargaPromesa;
  }

  async function descargar(modelo) {
    if (estado === 'cargando') throw new Error('Ya hay una descarga en curso.');
    try {
      await cargar(modelo);
      escribir(modelo);
      setTimeout(() => location.reload(), 1500);
      return { ok: true, modelo };
    } catch (e) {
      if (e.name === 'QuotaExceededError' || /quota|almacenamiento|espacio|cuota|no hay suficiente/i.test(e.message)) {
        borrarStorage();
        throw new Error('No hay suficiente espacio de almacenamiento en el celular. Libera espacio y vuelve a intentar con el modelo Liviano.');
      }
      throw e;
    }
  }

  async function borrar() {
    borrarStorage();
    estado = 'sin-iniciar';
    mensaje = '';
    progresoActual = 0;
    if (worker) worker.terminate();
    worker = null;
    cargaPromesa = null;
    avisar();
    return { ok: true };
  }

  // Interceptar fetch para /api/estado y /api/traducir (compatibilidad con la app de PC)
  let hayServidor;
  const servidor = () => hayServidor || (hayServidor = red('api/estado', { cache: 'no-store' })
    .then((r) => r.ok && /json/.test(r.headers.get('content-type')))
    .catch(() => false));

  window.fetch = async function (url, op) {
    const u = String(url.url || url);
    if (!/(^|\/)api\/(estado|traducir)$/.test(u) || await servidor()) return red(url, op);
    const modelo = leer();
    if (u.endsWith('estado')) {
      if (modelo && estado !== 'error') cargar(modelo).catch(() => {});
      return new Response(JSON.stringify({ instalado: !!modelo, estado: modelo ? estado : 'no-instalado', mensaje }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    try {
      await cargar(modelo);
      const r = await pedir({ tipo: 'traducir', texto: JSON.parse(op.body).text });
      return new Response(JSON.stringify({ translation: r.texto, engine: 'local' }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'El motor del celular no pudo traducir: ' + e.message, code: 'local-error' }), {
        status: 503, headers: { 'Content-Type': 'application/json' }
      });
    }
  };

  const esIOS = /iPad|iPhone|iPod/.test(navigator.platform) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const esSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

  window.MotorMovil = {
    instalado: () => !!leer() || estado === 'cargando' || estado === 'error',
    estado: () => estado,
    mensaje: () => mensaje || (estado === 'cargando' && progresoActual ? 'Descargando ' + progresoActual : ''),
    modelo: () => leer(),
    tamañoMB: tamanioMB,
    get progreso() { return parseInt((String(progresoActual).match(/(\d+)%/) || [0, 0])[1], 10) || 0; },
    esIOS: esIOS || esSafari,
    descargar,
    borrar,
    onCambio: (fn) => { escuchantes.add(fn); return () => escuchantes.delete(fn); },
    init: async () => {
      const modelo = leer();
      if (modelo) { estado = 'listo'; avisar(); }
    }
  };

  if (leer()) {
    estado = 'listo';
    avisar();
  }
})();
