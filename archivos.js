/*
 * Modo ARCHIVOS del Traductor inglés → español.
 *
 * Permite subir archivos en inglés y generar su versión traducida al español:
 *   - TXT / MD (texto y Markdown, respetando bloques de código)
 *   - SRT / VTT (subtítulos, sin tocar índices ni tiempos)
 *   - HTML (solo se traduce el texto visible; etiquetas, atributos y scripts intactos)
 *   - DOCX (Word): se traduce el texto de párrafos, encabezados, pies, notas y comentarios
 *     conservando estilos, listas, tablas y estructura.
 *
 * Sin dependencias externas: el ZIP de los DOCX se lee y se reconstruye con
 * DecompressionStream / CompressionStream del navegador.
 */
(function () {
  'use strict';

  /* =====================================================================
   *  1. Utilidades puras (sin DOM): CRC32, ZIP, texto
   * ===================================================================== */

  const CRC_TABLE = (function () {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  async function inflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function deflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // --- Lectura de ZIP ---

  async function unzip(buffer) {
    const u8 = new Uint8Array(buffer);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

    // Localizar el "End Of Central Directory" (firma 0x06054b50) desde el final.
    let eocd = -1;
    const minPos = Math.max(0, u8.length - 22 - 65535);
    for (let i = u8.length - 22; i >= minPos; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('El archivo no es un DOCX/ZIP válido.');

    const count = dv.getUint16(eocd + 10, true);
    const cdOffset = dv.getUint32(eocd + 16, true);
    if (count === 0xFFFF || cdOffset === 0xFFFFFFFF) {
      throw new Error('El DOCX es demasiado grande para procesarlo (ZIP64 no admitido).');
    }

    const entries = [];
    const dec = new TextDecoder('utf-8');
    let p = cdOffset;
    for (let i = 0; i < count; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('El ZIP interno del DOCX está dañado.');
      const flags = dv.getUint16(p + 8, true);
      const method = dv.getUint16(p + 10, true);
      const time = dv.getUint16(p + 12, true);
      const date = dv.getUint16(p + 14, true);
      const crc = dv.getUint32(p + 16, true);
      const compSize = dv.getUint32(p + 20, true);
      const uncompSize = dv.getUint32(p + 24, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const extAttrs = dv.getUint32(p + 38, true);
      const localOffset = dv.getUint32(p + 42, true);
      const nameBytes = u8.subarray(p + 46, p + 46 + nameLen);
      entries.push({
        name: dec.decode(nameBytes),
        nameBytes: nameBytes,
        flags: flags,
        method: method,
        time: time,
        date: date,
        crc: crc,
        compSize: compSize,
        uncompSize: uncompSize,
        extAttrs: extAttrs,
        localOffset: localOffset
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { u8: u8, dv: dv, entries: entries };
  }

  function rawData(zip, entry) {
    const off = entry.localOffset;
    if (zip.dv.getUint32(off, true) !== 0x04034b50) throw new Error('Cabecera local del ZIP dañada.');
    const nameLen = zip.dv.getUint16(off + 26, true);
    const extraLen = zip.dv.getUint16(off + 28, true);
    const start = off + 30 + nameLen + extraLen;
    return zip.u8.subarray(start, start + entry.compSize);
  }

  async function readEntry(zip, entry) {
    const raw = rawData(zip, entry);
    if (entry.method === 0) return raw.slice();
    if (entry.method === 8) return inflateRaw(raw);
    throw new Error('Método de compresión no admitido en el DOCX (' + entry.method + ').');
  }

  // --- Escritura de ZIP ---

  function makeItemFromOriginal(zip, entry) {
    // Se copia la entrada tal cual (mismos datos comprimidos); solo se normalizan las banderas.
    return {
      nameBytes: entry.nameBytes,
      flags: (entry.flags & ~0x0008) | 0x0800,
      method: entry.method,
      time: entry.time,
      date: entry.date,
      crc: entry.crc,
      compressed: rawData(zip, entry),
      uncompSize: entry.uncompSize,
      extAttrs: entry.extAttrs
    };
  }

  async function makeItemFromData(name, data, meta) {
    const nameBytes = new TextEncoder().encode(name);
    let method = 8;
    let compressed = await deflateRaw(data);
    if (compressed.length >= data.length) { method = 0; compressed = data; }
    return {
      nameBytes: nameBytes,
      flags: 0x0800,
      method: method,
      time: meta && meta.time != null ? meta.time : 0,
      date: meta && meta.date != null ? meta.date : 0x21,
      crc: crc32(data),
      compressed: compressed,
      uncompSize: data.length,
      extAttrs: meta && meta.extAttrs != null ? meta.extAttrs : 0
    };
  }

  function buildZipBlob(items) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const it of items) {
      const nb = it.nameBytes;
      const comp = it.compressed;

      const lh = new Uint8Array(30 + nb.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, it.flags, true);
      lv.setUint16(8, it.method, true);
      lv.setUint16(10, it.time, true);
      lv.setUint16(12, it.date, true);
      lv.setUint32(14, it.crc, true);
      lv.setUint32(18, comp.length, true);
      lv.setUint32(22, it.uncompSize, true);
      lv.setUint16(26, nb.length, true);
      lv.setUint16(28, 0, true);
      lh.set(nb, 30);
      localParts.push(lh, comp);

      const ch = new Uint8Array(46 + nb.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, it.flags, true);
      cv.setUint16(10, it.method, true);
      cv.setUint16(12, it.time, true);
      cv.setUint16(14, it.date, true);
      cv.setUint32(16, it.crc, true);
      cv.setUint32(20, comp.length, true);
      cv.setUint32(24, it.uncompSize, true);
      cv.setUint16(28, nb.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, it.extAttrs || 0, true);
      cv.setUint32(42, offset, true);
      ch.set(nb, 46);
      centralParts.push(ch);

      offset += lh.length + comp.length;
    }

    const cdSize = centralParts.reduce(function (a, b) { return a + b.length; }, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, items.length, true);
    ev.setUint16(10, items.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);

    return new Blob(localParts.concat(centralParts, [eocd]), { type: 'application/zip' });
  }

  /* =====================================================================
   *  2. Utilidades de texto
   * ===================================================================== */

  function outputName(name) {
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return name + '_es';
    return name.slice(0, dot) + '_es' + name.slice(dot);
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1).replace('.', ',') + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1).replace('.', ',') + ' MB';
  }

  // Solo se envía a traducir lo que tiene alguna letra latina (números, fechas y símbolos se dejan igual).
  function needsTranslation(text) {
    return /[A-Za-z]/.test(text || '');
  }

  // --- Archivos basados en líneas (TXT, MD, SRT, VTT) ---

  function mdProtectFactory() {
    let inFence = false;
    return function (line) {
      const t = line.trim();
      if (/^(```|~~~)/.test(t)) { inFence = !inFence; return true; }
      return inFence; // dentro de un bloque de código no se traduce nada
    };
  }

  function srtProtect(line) {
    return /-->/.test(line) || /^\s*\d+\s*$/.test(line);
  }

  function vttProtectFactory() {
    let block = null; // 'note' | 'style' mientras estemos dentro de un bloque de comentarios/estilos
    return function (line, nextLine) {
      const t = line.trim();
      if (/^WEBVTT/i.test(t)) return true;
      if (block) {
        if (t === '') block = null;
        return true;
      }
      if (/^NOTE(\s|$)/.test(t)) { block = 'note'; return true; }
      if (/^STYLE(\s|$)/.test(t)) { block = 'style'; return true; }
      if (/^REGION(\s|$)/.test(t)) return true;
      if (t.indexOf('-->') !== -1) return true;
      // Identificador del subtítulo: la línea que va justo antes de la línea de tiempos.
      if (t !== '' && nextLine && nextLine.indexOf('-->') !== -1) return true;
      return false;
    };
  }

  /*
   * Divide el texto en líneas (conservando los saltos de línea originales) y decide
   * qué líneas se traducen. isProtected(line) permite dejar líneas intactas.
   */
  function parseLines(text, fileName, mime, isProtected) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // BOM
    const parts = text.split(/(\r\n|\n|\r)/);
    const segments = [];
    const lineSeg = []; // índice dentro de segments para cada línea, o -1

    for (let i = 0; i < parts.length; i += 2) {
      const line = parts[i];
      const nextLine = (i + 2 < parts.length) ? parts[i + 2] : '';
      if (isProtected && isProtected(line, nextLine)) { lineSeg.push(-1); continue; }
      if (!line.trim()) { lineSeg.push(-1); continue; }
      lineSeg.push(segments.length);
      segments.push(line);
    }

    return {
      segments: segments,
      build: function (translated) {
        const out = new Array(parts.length);
        for (let i = 0; i < parts.length; i++) {
          if (i % 2 === 1) { out[i] = parts[i]; continue; }
          const idx = lineSeg[i / 2];
          if (idx < 0) { out[i] = parts[i]; continue; }
          const m = parts[i].match(/^(\s*)([\s\S]*?)(\s*)$/);
          out[i] = m[1] + String(translated[idx] || '').trim() + m[3];
        }
        return {
          blob: new Blob([out.join('')], { type: mime || 'text/plain;charset=utf-8' }),
          outName: outputName(fileName)
        };
      }
    };
  }

  // En fragmentos troceados por formato (Markdown, HTML), si el original va en minúscula y está
  // a media frase, la traducción tampoco debe empezar por mayúscula (« on Earth.» -> « en la Tierra.»).
  function ajustarInicial(original, traducido, textoAnterior) {
    const orig = String(original || '').trim();
    const tr = String(traducido || '').trim();
    if (!orig || !tr) return tr;
    if (!/^[a-z]/.test(orig)) return tr;
    if (!/^[A-ZÁÉÍÓÚÜÑ]/.test(tr)) return tr;
    const antes = String(textoAnterior || '').replace(/\s+$/, '');
    if (!antes) return tr;
    if (/[.!?…:;»”"]$/.test(antes)) return tr;
    return tr[0].toLowerCase() + tr.slice(1);
  }

  // --- Markdown: se traduce solo el texto; la sintaxis (énfasis, enlaces, código…) queda intacta ---

  const MD_HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const MD_SETEXT_RE = /^\s{0,3}(=+|-+)\s*$/;

  // Busca el cierre `marker` a partir de `from` (no vale si va precedido de espacio).
  function mdBuscarCierre(text, marker, from) {
    let idx = text.indexOf(marker, from);
    while (idx !== -1) {
      if (idx > from && !/\s/.test(text[idx - 1]) &&
          !(marker[0] === '_' && /[A-Za-z0-9]/.test(text[idx + marker.length] || ''))) {
        return idx;
      }
      idx = text.indexOf(marker, idx + 1);
    }
    return -1;
  }

  // Devuelve el índice justo después del cierre de un enlace que empieza en el corchete `i`.
  // Reconoce [texto](url "título"), [texto](url) y [texto][ref].
  function mdFinEnlace(text, i) {
    let nivel = 0;
    let j = i;
    for (; j < text.length; j++) {
      const c = text[j];
      if (c === '\\') { j++; continue; }
      if (c === '`') {
        const fin = text.indexOf('`', j + 1);
        if (fin !== -1) { j = fin; continue; }
      }
      if (c === '[') nivel++;
      else if (c === ']') { nivel--; if (nivel === 0) break; }
    }
    if (nivel !== 0) return -1;
    const cierre = j;
    if (text[cierre + 1] === '(') {
      let prof = 0;
      for (let k = cierre + 1; k < text.length; k++) {
        const c = text[k];
        if (c === '\\') { k++; continue; }
        if (c === '(') prof++;
        else if (c === ')') { prof--; if (prof === 0) return k + 1; }
      }
      return -1;
    }
    if (text[cierre + 1] === '[') {
      const fin = text.indexOf(']', cierre + 2);
      if (fin !== -1) return fin + 1;
    }
    return -1;
  }

  // Convierte un trozo de línea Markdown en piezas: { raw: '...' } (sintaxis) o { text: '...' } (a traducir).
  function mdParseInline(text, out) {
    let buf = '';
    function flush() {
      if (buf) { out.push({ text: buf }); buf = ''; }
    }
    function raw(v) {
      flush();
      out.push({ raw: v });
    }
    let i = 0;
    while (i < text.length) {
      const ch = text[i];

      // Escape de Markdown: \* \[ etc. se deja tal cual
      if (ch === '\\' && i + 1 < text.length && /[\\`*_{}\[\]()#+\-.!>~|]/.test(text[i + 1])) {
        raw(text.slice(i, i + 2));
        i += 2;
        continue;
      }

      // Código entre comillas invertidas: no se traduce
      if (ch === '`') {
        let n = 0;
        while (text[i + n] === '`') n++;
        const fence = '`'.repeat(n);
        const fin = text.indexOf(fence, i + n);
        if (fin !== -1) {
          let k = fin + n;
          while (text[k] === '`') k++;
          raw(text.slice(i, k));
          i = k;
          continue;
        }
        buf += fence;
        i += n;
        continue;
      }

      // Imagen ![alt](url): se deja entera
      if (ch === '!' && text[i + 1] === '[') {
        const cierre = mdFinEnlace(text, i + 1);
        if (cierre !== -1) { raw(text.slice(i, cierre)); i = cierre; continue; }
      }

      // Enlace [texto](url) o [texto][ref]: se traduce solo el texto
      if (ch === '[') {
        const cierre = mdFinEnlace(text, i);
        if (cierre !== -1) {
          const etiquetaFin = text.indexOf(']', i + 1);
          raw('[');
          mdParseInline(text.slice(i + 1, etiquetaFin), out);
          raw(text.slice(etiquetaFin, cierre));
          i = cierre;
          continue;
        }
      }

      // Etiqueta HTML, autolink o URL suelta: se dejan tal cual
      if (ch === '<') {
        const m = /^<[^>\n]+>/.exec(text.slice(i));
        if (m) { raw(m[0]); i += m[0].length; continue; }
      }
      if ((ch === 'h' || ch === 'w') && (i === 0 || /[\s(\[]/.test(text[i - 1]))) {
        const m = /^(?:https?:\/\/|www\.)[^\s<>()]+/i.exec(text.slice(i));
        if (m) { raw(m[0]); i += m[0].length; continue; }
      }

      // Énfasis: **negrita**, *cursiva*, __negrita__, _cursiva_, ~~tachado~~, ==resaltado==
      if (ch === '*' || ch === '_' || ch === '~' || ch === '=') {
        let n = 0;
        while (text[i + n] === ch) n++;
        if (ch === '~' || ch === '=') {
          if (n !== 2) { buf += text.slice(i, i + n); i += n; continue; }
        } else if (n > 3) {
          buf += text.slice(i, i + n);
          i += n;
          continue;
        }
        const abre = i + n < text.length && !/\s/.test(text[i + n]);
        const antesPalabra = i > 0 && /[A-Za-z0-9]/.test(text[i - 1]);
        if (abre && !(ch === '_' && antesPalabra)) {
          const marker = ch.repeat(n);
          const fin = mdBuscarCierre(text, marker, i + n);
          if (fin !== -1) {
            raw(marker);
            mdParseInline(text.slice(i + n, fin), out);
            raw(marker);
            i = fin + n;
            continue;
          }
        }
        buf += text.slice(i, i + n);
        i += n;
        continue;
      }

      buf += ch;
      i++;
    }
    flush();
  }

  // Analiza un archivo Markdown completo: devuelve segmentos (solo texto) y una función build.
  function parseMarkdown(text, fileName) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const piezas = []; // { type: 'raw', value } | { type: 'seg', index }
    const segmentos = [];
    const lineas = text.split(/(\r\n|\n|\r)/);
    let inFence = false;
    let fenceChar = '';

    function addRaw(v) { if (v) piezas.push({ type: 'raw', value: v }); }
    function addText(v) {
      if (!v) return;
      if (!/[A-Za-z]/.test(v)) { addRaw(v); return; }
      piezas.push({ type: 'seg', index: segmentos.length });
      segmentos.push(v);
    }
    function procesarInline(t) {
      const partes = [];
      mdParseInline(t, partes);
      for (const p of partes) {
        if (p.raw !== undefined) addRaw(p.raw);
        else addText(p.text);
      }
    }

    for (let li = 0; li < lineas.length; li++) {
      const linea = lineas[li];
      if (li % 2 === 1) { addRaw(linea); continue; } // salto de línea
      if (!linea.trim()) { addRaw(linea); continue; }

      // Bloques de código cercados (``` o ~~~): no se traducen
      const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(linea);
      if (inFence) {
        addRaw(linea);
        const cierre = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(linea);
        if (cierre && cierre[1][0] === fenceChar) inFence = false;
        continue;
      }
      if (fence) { inFence = true; fenceChar = fence[1][0]; addRaw(linea); continue; }

      // Reglas horizontales, subrayados de título, definiciones de enlaces y separadores de tabla
      if (MD_HR_RE.test(linea) || MD_SETEXT_RE.test(linea) ||
          /^\s*\[[^\]]+\]:\s+\S/.test(linea) ||
          /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(linea)) {
        addRaw(linea);
        continue;
      }

      // Prefijo de bloque: sangría, citas (>), títulos (#), listas (-, *, 1.) y tareas ([ ])
      let resto = linea;
      let prefijo = '';
      const cita = /^(\s*)((?:>\s*)*)/.exec(resto);
      prefijo += cita[0];
      resto = resto.slice(cita[0].length);
      if (MD_HR_RE.test(resto) || MD_SETEXT_RE.test(resto)) { addRaw(linea); continue; }
      const enc = /^(#{1,6})(\s+)/.exec(resto);
      if (enc) {
        prefijo += enc[0];
        resto = resto.slice(enc[0].length);
      } else {
        const lista = /^(?:[-+*]|\d{1,9}[.)])(?:\s+|$)/.exec(resto);
        if (lista) {
          prefijo += lista[0];
          resto = resto.slice(lista[0].length);
          const tarea = /^\[[ xX]\]\s+/.exec(resto);
          if (tarea) { prefijo += tarea[0]; resto = resto.slice(tarea[0].length); }
        }
      }
      addRaw(prefijo);
      if (!resto) continue;

      // Tablas: cada barra | se conserva y cada celda se procesa por separado
      if (/^\s*\|/.test(resto) || (resto.indexOf('|') !== -1 && /\|\s*$/.test(resto))) {
        const celdas = resto.split(/(\|)/);
        for (const c of celdas) { if (c === '|') addRaw(c); else procesarInline(c); }
      } else {
        procesarInline(resto);
      }
    }

    return {
      segments: segmentos,
      build: function (traducidos) {
        let salida = '';
        for (const p of piezas) {
          if (p.type === 'raw') { salida += p.value; continue; }
          const original = segmentos[p.index];
          const m = original.match(/^(\s*)([\s\S]*?)(\s*)$/);
          let tr = traducidos[p.index] == null ? '' : String(traducidos[p.index]).trim();
          tr = ajustarInicial(original, tr, salida);
          salida += m[1] + tr + m[3];
        }
        return {
          blob: new Blob([salida], { type: 'text/markdown;charset=utf-8' }),
          outName: outputName(fileName)
        };
      }
    };
  }

  /* =====================================================================
   *  3. HTML
   * ===================================================================== */

  const HTML_SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, PRE: 1, CODE: 1, SVG: 1, MATH: 1 };

  function htmlSkipTextNode(node) {
    let el = node.parentElement;
    while (el) {
      if (HTML_SKIP_TAGS[String(el.tagName).toUpperCase()]) return true;
      if (el.getAttribute && (el.getAttribute('translate') === 'no' ||
          (el.classList && el.classList.contains('notranslate')))) return true;
      el = el.parentElement;
    }
    return false;
  }

  function parseHtml(text, fileName) {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    const dm = text.match(/^\s*(<!doctype[^>]*>)/i);
    const doctype = dm ? dm[1] : '<!DOCTYPE html>';

    const segments = [];
    const items = [];
    const walker = doc.createTreeWalker(doc, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      if (htmlSkipTextNode(node)) continue;
      const raw = node.nodeValue || '';
      const m = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
      if (!m[2]) continue;
      items.push({ node: node, lead: m[1], trail: m[3], idx: segments.length });
      segments.push(m[2]);
    }

    return {
      segments: segments,
      build: function (translated) {
        let anterior = '';
        for (const it of items) {
          let tr = String(translated[it.idx] || '').trim();
          tr = ajustarInicial(it.node.nodeValue, tr, anterior);
          it.node.nodeValue = it.lead + tr + it.trail;
          anterior = it.node.nodeValue;
        }
        // El documento traducido está en español.
        if (doc.documentElement) doc.documentElement.setAttribute('lang', 'es');

        // El HTML de salida se guarda en UTF-8: nos aseguramos de que así se declare.
        let head = doc.head;
        if (!head) {
          head = doc.createElement('head');
          doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
        }
        let hasCharset = false;
        const metas = head.querySelectorAll('meta[charset], meta[http-equiv]');
        for (const meta of metas) {
          if (meta.hasAttribute('charset')) {
            meta.setAttribute('charset', 'utf-8');
            hasCharset = true;
          } else if (/content-type/i.test(meta.getAttribute('http-equiv') || '')) {
            meta.setAttribute('content', 'text/html; charset=utf-8');
          }
        }
        if (!hasCharset) {
          const meta = doc.createElement('meta');
          meta.setAttribute('charset', 'utf-8');
          head.insertBefore(meta, head.firstChild);
        }

        return {
          blob: new Blob([doctype + '\n' + doc.documentElement.outerHTML], { type: 'text/html;charset=utf-8' }),
          outName: outputName(fileName)
        };
      }
    };
  }

  /* =====================================================================
   *  4. DOCX (Word)
   * ===================================================================== */

  const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const XML_NS = 'http://www.w3.org/XML/1998/namespace';
  const DOCX_XML_RE = /^word\/(document\d*|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/;

  function wordElements(root, localName) {
    let list;
    try { list = root.getElementsByTagNameNS(W_NS, localName); } catch (e) { list = null; }
    if (list && list.length) return Array.prototype.slice.call(list);
    // Respaldo por si el documento usara el prefijo "w" sin declarar el espacio de nombres.
    try { list = root.getElementsByTagName('w:' + localName); } catch (e) { list = null; }
    return list ? Array.prototype.slice.call(list) : [];
  }

  function isWordParagraph(el) {
    return !!el && el.nodeType === 1 && el.localName === 'p' && (el.namespaceURI === W_NS || !el.namespaceURI);
  }

  function nearestParagraph(node) {
    let cur = node.parentNode;
    while (cur) {
      if (isWordParagraph(cur)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  // Devuelve los párrafos con texto y los nodos <w:t> que les pertenecen directamente
  // (excluye los de párrafos anidados, como los de cuadros de texto).
  function collectParagraphs(doc) {
    const paragraphs = wordElements(doc, 'p');
    const out = [];
    for (const p of paragraphs) {
      const ts = wordElements(p, 't');
      const nodes = [];
      let text = '';
      for (const t of ts) {
        if (nearestParagraph(t) !== p) continue;
        nodes.push(t);
        text += t.textContent || '';
      }
      if (nodes.length && text.trim()) out.push({ p: p, nodes: nodes, text: text });
    }
    return out;
  }

  function applyParagraphTranslation(para, translated) {
    const text = String(translated || '').trim();
    if (!text || text === para.text.trim()) return;
    const m = para.text.match(/^(\s*)([\s\S]*?)(\s*)$/);
    const lead = m ? m[1] : '';
    const trail = m ? m[3] : '';
    // Toda la traducción va en el primer <w:t> del párrafo; los demás quedan vacíos.
    para.nodes[0].textContent = lead + text + trail;
    para.nodes[0].setAttributeNS(XML_NS, 'xml:space', 'preserve');
    for (let k = 1; k < para.nodes.length; k++) para.nodes[k].textContent = '';
  }

  async function parseDocx(buffer, fileName) {
    if (typeof DecompressionStream === 'undefined' || typeof CompressionStream === 'undefined') {
      throw new Error('Este navegador no puede leer archivos Word (.docx). Actualiza Edge o Chrome.');
    }
    const zip = await unzip(buffer);
    const xmlEntries = zip.entries.filter(function (e) { return DOCX_XML_RE.test(e.name); });
    if (!xmlEntries.length) throw new Error('No parece un documento Word (.docx) válido.');

    const parser = new DOMParser();
    const decoder = new TextDecoder('utf-8');
    const docs = [];
    const segments = [];

    for (const entry of xmlEntries) {
      const bytes = await readEntry(zip, entry);
      const doc = parser.parseFromString(decoder.decode(bytes), 'application/xml');
      const perr = doc.getElementsByTagName('parsererror');
      if (perr && perr.length) throw new Error('El contenido interno del DOCX está dañado.');
      const paras = collectParagraphs(doc);
      if (!paras.length) continue;
      docs.push({ entry: entry, doc: doc });
      for (const p of paras) segments.push(p.text);
    }

    if (!segments.length) throw new Error('No se encontró texto traducible en el documento.');

    return {
      segments: segments,
      build: async function (translated) {
        let idx = 0;
        for (const d of docs) {
          for (const p of collectParagraphs(d.doc)) {
            applyParagraphTranslation(p, translated[idx]);
            idx++;
          }
        }

        const serializer = new XMLSerializer();
        const encoder = new TextEncoder();
        const replacements = new Map();
        for (const d of docs) {
          let xml = serializer.serializeToString(d.doc);
          // Según el navegador, el serializador puede incluir ya la declaración XML.
          if (!/^\s*<\?xml\b/.test(xml)) {
            xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' + xml;
          }
          replacements.set(d.entry.name, encoder.encode(xml));
        }

        const items = [];
        for (const entry of zip.entries) {
          if (replacements.has(entry.name)) {
            items.push(await makeItemFromData(entry.name, replacements.get(entry.name), entry));
          } else {
            items.push(makeItemFromOriginal(zip, entry));
          }
        }

        return { blob: new Blob([buildZipBlob(items)], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), outName: outputName(fileName) };
      }
    };
  }

  /* =====================================================================
   *  4b. PDF (con texto seleccionable) -> PDF traducido
   *
   *  Un PDF no guarda párrafos, sino letras colocadas en posiciones de página,
   *  así que no se puede "editar y volver a guardar" conservando el diseño.
   *  Lo que hacemos es:
   *    1) Extraer el texto con pdf.js (incluido en pdfjs/).
   *    2) Reconstruir líneas y párrafos a partir de las posiciones.
   *    3) Traducir los párrafos (motor general de la app).
   *    4) Generar un PDF nuevo, limpio y legible, con el texto en español
   *       (mismo tamaño de página, fuente Helvetica, párrafos reflowados).
   *  Los PDF escaneados (solo imágenes) no tienen texto que extraer: harían falta OCR.
   * ===================================================================== */

  let pdfjsPromise = null;

  function loadPdfJs() {
    if (!pdfjsPromise) {
      const base = document.baseURI;
      pdfjsPromise = import(new URL('pdfjs/pdf.min.mjs', base).href).then(function (mod) {
        mod.GlobalWorkerOptions.workerSrc = new URL('pdfjs/pdf.worker.min.mjs', base).href;
        return mod;
      }).catch(function () {
        pdfjsPromise = null;
        throw new Error('No se pudo cargar el lector de PDF. Abre la app desde el servidor local (Iniciar traductor.bat) e inténtalo de nuevo.');
      });
    }
    return pdfjsPromise;
  }

  // --- Extracción geométrica: filas, columnas, tablas, figuras y leyendas ---

  function normPdfText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  // Convierte los "items" de pdf.js en filas (mismo renglón) y fragmentos
  // separados por huecos horizontales grandes (columnas, celdas de tabla).
  function corregirSimbolos(items) {
    // PDFs de Elsevier: la fuente de símbolos entrega otros códigos (\u0002 es ±, ¼ es =).
    if (!items.some((i) => /[\u0002-\u0004]|\b[np] ¼/.test(i.str || ''))) return items;
    const mapa = { '\u0002': '±', '\u0003': '°', '\u0004': '−', '¼': '=' };
    return items.map((i) => (i.str ? Object.assign({}, i, { str: i.str.replace(/[\u0002-\u0004¼]/g, (c) => mapa[c]) }) : i));
  }

  function buildPdfRows(items) {
    const recs = [];
    for (const it of items || []) {
      if (!it || typeof it.str !== 'string' || !it.str.trim()) continue;
      const tr = Array.isArray(it.transform) ? it.transform : [10, 0, 0, 10, 0, 0];
      const x = Number(tr[4]) || 0;
      const y = Number(tr[5]) || 0;
      const w = Math.max(0, Number(it.width) || 0);
      const h = Math.abs(Number(it.height) || Number(tr[3]) || 10) || 10;
      recs.push({ s: it.str, x: x, y: y, w: w, end: x + w, h: h });
    }
    recs.sort(function (a, b) { return (b.y - a.y) || (a.x - b.x); });

    const rawRows = [];
    for (const r of recs) {
      const row = rawRows.length ? rawRows[rawRows.length - 1] : null;
      const tol = row ? Math.max(2.5, Math.max(row.maxH, r.h) * 0.5) : 0;
      if (row && Math.abs(row.y - r.y) <= tol) {
        row.recs.push(r);
        row.maxH = Math.max(row.maxH, r.h);
        row.y = Math.max(row.y, r.y);
      } else {
        rawRows.push({ y: r.y, maxH: r.h, recs: [r] });
      }
    }

    const rows = [];
    for (const row of rawRows) {
      row.recs.sort(function (a, b) { return a.x - b.x; });
      const frags = [];
      let cur = null;
      let prevEnd = null;
      for (const r of row.recs) {
        const s = normPdfText(r.s);
        if (!s) continue;
        const gap = prevEnd == null ? 0 : r.x - prevEnd;
        const lim = Math.max(5, r.h * 1.25);
        if (!cur || gap > lim) {
          cur = { x0: r.x, x1: r.end, y: row.y, maxH: r.h, parts: [s] };
          frags.push(cur);
        } else {
          const needSpace = gap > Math.max(0.8, Math.max(cur.maxH, r.h) * 0.18);
          if (needSpace && cur.parts.length && !/\s$/.test(cur.parts[cur.parts.length - 1])) cur.parts.push(' ');
          cur.parts.push(s);
          cur.x1 = Math.max(cur.x1, r.end);
          cur.maxH = Math.max(cur.maxH, r.h);
        }
        prevEnd = r.end;
      }
      const fOut = [];
      for (const f of frags) {
        const text = normPdfText(f.parts.join(''));
        if (text) fOut.push({ x0: f.x0, x1: f.x1, y: f.y, h: f.maxH, text: text });
      }
      if (fOut.length) {
        rows.push({ y: row.y, maxH: row.maxH, frags: fOut, text: fOut.map(function (f) { return f.text; }).join(' ') });
      }
    }
    return rows;
  }

  function pdfRowText(row) {
    return row.frags.map(function (f) { return f.text; }).join(' ');
  }

  // "R E S E A R C H" (letras espaciadas) -> "RESEARCH"
  function pdfSpacedLetters(s) {
    return String(s || '').replace(/\b(?:[A-Z]\s+){3,}[A-Z]\b/g, function (m) { return m.replace(/\s+/g, ''); });
  }

  function pdfNormHeaderKey(t) {
    return String(t || '').toLowerCase().replace(/\d+/g, '#').replace(/[^a-z#]+/g, ' ').trim();
  }

  // Quita cabeceras/pies repetidos, licencias, correspondencia y banners de revista.
  function cleanPdfPages(pages) {
    for (const zone of ['top', 'bottom']) {
      const counts = new Map();
      for (const pg of pages) {
        const seen = new Set();
        for (const row of pg.rows) {
          const inZone = zone === 'top' ? row.y > pg.height * 0.915 : row.y < pg.height * 0.06;
          if (!inZone) continue;
          const k = pdfNormHeaderKey(pdfRowText(row));
          if (k && !seen.has(k)) { seen.add(k); counts.set(k, (counts.get(k) || 0) + 1); }
        }
      }
      let repeated = false;
      counts.forEach(function (v) { if (v >= 2) repeated = true; });
      if (!repeated) continue;
      for (const pg of pages) {
        pg.rows = pg.rows.filter(function (row) {
          const inZone = zone === 'top' ? row.y > pg.height * 0.915 : row.y < pg.height * 0.06;
          return !inZone;
        });
      }
    }

    for (const pg of pages) {
      // Licencia de acceso abierto (texto pequeño que sigue a "© The Author…" / "Creative Commons")
      let inLic = false;
      let lastY = null;
      let keep = [];
      for (const r of pg.rows) {
        const t = pdfRowText(r);
        if (!inLic && /©\s*The Author|This article is licensed under a Creative Commons|Creative Commons Attribution/i.test(t)) {
          inLic = true;
          lastY = r.y;
          continue;
        }
        if (inLic) {
          if (lastY - r.y <= 14 && r.maxH <= 8.5) { lastY = r.y; continue; }
          inLic = false;
        }
        keep.push(r);
      }
      pg.rows = keep;

      // Correspondencia, nota de co-primeros autores y pie de datos editoriales
      let inCorr = false;
      lastY = null;
      keep = [];
      for (const r of pg.rows) {
        const t = pdfRowText(r);
        if (inCorr) {
          if (r.maxH <= 8.5 && lastY - r.y <= 15) { lastY = r.y; continue; }
          inCorr = false;
        }
        if (/^\*?Correspondence:?/i.test(t) || /co-first authors? of the article/i.test(t)) {
          inCorr = true;
          lastY = r.y;
          continue;
        }
        if (/^Full list of author information is available/i.test(t)) continue;
        if (/^Received:.*\/.*Accepted:/i.test(t)) continue;
        if (/^Supplementary Material \d+$/i.test(t)) continue;
        keep.push(r);
      }
      pg.rows = keep;

      // Banner de tipo de artículo / acceso abierto, numeración de página y
      // rótulos de material suplementario (se quitan por fragmento: una fila
      // puede tener a la vez texto de la columna izquierda y de la derecha).
      keep = [];
      for (const r of pg.rows) {
        const fullT = pdfSpacedLetters(pdfRowText(r));
        if (r.y > pg.height * 0.75 &&
            /^(?:RESEARCH|REVIEW|ORIGINAL (?:ARTICLE|RESEARCH)|CASE REPORT|EDITORIAL|COMMENT|LETTER|SHORT REPORT|STUDY PROTOCOL)?\s*Open Access$/i.test(fullT)) continue;
        const keptFrags = r.frags.filter(function (f) {
          const t = pdfSpacedLetters(f.text);
          if (/^Supplementary Material \d+$/i.test(t)) return false;
          if (/^Page \d+ of \d+$/i.test(t)) return false;
          return true;
        });
        if (!keptFrags.length) continue;
        if (keptFrags.length !== r.frags.length) {
          r.frags = keptFrags;
          r.text = pdfRowText(r);
        }
        keep.push(r);
      }
      pg.rows = keep;
    }
  }

  // Extrae tablas (leyenda traducida + filas originales sin traducir) de una página.
  function extractPdfTables(pg) {
    const blocks = [];
    const rows = pg.rows;
    const W = pg.width || 595;
    const capRe = /^Table\s+\d+\b/i;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const capFrag = row.frags.find(function (f) { return capRe.test(f.text); });
      if (!capFrag) continue;
      const capFrags = [capFrag];
      const capSet = new Set([capFrag]);
      let capLastY = row.y;
      let j = i + 1;
      let firstRowIdx = -1;
      let tableH = null;
      for (; j < rows.length; j++) {
        if (rows[j].y < capLastY - 25) break;
        const cand = rows[j].frags.filter(function (f) { return f.x0 <= capFrag.x0 + 6 && f.h < capFrag.h - 0.25; });
        if (cand.length) { firstRowIdx = j; tableH = cand[0].h; break; }
        const cont = rows[j].frags.find(function (f) {
          return Math.abs(f.x0 - capFrag.x0) <= 3 && Math.abs(f.h - capFrag.h) <= 0.5;
        });
        if (cont && rows[j].y > capLastY - 20) { capFrags.push(cont); capSet.add(cont); capLastY = rows[j].y; }
        else break;
      }
      if (firstRowIdx < 0 || tableH == null) continue;

      // Tabla de una sola columna (p. ej. dentro de la columna izquierda) o de página completa.
      let fullWidth = !(capFrag.x0 < W * 0.45 && capFrag.x1 <= W * 0.52);
      const hLimit = tableH * 1.10 + 0.05;
      const maxGap = Math.max(18, tableH * 2.4);
      const tableRows = [];
      const usedFrags = [];
      let lastY = capLastY;
      for (let k = firstRowIdx; k < rows.length; k++) {
        const r = rows[k];
        if (lastY - r.y > maxGap) break;
        let cand = r.frags.filter(function (f) { return f.h <= hLimit; });
        if (!fullWidth) {
          if (cand.some(function (f) { return f.x0 > W * 0.55; })) fullWidth = true;
          else cand = cand.filter(function (f) { return f.x0 < W * 0.5; });
        }
        if (!cand.length) continue;
        // Una fila en cuerpo claramente menor es la nota al pie de la tabla, no una fila.
        if (cand.every(function (f) { return f.h < tableH - 0.6; })) break;
        tableRows.push({ y: r.y, frags: cand.slice().sort(function (a, b) { return a.x0 - b.x0; }) });
        usedFrags.push.apply(usedFrags, cand);
        lastY = r.y;
      }
      if (!tableRows.length) continue;

      const allFrags = capFrags.concat(usedFrags);
      const x0 = Math.min.apply(null, allFrags.map(function (f) { return f.x0; }));
      const x1 = Math.max.apply(null, allFrags.map(function (f) { return f.x1; }));
      for (const f of allFrags) {
        for (const r of rows) {
          const idx = r.frags.indexOf(f);
          if (idx >= 0) r.frags.splice(idx, 1);
        }
      }
      const caption = normPdfText(capFrags.map(function (f) { return f.text; }).join(' '));
      const lines = tableRows.map(function (tr) {
        return tr.frags.map(function (f) { return f.text; }).join(' | ');
      });
      blocks.push({ kind: 'table', y: capFrags[0].y, x0: x0, x1: x1, h: capFrag.h, caption: caption, rows: lines });
    }
    pg.rows = rows.filter(function (r) { return r.frags.length; });
    return blocks;
  }

  // Extrae leyendas de figuras (el dibujo en sí no es texto traducible).
  function extractPdfFigures(pg) {
    const blocks = [];
    const rows = pg.rows;
    const W = pg.width || 595;
    const figRe = /^(?:Fig\.?|Figure)\s*\d+\b/i;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const capFrag = row.frags.find(function (f) { return figRe.test(f.text); });
      if (!capFrag) continue;
      const capHalf = capFrag.x0 < W * 0.5;
      const capFrags = [capFrag];
      const capSet = new Set([capFrag]);
      for (const f of row.frags) {
        if (f === capFrag) continue;
        if ((f.x0 < W * 0.5) === capHalf && f.x0 >= capFrag.x0 - 3) { capFrags.push(f); capSet.add(f); }
      }
      const h0 = capFrag.h;
      let lastY = row.y;
      let j = i + 1;
      while (j < rows.length) {
        const r = rows[j];
        if (lastY - r.y > Math.max(14, h0 * 1.6)) break;
        const cont = r.frags.filter(function (f) {
          return Math.abs(f.h - h0) <= 0.5 && Math.abs(f.x0 - capFrag.x0) <= 3 && ((f.x0 < W * 0.5) === capHalf);
        });
        if (!cont.length) break;
        capFrags.push.apply(capFrags, cont);
        cont.forEach(function (f) { capSet.add(f); });
        lastY = r.y;
        j++;
      }
      for (const f of capSet) {
        for (const r of rows) {
          const idx = r.frags.indexOf(f);
          if (idx >= 0) r.frags.splice(idx, 1);
        }
      }
      const x0 = Math.min.apply(null, capFrags.map(function (f) { return f.x0; }));
      const x1 = Math.max.apply(null, capFrags.map(function (f) { return f.x1; }));
      const text = normPdfText(capFrags.slice().sort(function (a, b) { return (b.y - a.y) || (a.x0 - b.x0); })
        .map(function (f) { return f.text; }).join(' '));
      blocks.push({ kind: 'figure', y: capFrag.y, x0: x0, x1: x1, h: h0, caption: text, rows: [] });
    }
    pg.rows = rows.filter(function (r) { return r.frags.length; });
    return blocks;
  }

  // Detecta si la página es a dos columnas (texto ancho en ambas mitades que no cruza el centro).
  function pdfColumnStats(pg) {
    const W = pg.width || 595;
    const cx = W / 2;
    const gut = W * 0.06;
    function isSpan(f) { return f.x0 < cx - gut && f.x1 > cx + gut; }
    let leftWide = 0;
    let rightWide = 0;
    const wideMin = W * 0.14;
    for (const row of pg.rows) {
      for (const f of row.frags) {
        if ((f.x1 - f.x0) < wideMin) continue;
        if (isSpan(f)) continue;
        if (f.x1 <= cx + 2) leftWide++;
        else if (f.x0 >= cx - 2) rightWide++;
      }
    }
    return { twoCol: leftWide >= 3 && rightWide >= 3, cx: cx, gut: gut, isSpan: isSpan };
  }

  // Ordena los elementos de una página: en dos columnas, por bandas (izquierda y
  // luego derecha) separadas por filas o bloques que ocupan todo el ancho.
  function pdfPageElements(pg, blocks) {
    const W = pg.width || 595;
    const info = pdfColumnStats(pg);
    const cx = info.cx;
    const gut = info.gut;
    const events = [];

    if (!info.twoCol) {
      for (const row of pg.rows) {
        const frags = row.frags.slice().sort(function (a, b) { return a.x0 - b.x0; });
        const text = pdfSpacedLetters(normPdfText(frags.map(function (f) { return f.text; }).join(' ')));
        events.push({
          type: 'line', y: row.y, h: row.maxH,
          x0: Math.min.apply(null, frags.map(function (f) { return f.x0; })),
          x1: Math.max.apply(null, frags.map(function (f) { return f.x1; })),
          text: text, side: 'S', twoCol: false
        });
      }
      for (const b of blocks) events.push({ type: 'block', y: b.y, block: b, side: 'S' });
      events.sort(function (a, b) {
        return (b.y - a.y) || ((a.type === 'block' ? 0 : 1) - (b.type === 'block' ? 0 : 1));
      });
    } else {
      for (const row of pg.rows) {
        const frags = row.frags.slice().sort(function (a, b) { return a.x0 - b.x0; });
        if (!frags.length) continue;
        if (frags.some(info.isSpan)) {
          const text = pdfSpacedLetters(normPdfText(frags.map(function (f) { return f.text; }).join(' ')));
          events.push({
            type: 'line', y: row.y, h: row.maxH,
            x0: Math.min.apply(null, frags.map(function (f) { return f.x0; })),
            x1: Math.max.apply(null, frags.map(function (f) { return f.x1; })),
            text: text, spanning: true, side: 'S', twoCol: true
          });
        } else {
          for (const f of frags) {
            events.push({
              type: 'line', y: row.y, h: f.h, x0: f.x0, x1: f.x1,
              text: pdfSpacedLetters(normPdfText(f.text)),
              side: f.x0 < cx ? 'L' : 'R', twoCol: true
            });
          }
        }
      }
      for (const b of blocks) {
        const spanning = b.x0 < cx - gut && b.x1 > cx + gut;
        events.push({ type: 'block', y: b.y, block: b, side: spanning ? 'S' : (b.x0 < cx ? 'L' : 'R') });
      }
      events.sort(function (a, b) {
        return (b.y - a.y) || ((a.type === 'block' ? 0 : 1) - (b.type === 'block' ? 0 : 1));
      });
    }

    // Márgenes de cada columna: el izquierdo más frecuente y el derecho más lejano.
    const groups = {};
    for (const e of events) {
      if (e.type !== 'line') continue;
      const k = e.twoCol ? (e.spanning ? 'S' : e.side) : 'S';
      if (!groups[k]) groups[k] = { xs: {}, right: 0 };
      const g = groups[k];
      if ((e.x1 - e.x0) > 40) {
        const xr = Math.round(e.x0 * 2) / 2;
        g.xs[xr] = (g.xs[xr] || 0) + 1;
        if (e.x1 > g.right) g.right = e.x1;
      }
    }
    for (const e of events) {
      if (e.type !== 'line') continue;
      const k = e.twoCol ? (e.spanning ? 'S' : e.side) : 'S';
      const g = groups[k];
      let left = null;
      let right = null;
      if (g) {
        let best = -1;
        for (const xr in g.xs) {
          if (g.xs[xr] > best) { best = g.xs[xr]; left = Number(xr); }
        }
        right = g.right;
      }
      e.colLeft = left;
      e.colRight = right;
      e.colW = (left != null && right != null && right > left) ? (right - left) : null;
      e.full = (e.colW != null && e.colRight != null)
        ? (e.x1 >= e.colRight - e.colW * 0.12 || (e.x1 - e.x0) >= e.colW * 0.85)
        : false;
    }

    if (!info.twoCol) return events;

    const out = [];
    let leftBuf = [];
    let rightBuf = [];
    function flushBand() {
      out.push.apply(out, leftBuf);
      out.push.apply(out, rightBuf);
      leftBuf = [];
      rightBuf = [];
    }
    for (const e of events) {
      if (e.type === 'block') {
        if (e.side === 'S') { flushBand(); out.push(e); }
        else if (e.side === 'L') leftBuf.push(e);
        else rightBuf.push(e);
      } else if (e.spanning) {
        flushBand();
        out.push(e);
      } else if (e.side === 'L') {
        leftBuf.push(e);
      } else {
        rightBuf.push(e);
      }
    }
    flushBand();
    return out;
  }

  const PDF_ABREV = new Set((
    'mr mrs ms dr prof sr jr st vs etc no fig figs vol inc ltd co corp jan feb mar apr jun jul aug sep sept ' +
    'oct nov dec mt ft approx dept est min max pp ed eds al ca cf gen gov sen rep lt col sgt capt rev hon ' +
    'pres ref refs eq tab sec ch phd'
  ).split(/\s+/));

  function pdfEndsSentence(text) {
    const t = String(text || '').trim();
    if (!/[.!?…]["'”’)\]]*$/.test(t)) return false;
    const m = t.match(/([A-Za-z][A-Za-z.]*)\.\s*["'”’)\]]*$/);
    if (m) {
      const w = m[1].toLowerCase();
      if (PDF_ABREV.has(w)) return false;
      if (/^[a-z]$/.test(w)) return false;
      if (/^([a-z]\.)+[a-z]$/.test(w)) return false;
    }
    return true;
  }

  const PDF_SECCIONES = /^(?:abstract|introduction|background|methods?|materials and methods|study design|participants|patients|results?|discussion|conclusions?|supplementary information|acknowledg(?:e)?ments?|author contributions?|funding|data availability|declarations?|ethics approval|consent(?: to participate| for publication)?|competing interests?|author details|references|bibliography|keywords?)$/i;

  // Palabras con las que suele empezar una frase normal (no un título).
  const PDF_INICIO_FRASE = /^(?:This|These|That|Those|The|A|An|It|Its|We|Our|They|Their|There|Here|In|On|At|For|From|To|Of|By|With|As|If|When|While|Although|Because|However|Therefore|Thus|Moreover|Furthermore|Additionally|Finally|First|Second|Third|All|Both|Each|Some|Many|Most|Patients|Participants|Subjects|Results|Data|Age|Men|Women|Male|Female|No|Not|One|Two|Three)$/;

  // ¿La línea es un título de sección? (los títulos grandes se detectan por tamaño)
  function pdfEsTitulo(text, h) {
    if (h >= 15) return false;
    const s = String(text || '').replace(/^\d+(?:\.\d+)*[.)]?\s+/, '').trim();
    if (!s || s.length > 70) return false;
    if (PDF_SECCIONES.test(s)) return true;
    // Título corto: mayúscula inicial, sin puntuación de frase, y que no parezca
    // el comienzo de una frase normal ("This study was…").
    if (/^[A-Z][A-Za-z0-9 ,:&-]{2,60}$/.test(s) &&
        !/[.!?:;]$/.test(s) &&
        !/^[A-Z][a-z]+ [a-z]/.test(s) &&
        s.split(/\s+/).length <= 6) return true;
    // Título de dos o tres palabras tipo "Training interventions".
    if (/^[A-Z][A-Za-z-]+(?: [A-Za-z-]+){1,2}$/.test(s) &&
        !PDF_INICIO_FRASE.test(s.split(/\s+/)[0])) return true;
    return false;
  }

  function pdfJoinLine(prevText, nextText) {
    const p = String(prevText).replace(/\s+$/, '');
    const n = String(nextText).replace(/^\s+/, '');
    // URL partida entre dos líneas
    if (/(?:https?:\/\/|www\.)\S*$/i.test(p) && !/[.!?,;:)\]]$/.test(p)) return p + n;
    if (/(?:https?:|https?:\/\/|www\.)$/i.test(p)) return p + n;
    // Rango partido entre líneas: "[36–" + "38]" -> "[36–38]"
    if (/[\u2013\u2014]$/.test(p) && /^[A-Za-z0-9]/.test(n)) return p + n;
    // Palabra partida con guion al final de línea
    if (/[-\u2010\u2011]$/.test(p) && /^[a-z\u00e0-\u00ff]/.test(n)) return p.slice(0, -1) + n;
    if (/[-\u2010\u2011]$/.test(p) && /^[A-ZÁÉÍÓÚÜÑ]/.test(n)) return p + n;
    return p + ' ' + n;
  }

  function pdfDebeUnir(prev, cur) {
    if (cur.heading || prev.heading) return false;
    if (Math.abs((prev.h || 0) - (cur.h || 0)) > 1.2) return false;
    const sameCol = prev.page === cur.page && prev.twoCol === cur.twoCol && (prev.side || 'S') === (cur.side || 'S');
    // Primera línea con sangría: empieza párrafo nuevo.
    if (sameCol && cur.colLeft != null && cur.x0 > cur.colLeft + 3.5) return false;
    if (/[-\u2010\u2011]$/.test(prev.text) && /^[a-z\u00e0-\u00ff]/.test(cur.text)) return true;
    if (/(?:https?:\/\/|www\.)\S*$/i.test(prev.text) && !/[.!?,;:)\]]$/.test(prev.text) &&
        /^[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]/.test(cur.text)) return true;
    if (/(?:https?:|https?:\/\/|www\.)$/i.test(prev.text)) return true;
    if (prev.full) return true;
    if (/[,;:]$/.test(prev.text)) return true;
    const startsLower = /^[a-záéíóúüñ0-9,;:)\]]/.test(cur.text);
    if (!pdfEndsSentence(prev.text)) {
      return startsLower || /,$/.test(prev.text);
    }
    return false;
  }

  // Construye los segmentos traducibles (párrafos, leyendas) y las filas de tabla sin traducir.
  function buildPdfSegments(pages) {
    for (const pg of pages) {
      pg.blocks = extractPdfTables(pg).concat(extractPdfFigures(pg));
    }
    const events = [];
    for (const pg of pages) {
      const els = pdfPageElements(pg, pg.blocks);
      for (const e of els) { e.page = pg.n; events.push(e); }
    }

    const segments = [];
    const raw = [];
    let cur = null;
    let pendingBlocks = [];

    function flushCur() {
      if (!cur) return;
      let text = normPdfText(cur.text);
      text = text.replace(/([.!?])\s+\1(?=\s|$)/g, '$1').replace(/\s+\.$/, '.').trim();
      if (text) { segments.push(text); raw.push(false); }
      cur = null;
    }
    function emitBlock(block) {
      if (block.kind === 'table') {
        segments.push(normPdfText(block.caption));
        raw.push(false);
        for (const r of block.rows) { segments.push(r); raw.push(true); }
      } else if (block.kind === 'footnote') {
        segments.push(normPdfText(block.text));
        raw.push(false);
      } else {
        segments.push(normPdfText(block.caption));
        raw.push(false);
      }
    }
    function flushPending() {
      for (const b of pendingBlocks) emitBlock(b);
      pendingBlocks = [];
    }

    for (const e of events) {
      if (e.type === 'block') {
        // Si hay un párrafo a medias (sin punto final), la figura o tabla no
        // debe cortarlo: se guarda para emitirla cuando el párrafo termine.
        if (cur && !cur.heading && !pdfEndsSentence(cur.text)) {
          pendingBlocks.push(e.block);
        } else {
          flushCur();
          pendingBlocks.push(e.block);
        }
        continue;
      }
      const text = normPdfText(e.text);
      if (!text) continue;
      // Todo lo que va desde «References» en adelante (bibliografía) no se traduce.
      if (/^(?:References|Bibliography|Literature cited)$/i.test(text)) {
        flushCur();
        flushPending();
        break;
      }
      e.heading = pdfEsTitulo(text, e.h);
      // Nota al pie de una tabla que aparece en medio de un párrafo: se aparta
      // para emitirla cuando el párrafo termine (si no, lo partiría en dos).
      if (cur && !cur.heading && !pdfEndsSentence(cur.text) && pendingBlocks.length &&
          e.h < (cur.last.h || cur.h) - 1) {
        const lastB = pendingBlocks[pendingBlocks.length - 1];
        if (lastB.kind === 'footnote' && lastB.page === e.page &&
            (lastB.lastY - e.y) <= Math.max(14, e.h * 2)) {
          lastB.text = pdfJoinLine(lastB.text, text);
          lastB.lastY = e.y;
        } else {
          pendingBlocks.push({ kind: 'footnote', text: text, page: e.page, lastY: e.y });
        }
        continue;
      }
      if (!cur) {
        flushPending();
        cur = { text: text, h: e.h, page: e.page, twoCol: e.twoCol, side: e.side, last: e, heading: e.heading };
        continue;
      }
      const prev = cur.last;
      let join = false;
      if (!e.heading && prev.h >= 15 && e.h >= 15 && Math.abs(prev.h - e.h) <= 3 && Math.abs(prev.y - e.y) <= prev.h * 1.8) {
        join = true; // líneas del título grande
      } else if (!e.heading) {
        join = pdfDebeUnir(prev, e);
      }
      if (join) {
        cur.text = pdfJoinLine(cur.text, text);
        cur.last = e;
      } else {
        flushCur();
        flushPending();
        cur = { text: text, h: e.h, page: e.page, twoCol: e.twoCol, side: e.side, last: e, heading: e.heading };
      }
    }
    flushCur();
    flushPending();
    return { segments: segments, raw: raw };
  }

  async function extractPdfPages(buffer) {
    const pdfjs = await loadPdfJs();
    let loadingTask;
    let pdf;
    try {
      loadingTask = pdfjs.getDocument({
        data: new Uint8Array(buffer),
        standardFontDataUrl: new URL('pdfjs/standard_fonts/', document.baseURI).href
      });
      pdf = await loadingTask.promise;
    } catch (err) {
      const name = err && err.name ? String(err.name) : '';
      const msg = err && err.message ? String(err.message) : '';
      if (name === 'PasswordException' || /password/i.test(msg)) {
        throw new Error('El PDF está protegido con contraseña. Quita la protección antes de traducirlo.');
      }
      throw new Error('No se pudo leer el PDF (puede estar dañado o no ser un PDF válido).');
    }

    const pages = [];
    const numPages = pdf.numPages || 0;
    for (let n = 1; n <= numPages; n++) {
      let page;
      try { page = await pdf.getPage(n); } catch (e) { continue; }
      const tc = await page.getTextContent();
      const vp = page.getViewport({ scale: 1 });
      pages.push({ n: pages.length + 1, width: vp.width, height: vp.height, rows: buildPdfRows(corregirSimbolos(tc.items)) });
      try { page.cleanup(); } catch (e) { /* ignora */ }
    }
    try { if (loadingTask && loadingTask.destroy) await loadingTask.destroy(); } catch (e) { /* ignora */ }
    cleanPdfPages(pages);
    return pages;
  }

  // --- Generador de PDF mínimo (solo texto, Helvetica + WinAnsi) ---

  // Anchuras de los glifos de Helvetica (milésimas de em) indexadas por código WinAnsi.
  const HELV_WIDTHS = (function () {
    const w = new Array(256).fill(556);
    const put = function (obj) { for (const k in obj) w[+k] = obj[k]; };
    for (let c = 48; c <= 57; c++) w[c] = 556; // dígitos
    put({
      32: 278, 33: 278, 34: 355, 35: 556, 36: 556, 37: 889, 38: 667, 39: 191, 40: 333, 41: 333,
      42: 389, 43: 584, 44: 278, 45: 333, 46: 278, 47: 278, 58: 278, 59: 278, 60: 584, 61: 584,
      62: 584, 63: 556, 64: 1015, 91: 278, 92: 278, 93: 278, 94: 469, 95: 556, 96: 333, 123: 334,
      124: 260, 125: 334, 126: 584,
      65: 667, 66: 667, 67: 722, 68: 722, 69: 667, 70: 611, 71: 778, 72: 722, 73: 278, 74: 500,
      75: 667, 76: 556, 77: 833, 78: 722, 79: 778, 80: 667, 81: 778, 82: 722, 83: 667, 84: 611,
      85: 722, 86: 667, 87: 944, 88: 667, 89: 667, 90: 611,
      97: 556, 98: 556, 99: 500, 100: 556, 101: 556, 102: 278, 103: 556, 104: 556, 105: 222,
      106: 222, 107: 500, 108: 222, 109: 833, 110: 556, 111: 556, 112: 556, 113: 556, 114: 333,
      115: 500, 116: 278, 117: 556, 118: 500, 119: 722, 120: 500, 121: 500, 122: 500,
      128: 556, 130: 222, 131: 556, 132: 333, 133: 1000, 134: 556, 135: 556, 136: 333, 137: 1000,
      138: 667, 139: 333, 140: 1000, 142: 611, 145: 222, 146: 222, 147: 333, 148: 333, 149: 350,
      150: 556, 151: 1000, 152: 333, 153: 1000, 154: 500, 155: 333, 156: 944, 158: 500, 159: 667,
      160: 278, 161: 333, 162: 556, 163: 556, 164: 556, 165: 556, 166: 260, 167: 556, 168: 333,
      169: 737, 170: 370, 171: 556, 172: 584, 173: 333, 174: 737, 175: 333, 176: 400, 177: 584,
      178: 333, 179: 333, 180: 333, 181: 556, 182: 537, 183: 278, 184: 333, 185: 333, 186: 365,
      187: 556, 188: 834, 189: 834, 190: 834, 191: 611, 192: 667, 193: 667, 194: 667, 195: 667,
      196: 667, 197: 667, 198: 1000, 199: 722, 200: 667, 201: 667, 202: 667, 203: 667, 204: 278,
      205: 278, 206: 278, 207: 278, 208: 722, 209: 722, 210: 778, 211: 778, 212: 778, 213: 778,
      214: 778, 215: 584, 216: 778, 217: 722, 218: 722, 219: 722, 220: 722, 221: 667, 222: 667,
      223: 611, 224: 556, 225: 556, 226: 556, 227: 556, 228: 556, 229: 556, 230: 889, 231: 500,
      232: 556, 233: 556, 234: 556, 235: 556, 236: 278, 237: 278, 238: 278, 239: 278, 240: 556,
      241: 556, 242: 556, 243: 556, 244: 556, 245: 556, 246: 556, 247: 584, 248: 611, 249: 556,
      250: 556, 251: 556, 252: 556, 253: 500, 254: 556, 255: 500
    });
    return w;
  })();

  const WINANSI_SPECIAL = {
    '\u20AC': 0x80, '\u201A': 0x82, '\u0192': 0x83, '\u201E': 0x84, '\u2026': 0x85,
    '\u2020': 0x86, '\u2021': 0x87, '\u02C6': 0x88, '\u2030': 0x89, '\u0160': 0x8A,
    '\u2039': 0x8B, '\u0152': 0x8C, '\u017D': 0x8E, '\u2018': 0x91, '\u2019': 0x92,
    '\u201C': 0x93, '\u201D': 0x94, '\u2022': 0x95, '\u2013': 0x96, '\u2014': 0x97,
    '\u02DC': 0x98, '\u2122': 0x99, '\u0161': 0x9A, '\u203A': 0x9B, '\u0153': 0x9C,
    '\u017E': 0x9E, '\u0178': 0x9F
  };

  // Símbolos que WinAnsi no incluye: se escriben con su equivalente legible.
  const WINANSI_TRANS = {
    '\u2212': '-', '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2215': '/',
    '\u00d7': 'x', '\u00b1': '+/-', '\u2265': '>=', '\u2264': '<=', '\u2248': '~',
    '\u03c1': 'rho', '\u03b7': 'eta', '\u03b1': 'alpha', '\u03b2': 'beta', '\u03bc': 'mu',
    '\u03b3': 'gamma', '\u03b4': 'delta', '\u03c3': 'sigma', '\u03bb': 'lambda', '\u03b8': 'theta',
    '\u00b2': '2', '\u00b3': '3', '\u00b9': '1', '\u2070': '0', '\u2074': '4', '\u2075': '5',
    '\u2076': '6', '\u2077': '7', '\u2078': '8', '\u2079': '9', '\u2020': '+', '\u2021': '++',
    '\u2032': "'", '\u2033': '"', '\u2206': 'Delta', '\u0394': 'Delta', '\u03a1': 'Rho',
    '\u2211': 'sum', '\u221a': 'sqrt', '\u221e': 'inf', '\u00b0': 'o'
  };

  // Texto Unicode -> bytes WinAnsi (los que entiende Helvetica con /WinAnsiEncoding).
  function toWinAnsiBytes(text) {
    const out = [];
    const s = String(text);
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      const cp = ch.codePointAt(0);
      if (cp === 9 || cp === 10 || cp === 13 || cp === 0xA0) { out.push(0x20); continue; }
      if (cp >= 0x20 && cp <= 0x7E) { out.push(cp); continue; }
      if (cp >= 0xA1 && cp <= 0xFF) { out.push(cp); continue; } // Latin-1: á é í ó ú ñ ¿ ¡ « »...
      if (WINANSI_SPECIAL[ch] != null) { out.push(WINANSI_SPECIAL[ch]); continue; }
      if (WINANSI_TRANS[ch] != null) {
        const rep = WINANSI_TRANS[ch];
        for (let k = 0; k < rep.length; k++) out.push(rep.charCodeAt(k));
        continue;
      }
      if (cp >= 0x2000 && cp <= 0x200B) { out.push(0x20); continue; } // espacios tipográficos, guion blando, ZWSP
      if (cp === 0x202F || cp === 0x205F || cp === 0xFEFF || cp === 0xFE0F || cp === 0x200D) continue; // invisibles
      if (cp === 0x2192) { out.push(0x2D, 0x3E); continue; } // →
      // Pares de sustitución frecuentes en español
      if (ch === '\u201c' || ch === '\u201d') { out.push(0x22); continue; }
      if (ch === '\u2018' || ch === '\u2019') { out.push(0x27); continue; }
      if (ch === '\u2026') { out.push(0x2E, 0x2E, 0x2E); continue; }
      out.push(0x3F); // '?' para lo que no se pueda representar
    }
    return out;
  }

  function pdfTextWidth(text, fontSize) {
    const bytes = toWinAnsiBytes(text);
    let sum = 0;
    for (const b of bytes) sum += HELV_WIDTHS[b];
    return sum * fontSize / 1000;
  }

  function wrapPdfText(text, maxWidth, fontSize) {
    const words = String(text).replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    const lines = [];
    let cur = '';
    let curW = 0;
    const spaceW = HELV_WIDTHS[32] * fontSize / 1000;

    for (let word of words) {
      // Palabra más larga que la línea: se trocea por caracteres.
      let guard = 0;
      while (pdfTextWidth(word, fontSize) > maxWidth && word.length > 1 && guard++ < 500) {
        let cut = word.length - 1;
        while (cut > 1 && pdfTextWidth(word.slice(0, cut), fontSize) > maxWidth) cut--;
        if (cur) { lines.push(cur); cur = ''; curW = 0; }
        lines.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      const wW = pdfTextWidth(word, fontSize);
      if (!cur) { cur = word; curW = wW; }
      else if (curW + spaceW + wW <= maxWidth) { cur += ' ' + word; curW += spaceW + wW; }
      else { lines.push(cur); cur = word; curW = wW; }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  // rawFlags (opcional): párrafos que no se traducen ni se reformatean como prosa
  // (filas de tabla), que se imprimen en cuerpo menor para que quepan mejor.
  function buildTranslatedPdf(pageW, pageH, paragraphs, translated, rawFlags) {
    const margin = 56.7;           // 2 cm
    const fontSize = 11;
    const leading = 15.6;
    const paraGap = 6;
    const rawFontSize = 9;
    const rawLeading = 12;
    const rawParaGap = 3;
    const maxW = pageW - margin * 2;

    const outPages = [];
    let ops = [];
    let y = pageH - margin - fontSize;

    function startPage() {
      if (ops.length) outPages.push(ops);
      ops = [];
      y = pageH - margin - fontSize;
    }

    const hexOf = function (str) {
      const bytes = toWinAnsiBytes(str);
      let hex = '';
      for (const b of bytes) hex += (b < 16 ? '0' : '') + b.toString(16).toUpperCase();
      return '<' + hex + '>';
    };
    const num = function (n) { return String(Math.round(n * 100) / 100); };

    for (let i = 0; i < paragraphs.length; i++) {
      const text = String(translated[i] || paragraphs[i] || '').trim();
      if (!text) continue;
      const isRaw = !!(rawFlags && rawFlags[i]);
      const fs = isRaw ? rawFontSize : fontSize;
      const ld = isRaw ? rawLeading : leading;
      const gap = isRaw ? rawParaGap : paraGap;
      const lines = wrapPdfText(text, maxW, fs);
      if (y < margin + fs) startPage();
      ops.push('/F1 ' + fs + ' Tf');
      for (const line of lines) {
        if (y < margin) startPage();
        ops.push('1 0 0 1 ' + num(margin) + ' ' + num(y) + ' Tm ' + hexOf(line) + ' Tj');
        y -= ld;
      }
      y -= gap;
    }
    outPages.push(ops);
    if (!outPages.length) outPages.push([]);

    // Objetos PDF: 1 Catálogo, 2 Páginas, 3 Fuente, y por cada página: Página + Contenido.
    const pageCount = outPages.length;
    const objs = [];
    const kids = [];
    for (let p = 0; p < pageCount; p++) kids.push((4 + 2 * p) + ' 0 R');

    objs.push({ id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' });
    objs.push({ id: 2, body: '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + pageCount + ' >>' });
    objs.push({ id: 3, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' });

    for (let p = 0; p < pageCount; p++) {
      const pageId = 4 + 2 * p;
      const contId = 5 + 2 * p;
      objs.push({
        id: pageId,
        body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + num(pageW) + ' ' + num(pageH) + '] ' +
          '/Resources << /Font << /F1 3 0 R >> >> /Contents ' + contId + ' 0 R >>'
      });
      const stream = 'BT\n/F1 ' + fontSize + ' Tf\n' + outPages[p].join('\n') + '\nET';
      objs.push({ id: contId, body: '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream' });
    }

    // Todo el contenido generado es ASCII: longitud en caracteres = longitud en bytes.
    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const o of objs) {
      offsets[o.id] = pdf.length;
      pdf += o.id + ' 0 obj\n' + o.body + '\nendobj\n';
    }
    const xrefPos = pdf.length;
    pdf += 'xref\n0 ' + (objs.length + 1) + '\n';
    pdf += '0000000000 65535 f \n';
    for (let i = 1; i <= objs.length; i++) {
      pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    }
    pdf += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
    return new Blob([pdf], { type: 'application/pdf' });
  }

  // PDF con el diseño original: la página va de fondo y el español encima.
  // OCR para páginas escaneadas (sin texto). Todo local, desde la carpeta ocr/.
  let ocrWorker = null;
  async function ocrPalabras(canvas, S) {
    if (!ocrWorker) {
      const base = new URL('ocr/', document.baseURI).href;
      await new Promise((ok, no) => { const s = document.createElement('script'); s.src = base + 'tesseract.min.js'; s.onload = ok; s.onerror = no; document.head.appendChild(s); });
      ocrWorker = await window.Tesseract.createWorker('eng', 1, { workerPath: base + 'worker.min.js', corePath: base + 'tesseract-core-simd-lstm.wasm.js', langPath: base.slice(0, -1), workerBlobURL: false, cacheMethod: 'none' });
    }
    const data = (await ocrWorker.recognize(canvas, {}, { blocks: true })).data;
    // Las alturas parecidas se igualan a la mediana, para que las líneas se agrupen en párrafos.
    const lineas = [];
    let np = 0;
    for (const b of data.blocks || []) for (const p of b.paragraphs) { np++; for (const l of p.lines) { l.par = np; lineas.push(l); } }
    const alto = l => ((l.rowAttributes || {}).rowHeight || (l.bbox.y1 - l.bbox.y0)) / S;
    const orden = lineas.map(alto).sort((x, y) => x - y), med = orden[Math.floor(orden.length / 2)];
    const largo = l => l.bbox.x1 - l.bbox.x0, altoCaja = l => l.bbox.y1 - l.bbox.y0;
    const fantasma = l => lineas.some(o => o !== l && largo(o) > largo(l) * 2 && l.bbox.x0 >= o.bbox.x0 && l.bbox.x1 <= o.bbox.x1 &&
      Math.min(o.bbox.y1, l.bbox.y1) - Math.max(o.bbox.y0, l.bbox.y0) > altoCaja(l) * 0.5);
    const out = [];
    for (const [nl, l] of lineas.entries()) {
      const bl = l.baseline, h = (Math.abs(alto(l) - med) < med * 0.3 ? med : alto(l)) * 0.85;
      if (fantasma(l)) continue;
      for (const w of l.words) {
        if (w.confidence < 20 || !w.text.trim()) continue;
        const mx = (w.bbox.x0 + w.bbox.x1) / 2;
        if (canvas.width > canvas.height && mx > canvas.width * 0.465 && mx < canvas.width * 0.53) continue;
        const y = bl.x1 > bl.x0 ? bl.y0 + (bl.y1 - bl.y0) * (mx - bl.x0) / (bl.x1 - bl.x0) : w.bbox.y1;
        out.push({ x: w.bbox.x0 / S, y: y / S, w: (w.bbox.x1 - w.bbox.x0) / S, h: h, s: w.text, b: false, par: l.par, lin: nl });
      }
    }
    return out;
  }

  // El OCR lee mejor con la página más grande que la que se guarda.
  async function renderGrande(page) {
    const viewport = page.getViewport({ scale: 3 }), c = document.createElement('canvas');
    c.width = Math.ceil(viewport.width); c.height = Math.ceil(viewport.height);
    await page.render({ canvasContext: c.getContext('2d'), canvas: c, viewport: viewport }).promise;
    return c;
  }

  // Las portadas a color se dejan como están.
  function esPortada(ctx, canvas) {
    let color = 0;
    for (let i = 0; i < 400; i++) {
      const d = ctx.getImageData((i % 20 + 0.5) * canvas.width / 20, (Math.floor(i / 20) + 0.5) * canvas.height / 20, 1, 1).data;
      if (Math.max(d[0], d[1], d[2]) - Math.min(d[0], d[1], d[2]) > 60) color++;
    }
    return color > 60;
  }

  async function parsePdfDiseno(buffer, fileName) {
    const pdfjs = await loadPdfJs();
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer.slice(0)), fontExtraProperties: true, wasmUrl: new URL('pdfjs/wasm/', document.baseURI).href, standardFontDataUrl: new URL('pdfjs/standard_fonts/', document.baseURI).href }).promise;
    const S = 2, pages = [], blocks = [];
    let refs = false;
    for (let p = 0; p < doc.numPages; p++) {
      const page = await doc.getPage(p + 1);
      const vp = page.getViewport({ scale: 1 }), vpS = page.getViewport({ scale: S });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vpS.width); canvas.height = Math.ceil(vpS.height);
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, canvas: canvas, viewport: vpS }).promise;
      const items = [];
      for (const it of corregirSimbolos((await page.getTextContent()).items)) {
        if (!it.str.trim()) continue;
        const t = pdfjs.Util.transform(vp.transform, it.transform);
        if (Math.abs(t[1]) > Math.abs(t[0]) * 0.05) continue; // texto girado: se deja igual
        const f = page.commonObjs.has(it.fontName) ? page.commonObjs.get(it.fontName) : null;
        items.push({ x: t[4], y: t[5], w: it.width, h: Math.hypot(t[2], t[3]), s: it.str, b: !!f && !!(f.bold || f.black) || !!f && /bold|semib|\.B$/i.test(f.name) });
      }
      const ocr = items.length < 5 && !esPortada(ctx, canvas) ? await ocrPalabras(await renderGrande(page), 3) : [];
      ocr.forEach(w => items.push(w));
      // Página apaisada (dos caras de un libro escaneado): cada mitad se ordena por separado.
      const doble = vp.width > vp.height, cara = it => (doble && it.x >= vp.width / 2 ? 1 : 0);
      items.sort((a, b) => cara(a) - cara(b) || (a.lin != null && b.lin != null ? a.lin - b.lin : 0) || a.y - b.y || a.x - b.x);
      const rows = [], lines = [], found = [];
      for (const it of items) {
        const r = rows[rows.length - 1];
        if (r && it.lin != null ? it.lin === r[0].lin : r && cara(it) === cara(r[0]) && it.y - r[doble ? r.length - 1 : 0].y < it.h * 0.5) r.push(it); else rows.push([it]);
      }
      for (const r of rows) {
        let l = null;
        const ini = lines.length;
        for (const it of r.sort((a, b) => a.x - b.x)) {
          const gap = l ? it.x - l.x1 : 0;
          const mid = vp.width / 2, gutter = l && gap > it.h && l.x1 < mid && it.x > mid;
          if (!l || gutter || gap > Math.max(it.h, l.h) * 1.7) lines.push(l = { x: it.x, x1: it.x, y: it.y, h: it.h, mw: 0, t: '', n: 0, par: it.par });
          else if (gap > it.h * 0.15) l.t += ' ';
          l.t += it.s; l.x1 = Math.max(l.x1, it.x + it.w);
          if (it.b) l.n += it.s.length;
          if (it.w > l.mw) { l.mw = it.w; l.y = it.y; l.h = it.h; }
        }
        // Celdas de tabla (3 o más trozos cortos en la fila): no se unen con otras líneas.
        const cortas = lines.slice(ini).filter(c => c.x1 - c.x < c.h * 13);
        if (cortas.length >= 3) cortas.forEach(c => { c.tab = true; });
      }
      for (const l of lines) {
        l.b = l.n > l.t.length / 2;
        const k = found.find(function (k) {
          const u = k.lines[k.lines.length - 1];
          if (l.par != null) return !l.tab && !u.tab && l.par === u.par && l.y > u.y && l.y - u.y < u.h * 2 && Math.abs(l.h - u.h) < u.h * 0.3 && (!doble || (l.x >= vp.width / 2) === (u.x >= vp.width / 2));
          return !l.tab && !u.tab && l.y > u.y && l.y - u.y < u.h * 1.65 && Math.abs(l.h - u.h) < u.h * 0.12 && l.b === u.b && Math.abs(l.x - k.x) < u.h * 2.5 && u.x1 - u.x > u.h * 13;
        });
        if (k) { k.lines.push(l); k.x = Math.min(k.x, l.x); } else found.push({ page: p, x: l.x, b: l.b, lines: [l] });
      }
      for (const k of found) {
        const a = k.lines[0], z = k.lines[k.lines.length - 1];
        k.x1 = Math.max.apply(null, k.lines.map(l => l.x1));
        k.top = a.y - a.h * 0.85; k.bot = z.y + z.h * 0.25;
        k.text = k.lines.reduce((t, l) => !t ? l.t : /[a-z]-$/.test(t) && /^[a-z]/.test(l.t) ? t.slice(0, -1) + l.t : t + ' ' + l.t, '').trim()
          .replace(/(^|[\s‘“"])\|(?=[\s'’])/g, '$1I'); // el OCR suele leer la «I» inglesa como «|»
      }
      // La bibliografía se deja en su idioma original.
      const head = found.find(k => /^references$/i.test(k.text));
      const keep = k => refs || (head && k !== head && (k.x > vp.width / 2) >= (head.x > vp.width / 2) && (k.top > head.top || (k.x > vp.width / 2 && head.x < vp.width / 2)));
      // Lado de la página que es pura bibliografía (varias entradas «Apellido, A. (año)»).
      const lado = k => (doble && k.x >= vp.width / 2 ? 1 : 0);
      const biblio = [0, 1].map(c => (found.filter(k => lado(k) === c).map(k => k.text).join(' ').match(/[A-Z][a-z]+, (?:[A-Z]\.[ -]?)+(?:(?:&|and) [^()]{0,60})?\((?:19|20)\d\d\)/g) || []).length >= 4);
      for (const k of found) {
        if (biblio[lado(k)]) continue;
        const letters = (k.text.match(/[A-Za-z]/g) || []).length;
        if (keep(k) || (/\bJournal of\b|^Gao et al/.test(k.text) && k.text.length < 150) || !/[A-Za-z]{3}/.test(k.text) || /@|^https?:/.test(k.text) || letters < k.text.length * 0.4) continue;
        let lim = k.x1 < vp.width / 2 ? vp.width / 2 - 6 : vp.width - 30, low = vp.height - 15;
        for (const o of found) {
          if (o === k) continue;
          if (o.top < k.bot && o.bot > k.top && o.x >= k.x1) lim = Math.min(lim, o.x - 4);
          if (o.top >= k.bot - 1 && o.x < k.x1 && o.x1 > k.x) low = Math.min(low, o.top - 1);
        }
        const w = k.x1 - k.x;
        k.w = k.lines.length > 1 ? w : Math.max(w, Math.min(lim - k.x, w * 1.6));
        k.H = Math.min(low, k.bot + k.lines[0].h * 1.2) - k.top;
        let oscuras = 0;
        for (const l of k.lines) {
          const m = [];
          for (let i = 0; i < 7; i++) m.push(ctx.getImageData(Math.max(0, (l.x - 2 + (l.x1 - l.x + 4) * i / 6) * S), (l.y - l.h * (i % 2 ? 0.3 : 0.95)) * S, 1, 1).data);
          m.sort((u, v) => u[0] + u[1] + u[2] - v[0] - v[1] - v[2]);
          const d = m[3];
          l.bg = 'rgb(' + d[0] + ',' + d[1] + ',' + d[2] + ')';
          if (d[0] + d[1] + d[2] < 380) oscuras++;
        }
        k.claro = oscuras > k.lines.length / 2;
        // En escaneos, el párrafo se tapa con el fondo más claro de sus líneas.
        if (ocr.length && !k.claro) k.lines[0].bg = 'rgb(255,255,255)';
        blocks.push(k);
      }
      // Restos cortos del OCR que caen dentro de un párrafo grande: se descartan.
      for (let i = blocks.length - 1; i >= 0; i--) {
        const k = blocks[i];
        if (k.page === p && k.text.length < 120 && blocks.some(o => o !== k && o.page === p && o.text.length > 200 && k.x >= o.x - 2 && k.x < o.x1 && k.top < o.bot && k.bot > o.top)) blocks.splice(i, 1);
      }
      for (const k of blocks) if (k.page === p) for (const o of blocks) {
        if (o !== k && o.page === p && o.top > k.top + k.lines[0].h * 0.5 && o.x < k.x + k.w && o.x + o.w > k.x) k.H = Math.min(k.H, Math.max(k.lines[0].h * 1.2, o.top - k.top - 1));
      }
      if (head) refs = true;
      for (const k of blocks) if (k.page === p) for (const l of k.lines) {
        // En escaneos se tapa el párrafo entero, para que no asomen palabras que el OCR no leyó.
        if (ocr.length) { ctx.fillStyle = k.lines[0].bg; ctx.fillRect((k.x - 1) * S, k.top * S, (k.x1 - k.x + 2) * S, (k.bot - k.top) * S); break; }
        ctx.fillStyle = l.bg;
        ctx.fillRect((l.x - 0.5) * S, (l.y - l.h * 0.92) * S, (l.x1 - l.x + 1) * S, l.h * 1.2 * S);
      }
      pages.push({ w: vp.width, h: vp.height, pw: canvas.width, ph: canvas.height, jpg: atob(canvas.toDataURL('image/jpeg', 0.9).split(',')[1]) });
    }
    if (!blocks.length) throw new Error('Sin texto');
    return {
      segments: blocks.map(k => k.text),
      raw: blocks.map(() => false),
      build: translated => ({ blob: armarPdfDiseno(pages, blocks, translated), outName: outputName(fileName) })
    };
  }

  function armarPdfDiseno(pages, blocks, translated) {
    const objs = [], kids = [];
    const add = s => objs.push(s);
    const n = v => v.toFixed(2);
    add('<< /Type /Catalog /Pages 2 0 R >>'); add('');
    for (const f of ['Helvetica', 'Helvetica-Bold']) add('<< /Type /Font /Subtype /Type1 /BaseFont /' + f + ' /Encoding /WinAnsiEncoding >>');
    pages.forEach((pg, pi) => {
      const img = add('<< /Type /XObject /Subtype /Image /Width ' + pg.pw + ' /Height ' + pg.ph + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + pg.jpg.length + ' >>\nstream\n' + pg.jpg + '\nendstream');
      let c = 'q ' + n(pg.w) + ' 0 0 ' + n(pg.h) + ' 0 0 cm /Im Do Q\n';
      blocks.forEach((k, i) => {
        if (k.page !== pi) return;
        const t = String(translated[i] || k.text).replace(/\u2212/g, '-').replace(/ρ/g, 'rho').replace(/η/g, 'eta');
        const a = k.lines[0], z = k.lines[k.lines.length - 1];
        const lead = k.lines.length > 1 ? (z.y - a.y) / (k.lines.length - 1) / a.h : 1.15;
        const wr = k.b ? k.w / 1.08 : k.w;
        let size = a.h, ls = wrapPdfText(t, wr, size);
        while (size > 4 && a.h * 0.85 + size * ((ls.length - 1) * lead + 0.25) > k.H) { size *= 0.96; ls = wrapPdfText(t, wr, size); }
        ls.forEach((s, j) => {
          const hex = Array.from(toWinAnsiBytes(s), b => (b < 16 ? '0' : '') + b.toString(16)).join('');
          c += 'BT /F' + (k.b ? 2 : 1) + ' ' + n(size) + ' Tf ' + (k.claro ? 1 : 0) + ' g ' + n(k.x) + ' ' + n(pg.h - a.y - j * size * lead) + ' Td <' + hex + '> Tj ET\n';
        });
      });
      const content = add('<< /Length ' + c.length + ' >>\nstream\n' + c + 'endstream');
      kids.push(add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + n(pg.w) + ' ' + n(pg.h) + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Im ' + img + ' 0 R >> >> /Contents ' + content + ' 0 R >>') + ' 0 R');
    });
    objs[1] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + kids.length + ' >>';
    let out = '%PDF-1.4\n';
    const pos = objs.map((o, i) => { const at = out.length; out += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; return at; });
    const xref = out.length;
    out += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n' + pos.map(p => String(p).padStart(10, '0') + ' 00000 n \n').join('') +
      'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
    return new Blob([Uint8Array.from(out, ch => ch.charCodeAt(0) & 255)], { type: 'application/pdf' });
  }

  async function parsePdf(buffer, fileName) {
    try { return await parsePdfDiseno(buffer, fileName); }
    catch (e) { console.warn('Diseño original no disponible:', e); return parsePdfTexto(buffer.slice(0), fileName); }
  }

  async function parsePdfTexto(buffer, fileName) {
    const pages = await extractPdfPages(buffer);
    const parsed = buildPdfSegments(pages);
    const paragraphs = parsed.segments;
    const raw = parsed.raw;
    if (!paragraphs.length || !paragraphs.some(needsTranslation)) {
      throw new Error('No se encontró texto seleccionable en el PDF. Si es un PDF escaneado (solo imágenes) necesitaría OCR, que no está admitido.');
    }

    // Tamaño de página: el de la primera página con dimensiones razonables; si no, A4.
    let pageW = 595.28;
    let pageH = 841.89;
    for (const pg of pages) {
      if (pg.width >= 200 && pg.width <= 2000 && pg.height >= 200 && pg.height <= 2000) {
        pageW = pg.width;
        pageH = pg.height;
        break;
      }
    }

    return {
      segments: paragraphs,
      raw: raw,
      build: function (translated) {
        return {
          blob: buildTranslatedPdf(pageW, pageH, paragraphs, translated, raw),
          outName: outputName(fileName)
        };
      }
    };
  }

  /* =====================================================================
   *  5. Código de interfaz (solo navegador)
   * ===================================================================== */

  function initUI() {
    const T = window.Traductor;
    if (!T) return;

    const dropzone = document.getElementById('dropzone');
    const fileInput = document.getElementById('fileInput');
    const fileListEl = document.getElementById('fileList');
    const filesSummaryEl = document.getElementById('filesSummary');
    const translateFilesBtn = document.getElementById('translateFilesBtn');
    const downloadAllBtn = document.getElementById('downloadAllBtn');
    const cancelFilesBtn = document.getElementById('cancelFilesBtn');
    const clearFilesBtn = document.getElementById('clearFilesBtn');

    if (!dropzone || !fileInput || !fileListEl || !translateFilesBtn) return;

    const MAX_CHUNK = T.MAX_CHUNK || 450;
    const MAX_FILE_SIZE = 25 * 1024 * 1024;

    const SPECS = {
      txt: { kind: 'text', label: 'TXT' },
      md: { kind: 'md', label: 'MD' },
      markdown: { kind: 'md', label: 'MD' },
      srt: { kind: 'srt', label: 'SRT' },
      vtt: { kind: 'vtt', label: 'VTT' },
      html: { kind: 'html', label: 'HTML' },
      htm: { kind: 'html', label: 'HTML' },
      docx: { kind: 'docx', label: 'DOCX' },
      pdf: { kind: 'pdf', label: 'PDF' }
    };

    const STATUS_LABEL = {
      pending: 'Pendiente',
      parsing: 'Leyendo…',
      working: 'Traduciendo…',
      done: 'Listo',
      error: 'Error'
    };

    let files = [];          // { id, file, ext, kind, label, status, statusMsg, parsed, outBlob, outName }
    let seq = 0;
    let busy = false;
    let runId = 0;
    let controller = null;
    const chunkCache = new Map(); // fragmento original -> traducción (solo en memoria)

    function getExt(name) {
      const dot = name.lastIndexOf('.');
      return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
    }

    // ---------- Guardar / descargar ----------

    function downloadViaAnchor(blob, name) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    }

    async function saveBlob(blob, name) {
      // En Edge/Chrome (http://127.0.0.1) se abre el diálogo "Guardar como".
      if (typeof window.showSaveFilePicker === 'function') {
        try {
          const punto = name.lastIndexOf('.');
          const opciones = { suggestedName: name };
          // Con el tipo declarado, Windows mantiene la extensión aunque se cambie el nombre.
          if (punto > 0) {
            const mime = String(blob.type || '').split(';')[0] || 'application/octet-stream';
            opciones.types = [{ accept: { [mime]: [name.slice(punto)] } }];
            opciones.excludeAcceptAllOption = true;
          }
          const handle = await window.showSaveFilePicker(opciones);
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          return true;
        } catch (err) {
          if (err && err.name === 'AbortError') return false; // el usuario canceló
          // Cualquier otro problema: descarga clásica.
        }
      }
      downloadViaAnchor(blob, name);
      return true;
    }

    // ---------- Render de la lista ----------

    function updateSummary() {
      if (!filesSummaryEl) return;
      if (!files.length) { filesSummaryEl.textContent = ''; return; }
      const done = files.filter(function (f) { return f.status === 'done'; }).length;
      const errors = files.filter(function (f) { return f.status === 'error'; }).length;
      const parts = [files.length + (files.length === 1 ? ' archivo' : ' archivos')];
      if (done) parts.push(done + (done === 1 ? ' listo' : ' listos'));
      if (errors) parts.push(errors + (errors === 1 ? ' con error' : ' con error'));
      filesSummaryEl.textContent = parts.join(' · ');
    }

    function updateButtons() {
      const readyCount = files.filter(function (f) { return f.status === 'done'; }).length;
      const pendingCount = files.filter(function (f) { return f.status === 'pending' || f.status === 'error'; }).length;

      translateFilesBtn.disabled = busy || pendingCount === 0;
      translateFilesBtn.textContent = busy ? 'Traduciendo…' : (readyCount && pendingCount ? 'Traducir pendientes' : 'Traducir archivos');

      if (clearFilesBtn) clearFilesBtn.disabled = busy || files.length === 0;
      if (cancelFilesBtn) cancelFilesBtn.hidden = !busy;
      if (downloadAllBtn) {
        downloadAllBtn.hidden = readyCount === 0;
        downloadAllBtn.disabled = busy;
        downloadAllBtn.textContent = readyCount > 1 ? 'Descargar todo (ZIP)' : 'Descargar traducción';
      }
    }

    function renderFiles() {
      fileListEl.textContent = '';
      fileListEl.hidden = files.length === 0;

      for (const f of files) {
        const li = document.createElement('li');
        li.className = 'file-item' + (f.status === 'done' ? ' is-done' : f.status === 'error' ? ' is-error' : '');

        const badge = document.createElement('span');
        badge.className = 'file-badge';
        badge.textContent = f.label;

        const info = document.createElement('div');
        info.className = 'file-info';

        const name = document.createElement('div');
        name.className = 'file-name';
        name.textContent = f.file.name;
        name.title = f.file.name;

        const meta = document.createElement('div');
        meta.className = 'file-meta' + (f.status === 'done' ? ' ok-text' : f.status === 'error' ? ' err-text' : '');
        meta.textContent = formatSize(f.file.size) + ' · ' + (f.statusMsg || STATUS_LABEL[f.status] || '');
        if (f.file.name) meta.title = meta.textContent;

        info.appendChild(name);
        info.appendChild(meta);

        const actions = document.createElement('div');
        actions.className = 'file-actions';

        if (f.status === 'done' && f.outBlob) {
          const dl = document.createElement('button');
          dl.type = 'button';
          dl.className = 'ghost small';
          dl.textContent = 'Descargar';
          dl.title = 'Guardar como ' + f.outName;
          dl.dataset.action = 'download';
          dl.dataset.id = String(f.id);
          dl.disabled = busy;
          actions.appendChild(dl);
        }

        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'icon-btn';
        rm.textContent = '✕';
        rm.title = 'Quitar de la lista';
        rm.setAttribute('aria-label', 'Quitar ' + f.file.name);
        rm.dataset.action = 'remove';
        rm.dataset.id = String(f.id);
        rm.disabled = busy;
        actions.appendChild(rm);

        li.appendChild(badge);
        li.appendChild(info);
        li.appendChild(actions);
        fileListEl.appendChild(li);
      }

      updateSummary();
      updateButtons();
    }

    // ---------- Añadir archivos ----------

    function addFiles(list) {
      if (busy) return;
      const skipped = [];
      for (const file of Array.from(list || [])) {
        const ext = getExt(file.name);
        const spec = SPECS[ext];
        if (!spec) {
          skipped.push(file.name + ' (formato no admitido)');
          continue;
        }
        if (file.size > MAX_FILE_SIZE) {
          skipped.push(file.name + ' (supera 25 MB)');
          continue;
        }
        if (file.size === 0) {
          skipped.push(file.name + ' (está vacío)');
          continue;
        }
        const dup = files.some(function (x) {
          return x.file.name === file.name && x.file.size === file.size && x.file.lastModified === file.lastModified;
        });
        if (dup) continue;

        files.push({
          id: ++seq,
          file: file,
          ext: ext,
          kind: spec.kind,
          label: spec.label,
          status: 'pending',
          statusMsg: '',
          parsed: null,
          outBlob: null,
          outName: null
        });
      }

      if (skipped.length) {
        T.setStatus('No se añadieron: ' + skipped.join(', ') + '.', 'err');
      } else if (files.length) {
        T.setStatus('');
      }
      renderFiles();
    }

    // ---------- Parseo por formato ----------

    async function parseFile(f) {
      switch (f.kind) {
        case 'text': {
          const text = await f.file.text();
          return parseLines(text, f.file.name, 'text/plain;charset=utf-8', null);
        }
        case 'md': {
          const text = await f.file.text();
          return parseMarkdown(text, f.file.name);
        }
        case 'srt': {
          const text = await f.file.text();
          return parseLines(text, f.file.name, 'text/plain;charset=utf-8', srtProtect);
        }
        case 'vtt': {
          const text = await f.file.text();
          return parseLines(text, f.file.name, 'text/vtt;charset=utf-8', vttProtectFactory());
        }
        case 'html': {
          const text = await f.file.text();
          return parseHtml(text, f.file.name);
        }
        case 'docx': {
          const buffer = await f.file.arrayBuffer();
          return await parseDocx(buffer, f.file.name);
        }
        case 'pdf': {
          const buffer = await f.file.arrayBuffer();
          return await parsePdf(buffer, f.file.name);
        }
        default:
          throw new Error('Formato no admitido.');
      }
    }

    // ---------- Traducción de un segmento (dividido en fragmentos si es largo) ----------

    async function translateSegment(text, email, signal, onChunkDone) {
      const clean = String(text).trim();
      if (!clean) return text;
      if (!needsTranslation(clean)) return text;
      const chunks = T.splitChunks(clean, MAX_CHUNK);
      const parts = [];
      for (const chunk of chunks) {
        if (signal.aborted) throw new DOMException('Abortado', 'AbortError');
        let tr = chunkCache.get(chunk);
        if (tr == null) {
          tr = await T.translateChunk(chunk, email, signal);
          chunkCache.set(chunk, tr);
        }
        parts.push(tr);
        if (onChunkDone) onChunkDone();
      }
      return parts.join(' ');
    }

    // ---------- Traducir toda la lista ----------

    async function translateFiles() {
      if (busy) return;
      const pending = files.filter(function (f) { return f.status === 'pending' || f.status === 'error'; });
      if (!pending.length) {
        if (files.some(function (f) { return f.status === 'done'; })) {
          T.setStatus('Todos los archivos ya están traducidos. Descárgalos con el botón «Descargar».', 'ok');
        } else {
          T.setStatus('Añade primero algún archivo.', 'err');
        }
        return;
      }

      const email = T.getEmail();
      const myRun = ++runId;
      controller = new AbortController();
      const signal = controller.signal;
      busy = true;
      dropzone.classList.add('disabled');
      renderFiles();
      T.setStatus('Leyendo archivos…');
      T.setProgress(0);

      // Fase 1: leer y preparar todos los archivos pendientes.
      const jobs = [];
      for (const f of pending) {
        if (myRun !== runId) return;
        f.status = 'parsing';
        f.statusMsg = 'Leyendo…';
        f.parsed = null;
        f.outBlob = null;
        f.outName = null;
        renderFiles();
        try {
          const parsed = await parseFile(f);
          if (myRun !== runId) return;
          f.parsed = parsed;
          let chunks = 0;
          for (let si = 0; si < parsed.segments.length; si++) {
            if (parsed.raw && parsed.raw[si]) continue;
            const clean = String(parsed.segments[si]).trim();
            if (needsTranslation(clean)) chunks += T.splitChunks(clean, MAX_CHUNK).length;
          }
          f.status = 'pending';
          f.statusMsg = chunks ? ('En cola · ' + chunks + (chunks === 1 ? ' fragmento' : ' fragmentos')) : 'Sin texto que traducir';
          jobs.push({ f: f, chunks: chunks });
        } catch (err) {
          if (myRun !== runId) return;
          f.status = 'error';
          f.statusMsg = (err && err.message) ? err.message : 'No se pudo leer el archivo';
          f.parsed = null;
        }
        renderFiles();
      }

      if (myRun !== runId) return;

      if (!jobs.length) {
        busy = false;
        controller = null;
        dropzone.classList.remove('disabled');
        T.showProgress(false);
        T.setStatus('No se pudo leer ningún archivo. Revisa el mensaje de cada uno en la lista.', 'err');
        renderFiles();
        return;
      }

      const totalChunks = jobs.reduce(function (a, j) { return a + j.chunks; }, 0);
      let doneChunks = 0;
      T.setProgress(0);
      T.setStatus('Traduciendo archivos… 0/' + totalChunks + ' fragmentos');

      // Fase 2: traducir y reconstruir cada archivo.
      for (const job of jobs) {
        if (myRun !== runId) return;
        const f = job.f;
        f.status = 'working';
        f.statusMsg = 'Traduciendo…';
        renderFiles();

        try {
          const segs = f.parsed.segments;
          const rawFlags = f.parsed.raw || [];
          const out = new Array(segs.length);
          for (let i = 0; i < segs.length; i++) {
            if (myRun !== runId) return;
            if (rawFlags[i]) { out[i] = segs[i]; continue; }
            out[i] = await translateSegment(segs[i], email, signal, function () {
              doneChunks++;
              const pct = totalChunks ? Math.round((doneChunks / totalChunks) * 100) : 100;
              T.setProgress(pct);
              T.setStatus('Traduciendo archivos… ' + doneChunks + '/' + totalChunks + ' fragmentos · ' + f.file.name);
            });
          }

          if (myRun !== runId) return;
          const built = await f.parsed.build(out);
          if (myRun !== runId) return;

          f.outBlob = built.blob;
          f.outName = built.outName;
          f.parsed = null;
          f.status = 'done';
          f.statusMsg = 'Listo · ' + formatSize(built.blob.size);
        } catch (err) {
          if (myRun !== runId) return;
          if (err && err.name === 'AbortError') return;
          f.status = 'error';
          f.statusMsg = (err && err.message) ? err.message : 'Error al traducir';
          f.parsed = null;
          busy = false;
          controller = null;
          dropzone.classList.remove('disabled');
          T.showProgress(false);
          T.setStatus('Error con «' + f.file.name + '»: ' + f.statusMsg + ' Los archivos que ya estaban listos se conservan.', 'err');
          renderFiles();
          return;
        }
        renderFiles();
      }

      if (myRun !== runId) return;
      busy = false;
      controller = null;
      dropzone.classList.remove('disabled');
      T.showProgress(false);
      const ready = files.filter(function (f) { return f.status === 'done'; }).length;
      const usado = T.motorUsado ? T.motorUsado() : '';
      const motorTxt = usado === 'local' ? ' · con el motor local (sin cuota)' : (usado === 'nube' ? ' · con MyMemory (en línea)' : '');
      T.setStatus('Traducción completada: ' + ready + (ready === 1 ? ' archivo listo' : ' archivos listos') +
        motorTxt + '. Pulsa «Descargar» en cada uno o «' + (ready > 1 ? 'Descargar todo (ZIP)' : 'Descargar traducción') + '».', 'ok');
      renderFiles();
    }

    function cancelRun() {
      if (!busy) return;
      runId++;
      if (controller) {
        try { controller.abort(); } catch (e) { /* ignora */ }
        controller = null;
      }
      for (const f of files) {
        if (f.status === 'working' || f.status === 'parsing') {
          f.status = 'pending';
          f.statusMsg = 'Cancelado';
          f.parsed = null;
        }
      }
      busy = false;
      dropzone.classList.remove('disabled');
      T.showProgress(false);
      T.setStatus('Traducción cancelada. Los archivos siguen en la lista para volver a intentarlo.', '');
      renderFiles();
    }

    // ---------- Descargar todo en un ZIP ----------

    async function downloadAll() {
      const ready = files.filter(function (f) { return f.status === 'done' && f.outBlob; });
      if (!ready.length || busy) return;

      if (ready.length === 1) {
        const saved = await saveBlob(ready[0].outBlob, ready[0].outName);
        if (saved) T.setStatus('Guardado: ' + ready[0].outName, 'ok');
        return;
      }

      downloadAllBtn.disabled = true;
      T.setStatus('Preparando ZIP…');
      try {
        const items = [];
        const used = new Set();
        for (const f of ready) {
          let name = f.outName;
          let k = 2;
          while (used.has(name)) {
            name = f.outName.replace(/(\.[^.]+)$/, ' (' + k + ')$1');
            k++;
          }
          used.add(name);
          const data = new Uint8Array(await f.outBlob.arrayBuffer());
          items.push(await makeItemFromData(name, data, null));
        }
        const zipBlob = buildZipBlob(items);
        const saved = await saveBlob(zipBlob, 'traducciones_es.zip');
        if (saved) T.setStatus('ZIP guardado con ' + ready.length + ' archivos traducidos.', 'ok');
      } catch (err) {
        T.setStatus('No se pudo crear el ZIP: ' + ((err && err.message) ? err.message : err), 'err');
      }
      downloadAllBtn.disabled = false;
    }

    // ---------- Eventos ----------

    dropzone.addEventListener('click', function () {
      if (!busy) fileInput.click();
    });
    dropzone.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (!busy) fileInput.click();
      }
    });
    fileInput.addEventListener('change', function () {
      addFiles(fileInput.files);
      fileInput.value = '';
    });

    ['dragenter', 'dragover'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) dropzone.classList.add('dragover');
      });
    });
    dropzone.addEventListener('dragleave', function (e) {
      e.preventDefault();
      dropzone.classList.remove('dragover');
    });
    dropzone.addEventListener('drop', function (e) {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.remove('dragover');
      if (busy) return;
      const dt = e.dataTransfer;
      if (dt && dt.files && dt.files.length) addFiles(dt.files);
    });

    // Evita que el navegador abra un archivo si se suelta fuera de la zona (sin afectar al cuadro de texto).
    window.addEventListener('dragover', function (e) {
      const t = e.target;
      const editable = t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT');
      if (!editable) e.preventDefault();
    });
    window.addEventListener('drop', function (e) {
      const t = e.target;
      const editable = t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT');
      if (!editable) e.preventDefault();
    });

    fileListEl.addEventListener('click', async function (e) {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const id = Number(btn.dataset.id);
      const f = files.find(function (x) { return x.id === id; });
      if (!f) return;

      if (btn.dataset.action === 'download') {
        if (busy || !f.outBlob) return;
        const saved = await saveBlob(f.outBlob, f.outName);
        if (saved) T.setStatus('Guardado: ' + f.outName, 'ok');
      } else if (btn.dataset.action === 'remove') {
        if (busy) return;
        const i = files.indexOf(f);
        if (i >= 0) files.splice(i, 1);
        renderFiles();
      }
    });

    translateFilesBtn.addEventListener('click', translateFiles);
    if (downloadAllBtn) downloadAllBtn.addEventListener('click', downloadAll);
    if (cancelFilesBtn) cancelFilesBtn.addEventListener('click', cancelRun);
    if (clearFilesBtn) {
      clearFilesBtn.addEventListener('click', function () {
        if (busy) return;
        files = [];
        T.setStatus('');
        renderFiles();
      });
    }

    renderFiles();

    // cancel: lo usa la pestaña de texto al cambiar de modo. _pruebas: utilidades internas para pruebas automáticas.
    window.TraductorArchivos = {
      cancel: cancelRun,
      _pruebas: {
        parseDocx: parseDocx,
        parseMarkdown: parseMarkdown,
        parseHtml: parseHtml,
        parsePdf: parsePdf,
        buildTranslatedPdf: buildTranslatedPdf,
        wrapPdfText: wrapPdfText,
        buildPdfRows: buildPdfRows,
        cleanPdfPages: cleanPdfPages,
        buildPdfSegments: buildPdfSegments,
        extractPdfPages: extractPdfPages,
        pdfPageElements: pdfPageElements,
        pdfEsTitulo: pdfEsTitulo,
        toWinAnsiBytes: toWinAnsiBytes
      }
    };
  }

  /* =====================================================================
   *  6. Exportación para pruebas (Node) o arranque de la interfaz (navegador)
   * ===================================================================== */

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      crc32: crc32,
      unzip: unzip,
      readEntry: readEntry,
      rawData: rawData,
      makeItemFromData: makeItemFromData,
      makeItemFromOriginal: makeItemFromOriginal,
      buildZipBlob: buildZipBlob,
      parseLines: parseLines,
      parseMarkdown: parseMarkdown,
      mdProtectFactory: mdProtectFactory,
      srtProtect: srtProtect,
      vttProtectFactory: vttProtectFactory,
      needsTranslation: needsTranslation,
      outputName: outputName
    };
    return;
  }

  initUI();
})();
