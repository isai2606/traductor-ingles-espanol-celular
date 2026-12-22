/* Motor dentro del navegador. Si no hay servidor local (celular/tablet),
   responde api/estado y api/traducir usando worker-movil.js. */
(function () {
  const red = window.fetch.bind(window);
  const CLAVE = 'motor-movil'; // 'grande' | 'liviano'
  const leer = () => { try { return localStorage.getItem(CLAVE); } catch (e) { return null; } };
  let worker, carga, estado = 'sin-iniciar', mensaje = '', n = 0;
  const pendientes = new Map();

  function pedir(datos) {
    if (!worker) {
      worker = new Worker('worker-movil.js', { type: 'module' });
      worker.onmessage = ({ data }) => {
        if (data.avance) { boton.textContent = 'Descargando ' + data.avance; return; }
        const p = pendientes.get(data.id);
        pendientes.delete(data.id);
        if (p) data.ok ? p.ok(data) : p.no(new Error(data.error));
      };
    }
    return new Promise((ok, no) => { pendientes.set(++n, { ok, no }); worker.postMessage({ ...datos, id: n }); });
  }

  function cargar(modelo) {
    if (!carga) {
      estado = 'cargando';
      carga = pedir({ tipo: 'cargar', grande: modelo === 'grande' })
        .then(() => { estado = 'listo'; })
        .catch((e) => { estado = 'error'; mensaje = e.message; carga = null; throw e; });
    }
    return carga;
  }

  const json = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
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
      return json({ instalado: !!modelo, estado: modelo ? estado : 'no-instalado', mensaje });
    }
    try {
      await cargar(modelo);
      const r = await pedir({ tipo: 'traducir', texto: JSON.parse(op.body).text });
      return json({ translation: r.texto, engine: 'local' });
    } catch (e) {
      return json({ error: 'El motor del equipo no pudo traducir: ' + e.message, code: 'local-error' }, 503);
    }
  };

  // Botón de descarga (solo sin servidor local).
  const boton = document.createElement('button');
  addEventListener('DOMContentLoaded', async () => {
    if (await servidor() || leer()) return;
    const caja = document.createElement('div');
    caja.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:999;display:flex;gap:8px;padding:10px;border-radius:12px;background:#4f46e5';
    const sel = document.createElement('select');
    sel.innerHTML = '<option value="grande">Grande (~335 MB)</option><option value="liviano">Liviano</option>';
    sel.value = (navigator.deviceMemory || 4) > 4 ? 'grande' : 'liviano';
    boton.textContent = 'Descargar motor (usa Wi-Fi)';
    boton.style.flex = '1';
    boton.onclick = async () => {
      boton.disabled = sel.disabled = true;
      try {
        if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
        await cargar(sel.value);
        localStorage.setItem(CLAVE, sel.value);
        location.reload();
      } catch (e) {
        boton.textContent = 'Falló: ' + e.message + ' (tocar para reintentar)';
        boton.disabled = sel.disabled = false;
      }
    };
    caja.append(sel, boton);
    document.body.append(caja);
  });
})();
