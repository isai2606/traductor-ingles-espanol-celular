'use strict';
/*
 * Motor de traducción local inglés → español.
 *
 * Usa el modelo neuronal OPUS-MT grande (Helsinki-NLP/opus-mt-tc-big-en-es,
 * conversión ONNX de khabouss/opus-mt-tc-big-en-es-onnx) mediante
 * transformers.js + ONNX Runtime, todo dentro de este equipo:
 *   - No envía nada a internet.
 *   - No tiene cuota ni necesita cuenta.
 *   - Funciona sin conexión una vez descargado el modelo.
 * Si el modelo grande no se pudiera cargar, se usa como reserva el modelo
 * ligero Xenova/opus-mt-en-es (si ya estaba descargado).
 *
 * El programa y el modelo viven fuera de la carpeta de la app (para no llenar
 * OneDrive): por defecto en %LOCALAPPDATA%\TraductorENES
 *   motor\node_modules\@huggingface\transformers             (programa)
 *   modelos\khabouss\opus-mt-tc-big-en-es-onnx               (modelo, ~335 MB)
 *
 * Se puede cambiar con las variables de entorno TRADUCTOR_MOTOR_DIR
 * (carpeta base) o TRADUCTOR_MODELOS_DIR (solo la caché del modelo).
 *
 * Uso desde Node:  node motor-local.js --descargar   (instala/carga el modelo)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const MODELO = 'khabouss/opus-mt-tc-big-en-es-onnx';
const MODELO_RESERVA = 'Xenova/opus-mt-en-es';

const BASE = process.env.TRADUCTOR_MOTOR_DIR ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.traductor-en-es'), 'TraductorENES');
const DIR_PAQUETE = path.join(BASE, 'motor', 'node_modules', '@huggingface', 'transformers');
const DIR_MODELOS = process.env.TRADUCTOR_MODELOS_DIR || path.join(BASE, 'modelos');

// Archivos que deben existir en la caché para poder traducir sin internet.
const ARCHIVOS_MODELO = [
  'config.json',
  'generation_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'special_tokens_map.json',
  'vocab.json',
  'source.spm',
  'target.spm',
  'onnx/encoder_model_quantized.onnx',
  'onnx/decoder_model_merged_quantized.onnx'
];

// Palabras que casi nunca terminan una frase (para no cortar "Dr. Smith" o "e.g. this").
const ABREVIATURAS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'no', 'fig', 'vol',
  'inc', 'ltd', 'co', 'corp', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep',
  'sept', 'oct', 'nov', 'dec', 'mt', 'ft', 'approx', 'dept', 'est', 'min', 'max',
  'pp', 'ed', 'eds', 'al', 'ca', 'cf', 'gen', 'gov', 'sen', 'rep', 'lt', 'col', 'sgt',
  'capt', 'rev', 'hon', 'pres', 'e.g', 'i.e', 'a.m', 'p.m', 'ph.d', 'u.s', 'u.k'
]);

function rutaModeloEnCache(nombreModelo) {
  return path.join.apply(path, [DIR_MODELOS].concat((nombreModelo || MODELO).split('/')));
}

// El modelo grande de la comunidad no incluye tokenizer.json en su repositorio.
// Lo aportamos con la app (generado a partir de vocab.json y source.spm) y se
// copia a la caché del modelo si falta, para que no dependa de otro sitio.
const TOKENIZER_TC_BIG = path.join(__dirname, 'tokenizer-tc-big.json');
function asegurarArchivosModelo(nombreModelo) {
  if ((nombreModelo || MODELO) !== MODELO) return;
  try {
    const dir = rutaModeloEnCache(MODELO);
    const destino = path.join(dir, 'tokenizer.json');
    if (fs.existsSync(destino)) return;
    if (!fs.existsSync(TOKENIZER_TC_BIG)) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(TOKENIZER_TC_BIG, destino);
  } catch (e) { /* si no se puede copiar, la carga mostrará el aviso correspondiente */ }
}

function paqueteInstalado() {
  try {
    return fs.existsSync(path.join(DIR_PAQUETE, 'package.json'));
  } catch (e) {
    return false;
  }
}

// Comprueba programa y modelo descargado: { ok, motivo, faltan } sin lanzar errores.
// (El modelo también puede descargarse solo la primera vez si hay internet.)
function comprobarInstalacion(nombreModelo) {
  if (!paqueteInstalado()) return { ok: false, motivo: 'no-instalado', faltan: [] };

  asegurarArchivosModelo(nombreModelo);
  const dir = rutaModeloEnCache(nombreModelo);
  const faltan = ARCHIVOS_MODELO.filter(function (rel) {
    try {
      const st = fs.statSync(path.join(dir, rel));
      if (!st.isFile()) return true;
      // Los .onnx pesan decenas de MB; los JSON de configuración, unos pocos cientos de bytes.
      return st.size < (/\.onnx$/i.test(rel) ? 1024 * 1024 : 2);
    } catch (e) {
      return true;
    }
  });
  return { ok: faltan.length === 0, motivo: faltan.length ? 'sin-modelo' : 'parcial', faltan: faltan };
}

/* ------------------------------------------------------------------ *
 *  Troceado en frases
 * ------------------------------------------------------------------ */

// Busca un corte en el separador indicado sin partir corchetes ni paréntesis (p. ej. citas [13, 14]).
function corteSeguro(resto, ventana, max, sep) {
  let pos = ventana.lastIndexOf(sep);
  while (pos >= max * 0.5) {
    const antes = resto.slice(0, pos + 1);
    const corchetes = (antes.match(/\[/g) || []).length - (antes.match(/\]/g) || []).length;
    const parentesis = (antes.match(/\(/g) || []).length - (antes.match(/\)/g) || []).length;
    if (corchetes <= 0 && parentesis <= 0) return pos;
    pos = ventana.lastIndexOf(sep, pos - 1);
  }
  return -1;
}

// Corta una frase demasiado larga por ; o , (el modelo rinde mejor con frases normales).
function partirFraseLarga(frase, max) {
  max = max || 480;
  // Si la frase es larga y lleva punto y coma, se corta por ahí: el modelo
  // tiende a perder la parte posterior al «;» y, con muchas marcas protegidas
  // (estadísticos, citas…), a desordenarlas.
  if (frase.length > 300 && /;\s/.test(frase)) {
    const trozos = [];
    let ini = 0;
    for (let i = 0; i < frase.length; i++) {
      if (frase[i] === ';' && (i + 1 >= frase.length || /\s/.test(frase[i + 1]))) {
        trozos.push(frase.slice(ini, i + 1).trim());
        ini = i + 1;
      }
    }
    trozos.push(frase.slice(ini).trim());
    const limpias = trozos.filter(Boolean);
    if (limpias.length > 1) {
      const out = [];
      for (const t of limpias) for (const p of partirFraseLarga(t, max)) out.push(p);
      return out;
    }
  }
  let resto = frase;
  const partes = [];
  while (resto.length > max) {
    const ventana = resto.slice(0, max);
    let corte = Math.max(corteSeguro(resto, ventana, max, '; '), corteSeguro(resto, ventana, max, ': '));
    if (corte < max * 0.5) corte = corteSeguro(resto, ventana, max, ', ');
    if (corte < max * 0.5) corte = corteSeguro(resto, ventana, max, ' ');
    if (corte <= 0) corte = max - 1;
    partes.push(resto.slice(0, corte + 1).trim());
    resto = resto.slice(corte + 1).trim();
  }
  if (resto) partes.push(resto);
  return partes;
}

function esFinDeFrase(texto, inicio, i) {
  // texto ya tiene los espacios normalizados; i es el índice del primer signo de puntuación.
  const siguiente = texto.slice(i).replace(/^[.!?…]+["'”’)\]]*\s*/, '');
  if (!siguiente) return true;

  const marca = texto.slice(i).match(/^[.!?…]+/)[0];
  // ¿? y !? siempre cierran frase (aunque la siguiente palabra sea minúscula).
  if (/[!?…]/.test(marca)) return true;

  const c = siguiente[0];
  if (!/[A-ZÁÉÍÓÚÜÑ0-9"'“«¿¡(\[]/.test(c)) return false;

  const antes = texto.slice(inicio, i);
  const m = antes.match(/(\S+)$/);
  if (!m) return true;
  const palabra = m[1].replace(/^[^A-Za-z0-9]+/, '').toLowerCase();
  if (/^[a-z]$/.test(palabra)) return false;          // inicial: "J. Smith"
  if (ABREVIATURAS.has(palabra)) return false;         // "Dr.", "etc."
  if (/^([a-z]\.)+[a-z]$/.test(palabra)) return false; // "U.S", "e.g", "i.e"
  return true;
}

function partirEnFrases(texto) {
  const t = String(texto).replace(/\s+/g, ' ').trim();
  if (!t) return [];
  const frases = [];
  let inicio = 0;
  const re = /[.!?…]+["'”’)\]]*(?=\s|$)/g;
  let m;
  while ((m = re.exec(t)) !== null) {
    const fin = m.index + m[0].length;
    if (esFinDeFrase(t, inicio, m.index)) {
      const frase = t.slice(inicio, fin).trim();
      if (frase) frases.push(frase);
      inicio = fin;
    }
  }
  if (inicio < t.length) {
    const cola = t.slice(inicio).trim();
    if (cola) frases.push(cola);
  }
  return frases;
}

/* ------------------------------------------------------------------ *
 *  Lotes y control de calidad
 * ------------------------------------------------------------------ */

// Agrupa frases de longitud parecida. Mezclar frases muy cortas con muy largas
// en un mismo lote hace que el modelo alargue las cortas con puntos de más.
function agruparPorLongitud(frases, tamMax) {
  tamMax = tamMax || 8;
  const items = frases.map(function (f, i) { return { i: i, f: f, n: f.length }; });
  items.sort(function (a, b) { return a.n - b.n || a.i - b.i; });

  const lotes = [];
  let lote = [];
  for (const it of items) {
    if (lote.length && (lote.length >= tamMax || it.n > lote[0].n * 1.6 + 14)) {
      lotes.push(lote);
      lote = [];
    }
    lote.push(it);
  }
  if (lote.length) lotes.push(lote);
  return lotes;
}

// ¿La salida tiene pinta de haberse estropeado (típico de un lote con relleno de más)?
function salidaSospechosa(original, salida) {
  const o = String(salida || '').trim();
  if (!o) return true;
  if (/\uFFFD/.test(o)) return true;
  // Puntos/letras repetidos al final: "Hola mundo........", "Hola mundo..o.o.o.o."
  if (/([.!?,;:])\1+\s*$/.test(o) && !/([.!?])\1+\s*[)"'”’\]]*$/.test(original.trim())) return true;
  if (/(?:\.\s*[a-záéíóúüñ]){3,}/i.test(o)) return true;
  if (/(?:^|\s)(\p{L}{2,})(?:\s+\1){2,}(?=\s|[.,;!?]|$)/u.test(o)) return true;
  // Determinantes duplicados («las estas movilizaciones») o desplazados detrás
  // del sustantivo («esguince de ligamento un y…»).
  if (/\b(?:el|la|los|las|un|una|unos|unas)\s+(?:este|esta|estos|estas|ese|esa|esos|esas|aquel|aquella|aquellos|aquellas|mi|mis|tu|tus|su|sus|nuestro|nuestra|nuestros|nuestras)\b/i.test(o)) return true;
  if (/\b(?:el|la|los|las|un|una|unos|unas)\s+(?:y|e|o|u)\b/i.test(o)) return true;
  if (/\b(?:un|una|unos|unas)\s*[.,;:!?)]/.test(o)) return true;
  // «está una articulación» en lugar de «es una articulación».
  if (/\b(?:está|están|estaba|estaban)\s+(?:un|una|unos|unas)\b/i.test(o) &&
      /\b(?:is|are)\s+(?:a|an)\b/i.test(original)) return true;
  const r = o.length / Math.max(1, original.trim().length);
  if (r < 0.2 || r > 4.5) return true;
  // Quedó igual que el original (texto largo sin traducir).
  if (original.trim().length > 30 && o.toLowerCase() === original.trim().toLowerCase()) return true;
  return false;
}

function limpiarSalida(salida) {
  return String(salida || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/([.!?])\1+$/g, '$1');
}

/* ------------------------------------------------------------------ *
 *  Glosario de kinesiología y ciencias del movimiento
 *
 *  Los términos del glosario se sustituyen antes de traducir por una
 *  marca opaca con su artículo en español (p. ej. «la ZK0ZK»). Así el
 *  modelo conserva el término y concuerda el género y el número; al
 *  final la marca se cambia por la traducción exacta del glosario.
 * ------------------------------------------------------------------ */

// [inglés, español, artículo]  artículo: el | la | los | las
const GLOSARIO = [
  // Kinesiología general y ciencias del movimiento
  ['kinesiology', 'kinesiología', 'la'],
  ['kinesiologists', 'kinesiólogos', 'los'],
  ['kinesiologist', 'kinesiólogo', 'el'],
  ['human movement', 'movimiento humano', 'el'],
  ['biomechanics', 'biomecánica', 'la'],
  ['orthopedics', 'ortopedia', 'la'],
  ['orthopaedics', 'ortopedia', 'la'],
  ['sports medicine', 'medicina deportiva', 'la'],
  ['physical education', 'educación física', 'la'],
  ['sport and exercise physiology', 'fisiología del deporte y del ejercicio', 'la'],
  ['exercise physiology', 'fisiología del ejercicio', 'la'],
  ['sport psychology', 'psicología deportiva', 'la'],
  ['sports psychology', 'psicología deportiva', 'la'],
  ['motor learning', 'aprendizaje motor', 'el'],
  ['motor control', 'control motor', 'el'],
  ['motor development', 'desarrollo motor', 'el'],
  ['skill acquisition', 'adquisición de habilidades', 'la'],
  ['fine motor skills', 'habilidades motrices finas', 'las'],
  ['gross motor skills', 'habilidades motrices gruesas', 'las'],
  ['motor skills', 'habilidades motrices', 'las'],
  ['physical activity', 'actividad física', 'la'],
  ['physical fitness', 'condición física', 'la'],
  ['aerobic exercise', 'ejercicio aeróbico', 'el'],
  ['progressive resistance training', 'entrenamiento progresivo de resistencia', 'el'],
  ['resistance training', 'entrenamiento de resistencia', 'el'],
  ['strength training', 'entrenamiento de fuerza', 'el'],
  ['strength and conditioning coaches', 'entrenadores de fuerza y acondicionamiento físico', 'los'],
  ['strength and conditioning coach', 'entrenador de fuerza y acondicionamiento físico', 'el'],
  ['strength and conditioning', 'fuerza y acondicionamiento físico', 'la'],
  ['training programs', 'programas de entrenamiento', 'los'],
  ['training program', 'programa de entrenamiento', 'el'],
  ['exercise programs', 'programas de ejercicios', 'los'],
  ['exercise program', 'programa de ejercicios', 'el'],
  ['plyometric training', 'entrenamiento pliométrico', 'el'],
  ['plyometric exercises', 'ejercicios pliométricos', 'los'],
  ['stretching exercises', 'ejercicios de estiramiento', 'los'],
  ['strengthening exercises', 'ejercicios de fortalecimiento', 'los'],
  ['aerobic exercises', 'ejercicios aeróbicos', 'los'],
  ['isometric exercises', 'ejercicios isométricos', 'los'],
  ['high-intensity interval training', 'entrenamiento por intervalos de alta intensidad', 'el'],
  ['interval training', 'entrenamiento por intervalos', 'el'],
  ['aerobic capacity', 'capacidad aeróbica', 'la'],
  ['cardiorespiratory endurance', 'resistencia cardiorrespiratoria', 'la'],
  ['cardiovascular endurance', 'resistencia cardiovascular', 'la'],
  ['static stretching', 'estiramiento estático', 'el'],
  ['dynamic stretching', 'estiramiento dinámico', 'el'],
  ['stretching', 'estiramiento', 'el'],
  ['warm-up', 'calentamiento', 'el'],
  ['cool-down', 'enfriamiento', 'el'],
  ['overtraining', 'sobreentrenamiento', 'el'],
  ['periodization', 'periodización', 'la'],

  // Terapia física y rehabilitación
  ['physical therapy', 'fisioterapia', 'la'],
  ['physiotherapy', 'fisioterapia', 'la'],
  ['physical and occupational therapy', 'fisioterapia y terapia ocupacional', 'la'],
  ['physical or occupational therapy', 'fisioterapia o terapia ocupacional', 'la'],
  ['physical therapists', 'fisioterapeutas', 'los'],
  ['physical therapist', 'fisioterapeuta', 'el'],
  ['physiotherapists', 'fisioterapeutas', 'los'],
  ['physiotherapist', 'fisioterapeuta', 'el'],
  ['occupational therapy', 'terapia ocupacional', 'la'],
  ['occupational therapists', 'terapeutas ocupacionales', 'los'],
  ['occupational therapist', 'terapeuta ocupacional', 'el'],
  ['manual therapy techniques', 'técnicas de terapia manual', 'las'],
  ['manual therapy technique', 'técnica de terapia manual', 'la'],
  ['manual therapy', 'terapia manual', 'la'],
  ['physical therapy programs', 'programas de fisioterapia', 'los'],
  ['physical therapy program', 'programa de fisioterapia', 'el'],
  ['joint mobilizations', 'movilizaciones articulares', 'las'],
  ['joint mobilization', 'movilización articular', 'la'],
  ['joint manipulations', 'manipulaciones articulares', 'las'],
  ['joint manipulation', 'manipulación articular', 'la'],
  ['proprioceptive training', 'entrenamiento propioceptivo', 'el'],
  ['neuromuscular control', 'control neuromuscular', 'el'],
  ['core stability training', 'entrenamiento de estabilidad del núcleo', 'el'],
  ['core stability exercises', 'ejercicios de estabilidad del núcleo', 'los'],
  ['core stability exercise', 'ejercicio de estabilidad del núcleo', 'el'],
  ['core training', 'entrenamiento del núcleo', 'el'],
  ['core stability', 'estabilidad del núcleo', 'la'],
  ['core muscles', 'músculos del núcleo', 'los'],
  ['core strength', 'fuerza del núcleo', 'la'],
  ['core exercises', 'ejercicios del núcleo', 'los'],
  ['rehabilitation program', 'programa de rehabilitación', 'el'],
  ['rehabilitation', 'rehabilitación', 'la'],
  ['physical examination', 'examen físico', 'el'],
  ['posture assessment', 'evaluación de la postura', 'la'],
  ['functional movement screening', 'evaluación del movimiento funcional', 'la'],
  ['activities of daily living', 'actividades de la vida diaria', 'las'],
  ['daily living activities', 'actividades de la vida diaria', 'las'],
  ['balance training', 'entrenamiento del equilibrio', 'el'],
  ['balance exercises', 'ejercicios de equilibrio', 'los'],
  ['balance assessment', 'evaluación del equilibrio', 'la'],
  ['postural control', 'control postural', 'el'],

  // Marcha
  ['gait analysis', 'análisis de la marcha', 'el'],
  ['gait cycle', 'ciclo de la marcha', 'el'],
  ['gait patterns', 'patrones de marcha', 'los'],
  ['gait pattern', 'patrón de marcha', 'el'],
  ['walking patterns', 'patrones de marcha', 'los'],
  ['walking pattern', 'patrón de marcha', 'el'],
  ['gait speed', 'velocidad de la marcha', 'la'],
  ['stance phase', 'fase de apoyo', 'la'],
  ['swing phase', 'fase de balanceo', 'la'],
  ['functional knee brace', 'rodillera funcional', 'la'],
  ['knee extension constraint brace', 'rodillera de restricción de la extensión de la rodilla', 'la'],
  ['knee braces', 'rodilleras', 'las'],
  ['knee brace', 'rodillera', 'la'],
  ['braces', 'rodilleras', 'las'],
  ['brace', 'rodillera', 'la'],

  // Lesiones y tejido musculoesquelético
  ['rotator cuff muscles', 'músculos del manguito rotador', 'los'],
  ['rotator cuff injuries', 'lesiones del manguito rotador', 'las'],
  ['rotator cuff injury', 'lesión del manguito rotador', 'la'],
  ['rotator cuff tears', 'desgarros del manguito rotador', 'los'],
  ['rotator cuff tear', 'desgarro del manguito rotador', 'el'],
  ['rotator cuff', 'manguito rotador', 'el'],
  ['delayed onset muscle soreness', 'dolor muscular de aparición tardía', 'el'],
  ['DOMS', 'dolor muscular de aparición tardía', 'el'],
  ['anterior cruciate ligament', 'ligamento cruzado anterior', 'el'],
  ['plantar fasciitis', 'fascitis plantar', 'la'],
  ['tennis elbow', 'codo de tenista', 'el'],
  ['lateral epicondylitis', 'epicondilitis lateral', 'la'],
  ['concussion', 'conmoción cerebral', 'la'],
  ['sports injuries', 'lesiones deportivas', 'las'],
  ['sports injury', 'lesión deportiva', 'la'],
  ['mechanical low back pain', 'dolor lumbar mecánico', 'el'],
  ['chronic low back pain', 'dolor lumbar crónico', 'el'],
  ['acute low back pain', 'dolor lumbar agudo', 'el'],
  ['low back pain', 'dolor lumbar', 'el'],
  ['range of motion exercises', 'ejercicios de rango de movimiento', 'los'],
  ['range of motion exercise', 'ejercicio de rango de movimiento', 'el'],
  ['pain-free range of motion', 'rango de movimiento sin dolor', 'el'],
  ['passive range of motion', 'rango de movimiento pasivo', 'el'],
  ['active range of motion', 'rango de movimiento activo', 'el'],
  ['limited range of motion', 'rango de movimiento limitado', 'el'],
  ['range of motion', 'rango de movimiento', 'el'],
  ['ligament sprain', 'esguince de ligamento', 'el'],
  ['ligament sprains', 'esguinces de ligamento', 'los'],
  ['ankle sprains', 'esguinces de tobillo', 'los'],
  ['ankle sprain', 'esguince de tobillo', 'el'],
  ['knee sprain', 'esguince de rodilla', 'el'],
  ['wrist sprain', 'esguince de muñeca', 'el'],
  ['muscle strains', 'distensiones musculares', 'las'],
  ['muscle strain', 'distensión muscular', 'la'],
  ['overuse injuries', 'lesiones por sobreuso', 'las'],
  ['overuse injury', 'lesión por sobreuso', 'la'],
  ['muscle hypertrophy', 'hipertrofia muscular', 'la'],
  ['hypertrophy', 'hipertrofia', 'la'],
  ['Achilles tendinopathy', 'tendinopatía de Aquiles', 'la'],
  ['tendinopathy', 'tendinopatía', 'la'],
  ['tendinitis', 'tendinitis', 'la'],
  ['osteoarthritis', 'osteoartritis', 'la'],
  ['synovial joint', 'articulación sinovial', 'la'],
  ['isometric contractions', 'contracciones isométricas', 'las'],
  ['concentric contractions', 'contracciones concéntricas', 'las'],
  ['eccentric contractions', 'contracciones excéntricas', 'las'],
  ['isometric exercise', 'ejercicio isométrico', 'el'],
  ['isometric contraction', 'contracción isométrica', 'la'],
  ['concentric contraction', 'contracción concéntrica', 'la'],
  ['eccentric contraction', 'contracción excéntrica', 'la'],
  ['eccentric exercises', 'ejercicios excéntricos', 'los'],
  ['eccentric exercise', 'ejercicio excéntrico', 'el'],

  // Fuerza, movimiento y biomecánica
  ['muscle strength', 'fuerza muscular', 'la'],
  ['muscular strength', 'fuerza muscular', 'la'],
  ['muscle endurance', 'resistencia muscular', 'la'],
  ['muscular endurance', 'resistencia muscular', 'la'],
  ['proprioception', 'propiocepción', 'la'],
  ['torque', 'torque', 'el'],
  ['skeletal muscle', 'músculo esquelético', 'el'],
  ['smooth muscle', 'músculo liso', 'el'],
  ['cardiac muscle', 'músculo cardíaco', 'el'],
  ['muscle fibers', 'fibras musculares', 'las'],
  ['muscle fiber', 'fibra muscular', 'la'],
  ['motor units', 'unidades motoras', 'las'],
  ['motor unit', 'unidad motora', 'la'],
  ['muscle spindles', 'husos musculares', 'los'],
  ['muscle spindle', 'huso muscular', 'el'],
  ['Golgi tendon organ', 'órgano tendinoso de Golgi', 'el'],
  ['stretch reflex', 'reflejo de estiramiento', 'el'],
  ['reciprocal inhibition', 'inhibición recíproca', 'la'],
  ['neuromuscular junction', 'unión neuromuscular', 'la'],
  ['sliding filament theory', 'teoría del filamento deslizante', 'la'],
  ['kinetic chain', 'cadena cinética', 'la'],
  ['closed kinetic chain', 'cadena cinética cerrada', 'la'],
  ['open kinetic chain', 'cadena cinética abierta', 'la'],
  ['ground reaction force', 'fuerza de reacción del suelo', 'la'],
  ['knee extension moment', 'momento de extensión de la rodilla', 'el'],
  ['knee flexion moment', 'momento de flexión de la rodilla', 'el'],
  ['knee adduction moment', 'momento de aducción de la rodilla', 'el'],
  ['center of mass', 'centro de masa', 'el'],
  ['center of gravity', 'centro de gravedad', 'el'],
  ['moment arm', 'brazo de palanca', 'el'],
  ['lever arm', 'brazo de palanca', 'el'],
  ['agonist muscle', 'músculo agonista', 'el'],
  ['antagonist muscle', 'músculo antagonista', 'el'],
  ['muscle tone', 'tono muscular', 'el'],
  ['heart rate', 'frecuencia cardíaca', 'la'],
  ['blood pressure', 'presión arterial', 'la'],
  ['glycolysis', 'glucólisis', 'la'],
  ['oxidative phosphorylation', 'fosforilación oxidativa', 'la'],
  ['Krebs cycle', 'ciclo de Krebs', 'el'],
  ['lactate threshold', 'umbral de lactato', 'el'],
  ['muscle glycogen', 'glucógeno muscular', 'el'],
  ['creatine phosphate', 'fosfocreatina', 'la']
];

const DETERMINANTES_EN = '(the|a|an|this|that|these|those|my|your|his|her|its|our|their|some)';

// Entradas con su expresión regular, de la frase más larga a la más corta
// (para que «ankle sprains» gane a «ankle sprain», etc.).
const ENTRADAS_GLOSARIO = (function () {
  const lista = GLOSARIO.map(function (it) {
    const cuerpo = it[0].split(/\s+/).map(function (w) {
      return w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('\\s+');
    return {
      en: it[0],
      es: it[1],
      art: it[2],
      re: new RegExp('(?<![A-Za-z0-9])(?:' + DETERMINANTES_EN + '\\s+)?' + cuerpo + '(?![A-Za-z0-9])', 'gi')
    };
  });
  lista.sort(function (a, b) { return b.en.length - a.en.length; });
  return lista;
})();

function capitalizar(texto) {
  return texto ? texto.charAt(0).toUpperCase() + texto.slice(1) : texto;
}

function esInicioOracion(texto, indice) {
  const antes = texto.slice(0, indice);
  if (!antes.trim()) return true;
  return /(?:^|[.!?…]|[\n\r])\s*["“«(\[¿¡]*\s*$/.test(antes) || /["“«(\[¿¡]\s*$/.test(antes);
}

// Determinante español a partir del inglés, concordado con el artículo del término.
function determinanteEspanol(detEn, art) {
  const fem = art === 'la' || art === 'las';
  const plur = art === 'los' || art === 'las';
  switch (String(detEn || '').toLowerCase()) {
    case 'the': return art;
    case 'a': case 'an': return plur ? (fem ? 'unas' : 'unos') : (fem ? 'una' : 'un');
    case 'this': return plur ? (fem ? 'estas' : 'estos') : (fem ? 'esta' : 'este');
    case 'that': return plur ? (fem ? 'esas' : 'esos') : (fem ? 'esa' : 'ese');
    case 'these': return fem ? 'estas' : 'estos';
    case 'those': return fem ? 'esas' : 'esos';
    case 'my': return 'mi';
    case 'your': return 'tu';
    case 'his': case 'her': case 'its': case 'their': return 'su';
    case 'our': return plur ? (fem ? 'nuestras' : 'nuestros') : (fem ? 'nuestra' : 'nuestro');
    case 'some': return plur ? (fem ? 'unas' : 'unos') : (fem ? 'una' : 'un');
    default: return art;
  }
}

const DET_ES = '(el|la|lo|los|las|un|una|unos|unas|este|esta|estos|estas|ese|esa|esos|esas|aquel|aquella|aquellos|aquellas|del|al|mi|mis|tu|tus|su|sus|nuestro|nuestra|nuestros|nuestras)';

// Corrige un determinante español para que concuerde con el término (el/la/los/las, un/una…).
function ajustarDeterminante(det, art) {
  const fem = art === 'la' || art === 'las';
  const plur = art === 'los' || art === 'las';
  const low = String(det || '').toLowerCase();
  let out = null;
  switch (low) {
    case 'el': case 'la': case 'lo': case 'los': case 'las':
      out = plur ? (fem ? 'las' : 'los') : (fem ? 'la' : 'el'); break;
    case 'un': case 'una': case 'unos': case 'unas':
      out = plur ? (fem ? 'unas' : 'unos') : (fem ? 'una' : 'un'); break;
    case 'este': case 'esta': case 'estos': case 'estas':
      out = plur ? (fem ? 'estas' : 'estos') : (fem ? 'esta' : 'este'); break;
    case 'ese': case 'esa': case 'esos': case 'esas':
      out = plur ? (fem ? 'esas' : 'esos') : (fem ? 'esa' : 'ese'); break;
    case 'aquel': case 'aquella': case 'aquellos': case 'aquellas':
      out = plur ? (fem ? 'aquellas' : 'aquellos') : (fem ? 'aquella' : 'aquel'); break;
    case 'del':
      out = plur ? (fem ? 'de las' : 'de los') : (fem ? 'de la' : 'del'); break;
    case 'al':
      out = plur ? (fem ? 'a las' : 'a los') : (fem ? 'a la' : 'al'); break;
    case 'nuestro': case 'nuestra': case 'nuestros': case 'nuestras':
      out = plur ? (fem ? 'nuestras' : 'nuestros') : (fem ? 'nuestra' : 'nuestro'); break;
    case 'mi': case 'mis': out = plur ? 'mis' : 'mi'; break;
    case 'tu': case 'tus': out = plur ? 'tus' : 'tu'; break;
    case 'su': case 'sus': out = plur ? 'sus' : 'su'; break;
    default: return det;
  }
  if (/^[A-ZÁÉÍÓÚÑ]/.test(det)) out = capitalizar(out);
  return out;
}

function sustituirTexto(texto, re, reemplazo) {
  re.lastIndex = 0;
  return texto.replace(re, function () {
    const args = arguments;
    const m = args[0];
    const r = typeof reemplazo === 'function' ? reemplazo.apply(null, args) : reemplazo;
    if (typeof reemplazo !== 'function' && /^[A-ZÁÉÍÓÚÑ]/.test(m) && /^[a-záéíóúüñ]/.test(r)) {
      return capitalizar(r);
    }
    return r;
  });
}

/* --- Concordancia de adjetivos y participios junto al término --- */

const SUFIJOS_ADJ = new Set([
  'ad', 'id', 'iv', 'os', 'ic', 'ari', 'ori', 'abl', 'ibl', 'ent', 'ur', 'er', 'an', 'eñ',
  'in', 'ol', 'iñ', 'or', 'al', 'az', 'iz', 'és', 'án', 'ón', 'un', 'en', 'ev', 'ej',
  'im', 'pi', 'li', 'ri', 'mi', 'ni', 'ti', 'si', 'di', 'am', 'sm', 'op'
]);

const PALABRAS_NO_ADJ = new Set([
  'vino', 'convino', 'intervino', 'previno', 'camino', 'destino', 'pino', 'sino', 'hizo',
  'termino', 'término', 'estudio', 'radio', 'medio', 'modo', 'todo', 'poco', 'luego',
  'cuando', 'como', 'donde', 'cuanto', 'tanto', 'esto', 'eso', 'aquello', 'otro', 'uno',
  'lejos', 'encima', 'acaso', 'siquiera', 'menos', 'fuera', 'aparte', 'quizá', 'quizás',
  'además', 'antes', 'después', 'siempre', 'nunca', 'tampoco', 'entonces', 'mientras',
  'aunque', 'porque', 'pues', 'solo', 'sólo', 'aún', 'aun', 'aquí', 'allí', 'ahí', 'allá',
  'acá', 'así', 'bien', 'mal', 'mejor', 'peor', 'hoy', 'ayer', 'mañana', 'ahora', 'todavía',
  'casi', 'recién', 'quizás', 'incluso', 'aparte', 'encima', 'debajo', 'delante', 'detrás'
]);

// Convierte un adjetivo/participio (-o/-a/-os/-as) al género y número del término.
function convertirPalabra(palabra, art) {
  if (!palabra) return palabra;
  const fem = art === 'la' || art === 'las';
  const plur = art === 'los' || art === 'las';
  const low = palabra.toLowerCase();
  if (PALABRAS_NO_ADJ.has(low)) return palabra;
  const m = low.match(/^([a-záéíóúüñ]+?)(os|as|o|a)$/);
  if (!m) return palabra;
  const raiz = m[1];
  if (raiz.length < 2 || !SUFIJOS_ADJ.has(raiz.slice(-2))) return palabra;
  const nueva = raiz + (fem ? (plur ? 'as' : 'a') : (plur ? 'os' : 'o'));
  if (nueva === low) return palabra;
  return /^[A-ZÁÉÍÓÚÜÑ]/.test(palabra) ? capitalizar(nueva) : nueva;
}

// Plural de un adjetivo acabado en consonante (común -> comunes, eficaz -> eficaces).
function pluralizarConsonante(palabra) {
  if (!palabra || /[aeiouáéíóúü s]$/i.test(palabra)) return palabra;
  let base = palabra;
  if (/[z]$/i.test(base)) return base.slice(0, -1) + (base.slice(-1) === 'Z' ? 'CES' : 'ces');
  const sinTilde = { 'á': 'a', 'é': 'e', 'í': 'i', 'ó': 'o', 'ú': 'u' };
  base = base.replace(/([áéíóú])([^áéíóú]*)$/i, function (m, v, cola) {
    return (sinTilde[v.toLowerCase()] || v) + cola;
  });
  return base + (/[A-ZÁÉÍÓÚ]$/.test(palabra) ? 'ES' : 'es');
}

const MAPA_COPULA_PLURAL = {
  'es': 'son', 'fue': 'fueron', 'era': 'eran', 'será': 'serán', 'sería': 'serían',
  'ha sido': 'han sido', 'está': 'están', 'estaba': 'estaban', 'parece': 'parecen',
  'resulta': 'resultan', 'suele ser': 'suelen ser', 'puede ser': 'pueden ser',
  'debe ser': 'deben ser', 'se considera': 'se consideran', 'se consideró': 'se consideraron',
  'se realiza': 'se realizan', 'se realizó': 'se realizaron', 'se aplica': 'se aplican',
  'se aplicó': 'se aplicaron', 'se utiliza': 'se utilizan', 'se utilizó': 'se utilizaron',
  'se recomienda': 'se recomiendan', 'se recomendó': 'se recomendaron',
  'se diagnostica': 'se diagnostican', 'se diagnosticó': 'se diagnosticaron',
  'se trata': 'se tratan', 'se trató': 'se trataron', 'se evalúa': 'se evalúan',
  'se evaluó': 'se evaluaron'
};

// Ajusta el adjetivo/participio que va justo después del término (p. ej.
// «la ZK fue aplicado» -> «la fisioterapia fue aplicada»).
function concordarInicio(resto, art) {
  if (!resto) return resto;
  const plur = art === 'los' || art === 'las';
  const W = '[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+';
  const FIN = '(?![A-Za-zÁÉÍÓÚÜÑáéíóúüñ])';
  const ADV = '(?:muy|tan|bastante|demasiado|poco|ampliamente|comúnmente|frecuentemente|generalmente|usualmente|siempre|también|a\\s+menudo|no)';
  const COP = '(?:se\\s+considera|se\\s+consideran|se\\s+consideró|se\\s+realiza|se\\s+realizan|se\\s+realizó|se\\s+aplica|se\\s+aplican|se\\s+aplicó|se\\s+utiliza|se\\s+utilizan|se\\s+utilizó|se\\s+recomienda|se\\s+recomiendan|se\\s+recomendó|se\\s+diagnostica|se\\s+diagnostican|se\\s+diagnosticó|se\\s+trata|se\\s+tratan|se\\s+trató|se\\s+evalúa|se\\s+evalúan|se\\s+evaluó|suele\\s+ser|suelen\\s+ser|puede\\s+ser|pueden\\s+ser|debe\\s+ser|deben\\s+ser|ha\\s+sido|han\\s+sido|es|son|fue|fueron|era|eran|será|serán|sería|serían|está|están|estaba|estaban|parece|parecen|resulta|resultan)';

  // 1) adverbio(s) + cópula + adverbio(s) + adjetivo
  let m = resto.match(new RegExp('^([\\s,]+(?:' + ADV + '\\s+)*)(' + COP + ')(\\s+(?:' + ADV + '\\s+)*)(' + W + ')' + FIN));
  if (m) {
    let adjetivo = convertirPalabra(m[4], art);
    if (plur && adjetivo === m[4]) adjetivo = pluralizarConsonante(adjetivo);
    if (adjetivo !== m[4]) {
      let cop = m[2];
      if (plur) {
        const cambio = MAPA_COPULA_PLURAL[cop.toLowerCase()];
        if (cambio) cop = cambio;
      }
      return m[1] + cop + m[3] + adjetivo + resto.slice(m[0].length);
    }
  }

  // 2) adverbio(s) + adjetivo (sin cópula)
  m = resto.match(new RegExp('^([\\s,]+' + ADV + '\\s+)(' + W + ')' + FIN));
  if (m) {
    let adjetivo = convertirPalabra(m[2], art);
    if (plur && adjetivo === m[2]) adjetivo = pluralizarConsonante(adjetivo);
    if (adjetivo !== m[2]) return m[1] + adjetivo + resto.slice(m[0].length);
  }

  // 3) adjetivo inmediatamente después del término
  m = resto.match(new RegExp('^(\\s+)(' + W + ')' + FIN));
  if (m) {
    const adjetivo = convertirPalabra(m[2], art);
    if (adjetivo !== m[2]) return m[1] + adjetivo + resto.slice(m[0].length);
  }
  return resto;
}

/* --- Sustitución por marcas y restauración --- */

const RE_TOKEN = /Z\s*K\s*(\d+)\s*Z\s*K/gi;

function escaparRe(texto) {
  return String(texto).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Palabras que pueden ir pegadas a un término sin formar una frase hecha con
// él (verbos, preposiciones, conjunciones, adverbios…). Si delante o detrás
// hay una palabra que no está aquí (p. ej. «common overuse injury», «manual
// therapy technique»), no se marca el término y se deja traducir la frase entera.
const ENLACES = new Set((
  'the a an this that these those my your his her its our their some any each every either neither no ' +
  'and or nor but so yet for in on at to of with without from by into onto during after before between among ' +
  'through against about over under around across along behind beyond near toward towards upon via per since until ' +
  'within despite except than as like unlike including such ' +
  'is are was were be been being am has have had do does did can could may might must should would will shall ' +
  'not never always often usually commonly typically generally also still even only just mainly primarily especially particularly ' +
  'however therefore thus then sometimes rarely frequently significantly greatly directly indirectly together alone ' +
  'when while whereas although though because if unless whether where why how who whom whose which ' +
  'help helps helped improve improves improved reduce reduces reduced increase increases increased include includes included ' +
  'involve involves involved require requires required cause causes caused affect affects affected prevent prevents prevented ' +
  'provide provides provided protect protects protected stabilize stabilizes stabilized support supports supported ' +
  'use uses used using play plays played examine examines examined study studies studied measure measures measured ' +
  'evaluate evaluates evaluated assess assesses assessed test tests tested treat treats treated manage manages managed ' +
  'take takes took taken make makes made give gives gave given allow allows allowed lead leads led result results resulted ' +
  'depend depends depended consist consists consisted need needs needed want wants wanted focus focuses focused ' +
  'refer refers referred mean means meant occur occurs occurred develop develops developed appear appears appeared ' +
  'become becomes became remain remains remained seem seems seemed work works worked generate generates generated ' +
  'produce produces produced describe describes described explain explains explained show shows showed shown ' +
  'demonstrate demonstrates demonstrated determine determines determined analyze analyzes analyzed identify identifies identified ' +
  'detect detects detected diagnose diagnoses diagnosed combine combines combined perform performs performed ' +
  'restore restores restored strengthen strengthens strengthened stretch stretches stretched lengthen lengthens lengthened ' +
  'shorten shortens shortened contract contracts contracted relax relaxes relaxed activate activates activated ' +
  'recruit recruits recruited control controls controlled regulate regulates regulated coordinate coordinates coordinated ' +
  'promote promotes promoted enhance enhances enhanced maintain maintains maintained enable enables enabled ' +
  'associated related based known seen found observed reported considered called termed defined described'
).split(/\s+/).filter(function (w, i, a) { return w && a.indexOf(w) === i; }));

// Preposiciones tras las cuales el español suele omitir el artículo
// («con fisioterapia», «de dolor lumbar», «para kinesiología»).
const PREPOSICIONES_EN = new Set((
  'of in on at for with without from by into onto during after before between among through against ' +
  'about over under around across along behind beyond near toward towards upon via per since until ' +
  'within despite except'
).split(/\s+/));

// Verbos en inglés (forma base) tras los cuales el término suele ser objeto
// directo y en español va sin artículo: «recibe fisioterapia», «incluye
// ejercicios de estiramiento», «diseñan programas de entrenamiento».
const VERBOS_EN = new Set((
  'design build create follow apply implement prescribe deliver offer receive undergo experience report prefer ' +
  'choose avoid start stop continue begin return progress vary differ range last persist resolve heal recover ' +
  'worsen limit alter change move lift push pull bend twist rotate extend flex raise lower hold keep place ' +
  'position stand sit walk run jump land throw swing hit kick accelerate decelerate absorb distribute transmit ' +
  'attach connect surround cover contain comprise store release supply demand consume burn pump carry transport ' +
  'remove clear warm cool help improve reduce increase include involve require cause affect prevent provide ' +
  'protect stabilize support use play examine study measure evaluate assess test treat manage take make give allow ' +
  'lead result depend consist need want focus refer mean occur develop appear become remain seem work generate ' +
  'produce describe explain show demonstrate determine analyze identify detect diagnose combine perform restore ' +
  'strengthen stretch lengthen shorten contract relax activate recruit control regulate coordinate promote enhance ' +
  'maintain enable associate relate base know see find observe consider call term define achieve obtain gain lose'
).split(/\s+/));

function esVerboEn(w) {
  if (!w) return false;
  if (VERBOS_EN.has(w)) return true;
  const bases = [
    w.replace(/s$/, ''), w.replace(/es$/, ''), w.replace(/ies$/, 'y'),
    w.replace(/ed$/, ''), w.replace(/d$/, ''), w.replace(/ied$/, 'y'),
    w.replace(/ing$/, ''), w.replace(/ing$/, 'e')
  ];
  return bases.some(function (b) { return b !== w && VERBOS_EN.has(b); });
}

function ultimaPalabraEn(texto) {
  const m = String(texto).match(/([A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9][A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9'-]*)[\s"'“«(\[]*$/);
  return m ? m[1].toLowerCase() : '';
}

// Las marcas QX<n>QX son fragmentos protegidos (URLs, citas, símbolos…): no cuentan como palabra.
function esTokenProtegido(w) {
  return /^qx\d+qx$/i.test(String(w || ''));
}

// Cambia cada término del glosario por «artículo + ZK<n>ZK» (el artículo ya en
// español y concordado), guardando la traducción exacta para restaurarla luego.
function marcarGlosario(texto) {
  const original = String(texto);
  // Si el texto ya trae una marca parecida, no arriesgarse.
  if (/Z\s*K\s*\d+\s*Z\s*K/i.test(original)) return { texto: original, terminos: [] };

  let marcado = original;
  const terminos = [];
  for (const e of ENTRADAS_GLOSARIO) {
    e.re.lastIndex = 0;
    marcado = marcado.replace(e.re, function (match, detEn, offset, cadena) {
      const antes = cadena.slice(0, offset);
      const despues = cadena.slice(offset + match.length);

      // ¿El término forma parte de una frase mayor? (adjetivo delante o nombre detrás)
      if (!detEn) {
        const posesivo = /(?:['’]s|s['’])\s*$/i.test(antes);
        if (!posesivo) {
          const previa = ultimaPalabraEn(antes);
          if (previa && !ENLACES.has(previa) && !esTokenProtegido(previa)) return match;
        }
      }
      const md = despues.match(/^[ \t]+([A-Za-zÁÉÍÓÚÜÑáéíóúüñ][A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9'-]*)/);
      if (md && !ENLACES.has(md[1].toLowerCase()) && !esTokenProtegido(md[1])) return match;

      const art = e.art;
      const id = terminos.length;
      const token = 'ZK' + id + 'ZK';
      const inicio = esInicioOracion(cadena, offset);
      const posesivo = /(?:['’]s|s['’])\s*$/i.test(antes);
      let det = null;
      if (posesivo) {
        det = null;
      } else if (detEn) {
        det = determinanteEspanol(detEn, art);
        if (inicio) det = capitalizar(det);
      } else {
        const previa = ultimaPalabraEn(antes);
        if (!PREPOSICIONES_EN.has(previa)) {
          det = art;
          if (inicio) det = capitalizar(det);
        }
      }
      terminos.push({ es: e.es, art: art, det: det ? det.toLowerCase() : null, en: e.en });
      return (det ? det + ' ' : '') + token;
    });
  }
  return { texto: marcado, terminos: terminos };
}

// Como String.replace, pero la función puede indicar cuántos caracteres extra
// del texto original consume (para ajustar también lo que va después).
function sustituirConContexto(texto, re, fn) {
  re.lastIndex = 0;
  let out = '';
  let ultimo = 0;
  let m;
  while ((m = re.exec(texto)) !== null) {
    if (m.index < ultimo) { re.lastIndex = ultimo; continue; }
    const r = fn(m[0], m.index, texto);
    if (r == null) continue;
    const consume = Math.max(m[0].length, r.consumir || 0);
    out += texto.slice(ultimo, m.index) + r.texto;
    ultimo = m.index + consume;
    re.lastIndex = ultimo;
  }
  out += texto.slice(ultimo);
  return out;
}

// Longitud del sufijo común entre dos textos (para saber qué parte cambió).
function sufijoComun(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

// Devuelve la frase con las marcas cambiadas por su traducción del glosario,
// con el artículo y los adjetivos cercanos concordados. Si falta alguna marca
// o aparece duplicada devuelve null (la frase se vuelve a traducir sin glosario).
function restaurarGlosario(salida, terminos) {
  if (!terminos || !terminos.length) return salida;
  const vistos = {};
  let ok = true;
  let out = String(salida).replace(RE_TOKEN, function (m, num) {
    const i = parseInt(num, 10);
    if (!terminos[i] || vistos[i]) { ok = false; return m; }
    vistos[i] = true;
    return terminos[i].es;
  });
  if (!ok) return null;
  for (let i = 0; i < terminos.length; i++) if (!vistos[i]) return null;
  if (/Z\s*K\s*\d+\s*Z\s*K/i.test(out)) return null;

  // Ajustes por término distinto (de la frase más larga a la más corta).
  // Si un término aparece en el texto sin venir de una marca (el modelo ya lo
  // escribió en español), los ajustes también le vienen bien.
  const unicos = [];
  const vistosEs = {};
  for (const t of terminos) {
    const k = t.es + '|' + t.art;
    if (!vistosEs[k]) { vistosEs[k] = true; unicos.push(t); }
  }
  unicos.sort(function (a, b) { return b.es.length - a.es.length; });
  const FIN = '(?![A-Za-zÁÉÍÓÚÜÑáéíóúüñ])';
  const DET_DUP = 'el|la|los|las|un|una|unos|unas|este|esta|estos|estas|ese|esa|esos|esas|aquel|aquella|aquellos|aquellas|mi|mis|tu|tus|su|sus|nuestro|nuestra|nuestros|nuestras';
  const DET_ESPECIFICO = 'este|esta|estos|estas|ese|esa|esos|esas|aquel|aquella|aquellos|aquellas|mi|mis|tu|tus|su|sus|nuestro|nuestra|nuestros|nuestras';

  // 0) Limpieza de artefactos que a veces produce el modelo al ver las marcas:
  //    determinantes duplicados delante del término («las estas movilizaciones»)
  //    o colocados detrás de él («esguince de ligamento un y…»).
  for (const t of unicos) {
    const term = escaparRe(t.es);

    const reDoble = new RegExp('(^|[\\s(¡¿"«\'“])(' + DET_DUP + ')(\\s+)(' + DET_DUP + ')(\\s+)(' + term + ')' + FIN, 'gi');
    out = out.replace(reDoble, function (m, pre, d1, esp1, d2, esp2, palabra, offset, cadena) {
      const inicio = esInicioOracion(cadena, offset + pre.length);
      const esEspecifico = new RegExp('^(?:' + DET_ESPECIFICO + ')$', 'i');
      let queda = (esEspecifico.test(d1) && !esEspecifico.test(d2)) ? d1 : d2;
      queda = inicio ? capitalizar(queda.toLowerCase()) : queda.toLowerCase();
      return pre + queda + esp2 + palabra;
    });

    const reDetras = new RegExp('(^|[\\s(¡¿"«\'“])(' + term + ')(\\s+)(' + DET_DUP + ')(?=\\s*(?:[yoeu]\\b|[.,;:!?)\\]»”]|$))', 'gi');
    out = out.replace(reDetras, function (m, pre, palabra, esp, det, offset, cadena) {
      const iniTerm = offset + pre.length;
      const antes = cadena.slice(0, offset);
      const yaDet = new RegExp('(?:^|[\\s(¡¿"«\'“])(?:' + DET_DUP + ')$', 'i').test(antes);
      if (yaDet) return pre + palabra;
      const inicio = esInicioOracion(cadena, iniTerm);
      return pre + (inicio ? capitalizar(det.toLowerCase()) : det.toLowerCase()) + ' ' + palabra;
    });
  }

  for (const t of unicos) {
    const term = escaparRe(t.es);

    // 1) Determinante justo delante: concordar género y número.
    const reDet = new RegExp('(^|[\\s(¡¿"«\'“])' + DET_ES + '(\\s+)(' + term + ')' + FIN, 'gi');
    out = out.replace(reDet, function (m, pre, det, esp, palabra, offset, cadena) {
      let fix = ajustarDeterminante(det, t.art);
      if (esInicioOracion(cadena, offset + pre.length)) fix = capitalizar(fix);
      else fix = fix.charAt(0).toLowerCase() + fix.slice(1);
      return pre + fix + esp + palabra;
    });

    // 2) Artículo que falte y concordancia de lo que sigue al término.
    const reTerm = new RegExp('(?<![A-Za-zÁÉÍÓÚÜÑáéíóúüñ])(' + term + ')' + FIN, 'gi');
    out = sustituirConContexto(out, reTerm, function (palabra, offset, cadena) {
      const antes = cadena.slice(0, offset);
      const despues = cadena.slice(offset + palabra.length);
      const yaDet = new RegExp('(?:^|[\\s(¡¿"«\'“])' + DET_ES + '\\s+$', 'i').test(antes);
      // Si el término va dentro de una frase preposicional («el tratamiento del
      // dolor lumbar fue exitoso»), lo que sigue puede referirse a otra palabra:
      // no se toca la concordancia posterior.
      const enPreposicion = /(?:^|\s)(?:de|del|con|en|para|por|sin|sobre|entre|hacia|hasta|durante|mediante|según|contra|desde|tras|al|a)\s+(?:(?:el|la|los|las|un|una|unos|unas)\s+)?$/i.test(antes);
      let prefijo = '';
      if (!yaDet && t.det) {
        const trasPrep = /(?:^|\s)(?:de|del|con|en|para|por|sin|sobre|entre|hacia|hasta|durante|mediante|según|contra|desde|tras|al|a)\s+(?:(?:el|la|los|las|un|una|unos|unas)\s+)?$/i.test(antes);
        if (!trasPrep) {
          const finFrase = !antes.trim() ||
            /[.!?…]["'”’)\]]*\s*$/.test(antes) ||
            /(?:^|[.!?…]\s*)["“«(\[¡¿]+\s*$/.test(antes);
          prefijo = (finFrase ? capitalizar(t.det) : t.det) + ' ';
        }
      }
      const ajustado = enPreposicion ? despues : concordarInicio(despues, t.art);
      if (ajustado === despues) return { texto: prefijo + palabra, consumir: 0 };
      const n = sufijoComun(ajustado, despues);
      return {
        texto: prefijo + palabra + ajustado.slice(0, ajustado.length - n),
        consumir: palabra.length + (despues.length - n)
      };
    });
  }
  return out.replace(/\s+/g, ' ').trim()
    .replace(/\bde el\b/g, 'del')
    .replace(/\bDe el\b/g, 'Del')
    .replace(/\ba el\b/g, 'al')
    .replace(/\bA el\b/g, 'Al');
}

/* --- Protección de fragmentos que el modelo no debe alterar --- */

// URLs, correos, DOI, citas [13, 14] y expresiones con símbolos (×, −, ρ, η², ±…).
// Se cambian por marcas QX<n>QX que el modelo conserva tal cual y se restauran al final.
const PROT_PATRONES = [
  // Rangos con guion largo (Day 1–2, 0–90, p=0.082–989): el modelo se comía el guion.
  /(?:\bp\s*=\s*)?\d+(?:[.,]\d+)?\s*[\u2012\u2013]\s*\d+(?:[.,]\d+)?/,
  /(?:https?:\/\/|www\.)[^\s<>"']+/i,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/,
  /\b10\.\d{4,9}\/[^\s<>"']+/,
  /\[\s*\d+(?:\s*[,\u2013\u2014\-]\s*\d+)*\s*\]/,
  /\b(?:p|P|t|F|r|R|n|N|df|SE|SD|CI|OR|HR)\s*[=<>≤≥]\s*[\u2212\-]?\d+(?:[.,]\d+)?%?/,
  /\u2212?\d+(?:[.,]\d+)?(?:\s*\u00d7\s*\d+(?:[.,]\d+)?)+/,
  /\u2212\s?\d+(?:[.,]\d+)?/,
  /[A-Za-z0-9]*[\u03c1\u03b7\u03b1\u03b2\u03bc][A-Za-z0-9\u00b2]*/,
  /[A-Za-z0-9]+\u00b2/,
  /[\u00d7\u2212\u00b1\u2265\u2264\u2020\u2021]/
];
const RE_PROTEGIDO = new RegExp(PROT_PATRONES.map(function (r) { return r.source; }).join('|'), 'gi');
const RE_QX = /Q\s*X\s*(\d+)\s*Q\s*X/gi;
const RE_QX_TEST = /Q\s*X\s*\d+\s*Q\s*X/i;

// Quita la puntuación final de frase que el patrón de URL/DOI/correo haya podido capturar.
function recortarColaFragmento(s) {
  let t = String(s);
  while (/[.,;:!?]$/.test(t)) t = t.slice(0, -1);
  while (/[)\]]$/.test(t)) {
    const abre = t.charAt(t.length - 1) === ')' ? '(' : '[';
    const cierra = t.charAt(t.length - 1);
    const na = t.split(abre).length - 1;
    const nc = t.split(cierra).length - 1;
    if (nc > na) t = t.slice(0, -1); else break;
  }
  return t;
}

function protegerFragmentos(texto) {
  const original = String(texto == null ? '' : texto);
  const piezas = [];
  const re = new RegExp(RE_PROTEGIDO.source, 'gi');
  let out = '';
  let ultimo = 0;
  let m;
  while ((m = re.exec(original)) !== null) {
    let pieza = m[0];
    if (!pieza) { re.lastIndex++; continue; }
    const esEnlace = /^(?:https?:\/\/|www\.|10\.\d{4,9}\/)/i.test(pieza) || pieza.indexOf('@') !== -1;
    if (esEnlace) {
      pieza = recortarColaFragmento(pieza);
      if (!pieza) continue;
    }
    const ini = m.index;
    const fin = ini + m[0].length;
    out += original.slice(ultimo, ini);
    out += 'QX' + piezas.length + 'QX';
    piezas.push(pieza);
    out += original.slice(ini + pieza.length, fin);
    ultimo = fin;
  }
  out += original.slice(ultimo);
  return { texto: out, piezas: piezas };
}

function restaurarProtegidos(texto, piezas) {
  let out = String(texto == null ? '' : texto);
  if (!piezas || !piezas.length) {
    return { texto: out, ok: !RE_QX_TEST.test(out) };
  }
  const vistos = {};
  let ok = true;
  out = out.replace(RE_QX, function (m, num) {
    const i = parseInt(num, 10);
    if (!piezas[i] || vistos[i]) { ok = false; return m; }
    vistos[i] = true;
    return piezas[i];
  });
  for (let i = 0; i < piezas.length; i++) if (!vistos[i]) ok = false;
  if (RE_QX_TEST.test(out)) ok = false;
  return { texto: out, ok: ok };
}

// ¿La frase solo contiene fragmentos protegidos (URL, correo, cita, símbolo…)?
function soloFragmentosProtegidos(textoProtegido) {
  const resto = String(textoProtegido || '').replace(RE_QX, '').replace(/[\s.,;:!?()\[\]\-–—\/]+/g, '');
  return !resto;
}

/* --- Correcciones posteriores (según la frase original) --- */

// [expresión en la salida, reemplazo, expresión que debe aparecer en el original]
// Solo se aplican si el original lo justifica, para no tocar textos de otros temas.
const CORRECCIONES = [
  [/\bterapia f[ií]sica y ocupacional\b/gi, 'fisioterapia y terapia ocupacional', null],
  [/\bterapia f[ií]sica\b/gi, 'fisioterapia', null],
  [/\bmanguito del rotador\b/gi, 'manguito rotador', null],
  [/\bmovilizaci[oó]n conjunta\b/gi, 'movilización articular', null],
  [/\bpatrones de caminar\b/gi, 'patrones de marcha', null],
  [/\bdolor de espalda baja\b/gi, 'dolor lumbar', null],
  [/\besguince de ave\b/gi, 'esguince de ligamento', /ligament/i],
  [/\brango libre de dolor\b/gi, 'rango sin dolor', /pain[- ]free/i],
  [/\baptitud f[ií]sica\b/gi, 'condición física', /physical fitness/i],
  [/\bdolor lumbar cr[oó]nico\b/gi, 'dolor lumbar crónico', null],
  [/\bdolor cr[oó]nico (?:de|en la) espalda baja\b/gi, 'dolor lumbar crónico', /low back pain/i],
  [/\bdolor (?:de|en la) espalda baja\b/gi, 'dolor lumbar', /low back pain/i],
  [/\brango (pasivo|limitado|activo) de movimiento\b/gi, function (m, adj) { return 'rango de movimiento ' + adj.toLowerCase(); }, /range of motion/i],
  [/\brango de movimiento libre de dolor\b/gi, 'rango de movimiento sin dolor', /pain[- ]free/i],
  [/\bLa aparici[oó]n tard[ií]a de dolor muscular\b/g, 'El dolor muscular de aparición tardía', /delayed[- ]onset/i],
  [/\baparici[oó]n tard[ií]a de dolor muscular\b/gi, 'dolor muscular de aparición tardía', /delayed[- ]onset/i],
  [/\b(lesi[oó]n(?:es)?) (?:com[uú]n(?:es)?|frecuente(?:s)?) por (?:sobreuso|uso excesivo)\b/gi, function (m, g1) { return g1 + ' por sobreuso'; }, /overuse/i],
  [/\bpor uso excesivo\b/gi, 'por sobreuso', /overuse/i],
  [/\blesi[oó]n (?:com[uú]n|frecuente)\b/gi, 'lesión por sobreuso', /overuse/i],
  [/\blesiones (?:com[uú]n(?:es)?|frecuentes?) por sobreuso\b/gi, 'lesiones por sobreuso', /overuse/i],
  [/\bes resultadas? de\b/gi, 'resulta de', null],
  [/\bson resultadas? de\b/gi, 'resultan de', null],
  [/\bmejoro\b/gi, 'mejora', /\bimproves\b/i],
  [/\bde condici[oó]n f[ií]sica\b/gi, 'de la condición física', /physical fitness/i],
  [/\b(la) fuerza y acondicionamiento físico\b/gi, function (m, g1) { return g1 + ' fuerza y el acondicionamiento físico'; }, null],
  [/\bel f[ií]sico y la terapia ocupacional\b/gi, 'la fisioterapia y la terapia ocupacional', /physical and occupational therapy/i],
  [/\bcinesiolog[ií]a\b/gi, 'kinesiología', null],
  [/\bcinesi[oó]log[oa]s?\b/gi, function (m) {
    const cap = m.charAt(0) === m.charAt(0).toUpperCase();
    const base = /s$/i.test(m) ? 'kinesiólogos' : 'kinesiólogo';
    return cap ? capitalizar(base) : base;
  }, null],
  [/\b(?:el |un )?entrenamiento b[aá]sico de (?:la )?estabilidad\b/gi, function (m) {
    const art = /^(el|un)\s/i.test(m) ? m.split(/\s+/)[0] + ' ' : '';
    return art + 'entrenamiento de estabilidad del núcleo';
  }, /\bcore\b/i],
  [/\bcontrol y el equilibrio de la reanimaci[oó]n\b/gi, 'control postural y el equilibrio', /postural control/i],
  [/\bpropiedad\b/g, 'propiocepción', /proprioception/i],
  [/\btensi[oó]n muscular\b/gi, 'distensión muscular', /\bstrain/i],
  [/\bfase de (?:la )?postura\b/gi, 'fase de apoyo', /stance phase/i],
  [/\bfase de oscilaci[oó]n\b/gi, 'fase de balanceo', /swing phase/i],
  [/\bfuerza y acondicionamiento(?! f[ií]sico)\b/gi, 'fuerza y acondicionamiento físico', /strength and conditioning/i],
  [/\blesi[oó]n frecuente\b/gi, 'lesión por sobreuso', /overuse/i],
  [/\bestabilidad b[aá]sicos?\b/gi, 'estabilidad del núcleo', /\bcore\b/i],
  [/\bdetecci[oó]n de movimientos? funcional(?:es)?\b/gi, 'evaluación del movimiento funcional', /functional movement/i],
  [/\b(fuerza y (?:el )?acondicionamiento f[ií]sico) es un componente clave\b/gi, function (m, g1) { return g1 + ' son componentes clave'; }, /strength and conditioning/i],
  [/\b(el) dolor y (la) rigidez articular(?:es)?\b/gi, function (m, g1, g2) { return g1 + ' dolor articular y ' + g2 + ' rigidez'; }, /joint pain/i],
  [/\bde osteoartritis\b/gi, 'de la osteoartritis', /osteoarthritis/i],
  [/\bprincipios de biomec[aá]nica y la kinesiolog[ií]a\b/gi, 'principios de la biomecánica y la kinesiología', /principles of biomechanics/i],
  [/\baprenden anatom[ií]a, la biomec[aá]nica y la kinesiolog[ií]a\b/gi, 'aprenden anatomía, biomecánica y kinesiología', /anatomy, biomechanics/i],
  [/\bneuropsicol[oó]gicos y (?:los )?mecanismos de movimiento\b/gi, 'neuropsicológicos y los mecanismos de movimiento', /mechanisms of movement/i],
  [/\b(la) resistencia y (la fuerza muscular)\b/gi, function (m, g1, g2) { return g2 + ' y ' + g1 + ' resistencia'; }, /progressive resistance training increases muscle strength and endurance/i],
  [/\b(la fuerza muscular), (flexibilidad) y la\b/gi, function (m, g1, g2) { return g1 + ', ' + g1.split(/\s+/)[0] + ' ' + g2 + ' y la'; }, /muscle strength,\s*flexibility/i],
  [/\b(en) patrones de marcha\b/gi, function (m, g1) { return g1 + ' los patrones de marcha'; }, /walking patterns|gait/i],
  [/\bcausando la hormigueo\b/gi, 'causando la evaporación', /evaporation/i],
  [/\bcausando evaporaci[oó]n\b/gi, 'causando la evaporación', /evaporation/i],
  [/\b(fue) referid([oa]s?) a (?:la )?fisioterapia\b/gi, function (m, g1, g2) { return g1 + ' remitid' + g2 + ' a fisioterapia'; }, /referred to physical therapy/i],
  [/\bpara dolor lumbar\b/gi, 'para el dolor lumbar', /low back pain/i],
  [/\bentrenamiento consistente\b/gi, 'entrenamiento constante', /consistent training/i],
  [/\bcaminar lento\b/gi, 'caminata lenta', /slow walking/i],
  [/\bpor sobreuso com[uú]n en (?:los )?corredores\b/gi, 'por sobreuso frecuente en corredores', /runners/i],
  [/\bcubre biomec[aá]nica, la kinesiolog[ií]a\b/gi, 'cubre la biomecánica, la kinesiología', /covers biomechanics/i],
  [/\b(el) problema es (la falta de comunicaci[oó]n)\b/gi, function (m, g1, g2) { return (/^[A-ZÁÉÍÓÚÑ]/.test(g1) ? 'El' : 'el') + ' núcleo del problema es ' + g2; }, /core of the problem/i],
  [/\bEventualmente,/g, 'Finalmente,', /eventually/i],
  [/\bpropriocepci[oó]n\b/gi, 'propiocepción', /proprioception/i],
  [/\b(está|estaba)\s+(un|una)\b/gi, function (m, g1, g2) { return 'es ' + g2; }, /\b(?:is|are)\s+(?:a|an)\b/i],
  [/^Torque\b/, 'El torque', /^torque\b/i],

  // Artículos científicos: títulos de sección y términos frecuentes
  [/\bAbstracto\b/g, 'Resumen', /\bAbstract\b/i],
  [/\bDebate\b/g, 'Discusión', /\bDiscussion\b/i],
  [/\b(?:Cuadro|Mesa|Table)\s+(\d+)\b/g, function (m, n) { return 'Tabla ' + n; }, /\bTable\s+\d+/i],
  [/\bMemento\b/gi, function (m) { return /^M/.test(m) ? 'Momento' : 'momento'; }, /\b(?:moments?|times?)\b/i],
  [/\b(?:TAR|RLCA)\b/g, 'ACLR', /\bACLR\b/],

  // «brace» / «braces»: rodillera(s) de forma coherente (el modelo a veces pone bracket, corsé…)
  [/\b(?:brackets?|bracks?|braces?|frenos?|abrazaderas?|corsés?|férulas?|aparatos? ortopédicos?|soportes? ortopédicos?)\b/gi, function (m) {
    const cap = /^[A-ZÁÉÍÓÚÑ]/.test(m);
    const plur = /s$/i.test(m) || /ortopédicos$/i.test(m);
    const r = plur ? 'rodilleras' : 'rodillera';
    return cap ? capitalizar(r) : r;
  }, /\bbraces?\b/i],
  [/\bno\s+(?:(?:la|el|las|los)\s+)?rodillera(s?)\b/gi, function (m, s) {
    const r = 'sin rodillera' + s;
    return /^N/.test(m) ? capitalizar(r) : r;
  }, /\bno\s+braces?\b/i],
  [/\b(el|la|los|las|un|una|unos|unas)(\s+)(?:órtesis|ortesis)\b/gi, function (m, det, esp) {
    const plur = /^(?:los|las|unos|unas)$/i.test(det);
    const r = plur ? 'rodilleras' : 'rodillera';
    return (/^[A-ZÁÉÍÓÚÑ]/.test(det) ? capitalizar(det) : det) + esp + r;
  }, /\bbraces?\b/i],
  [/\b(?:órtesis|ortesis)\b/gi, 'rodillera', /\bbraces?\b/i],
  [/\b(el|un)(\s+)(rodillera)\b/gi, function (m, det, esp, noun) {
    const r = det.toLowerCase() === 'el' ? 'la' : 'una';
    return (/^[A-ZÁÉÍÓÚÑ]/.test(det) ? capitalizar(r) : r) + esp + noun;
  }, /\bbraces?\b/i],
  [/\b(el|un|la|una|los|unos)(\s+)(rodilleras)\b/gi, function (m, det, esp, noun) {
    const r = /^(?:la|una|unos)$/i.test(det) ? 'unas' : 'las';
    return (/^[A-ZÁÉÍÓÚÑ]/.test(det) ? capitalizar(r) : r) + esp + noun;
  }, /\bbraces?\b/i]
];

function aplicarCorrecciones(originalEn, salidaEs) {
  const fuente = String(originalEn || '');
  let out = String(salidaEs || '');
  for (const regla of CORRECCIONES) {
    const reSal = regla[0];
    const rep = regla[1];
    const reFuente = regla[2];
    if (reFuente && !reFuente.test(fuente)) continue;
    reSal.lastIndex = 0;
    out = out.replace(reSal, function (m) {
      const r = typeof rep === 'function' ? rep.apply(null, arguments) : rep;
      if (/^[A-ZÁÉÍÓÚÑ]/.test(m) && /^[a-záéíóúñ]/.test(r)) return capitalizar(r);
      return r;
    });
  }
  return out;
}

class MotorLocal {
  constructor() {
    this.estado = 'sin-iniciar'; // sin-iniciar | cargando | listo | error | no-instalado
    this.mensaje = '';
    this._carga = null;
    this._generador = null;
    this._cola = Promise.resolve();
    this._log = null;
    this.modelo = null;
  }

  // Estado para la interfaz (GET /api/estado).
  info() {
    return {
      instalado: paqueteInstalado(),
      estado: this.estado,
      mensaje: this.mensaje,
      modelo: this.modelo || MODELO
    };
  }

  cargar() {
    if (this._carga) return this._carga;
    const self = this;
    this._carga = this._cargar().catch(function (err) {
      // Si falló (p. ej. sin internet la primera vez), permitir reintentar más adelante.
      if (self.estado === 'error' || self.estado === 'no-instalado') self._carga = null;
      throw err;
    });
    return this._carga;
  }

  async _cargar() {
    if (!paqueteInstalado()) {
      this.estado = 'no-instalado';
      this.mensaje = 'El motor local no está instalado en este equipo.';
      const err = new Error(this.mensaje);
      err.codigo = 'NO-INSTALADO';
      throw err;
    }

    this.estado = 'cargando';
    this.mensaje = 'Cargando el motor local…';
    let tf;
    try {
      tf = require(DIR_PAQUETE);
      tf.env.cacheDir = DIR_MODELOS;
      if (typeof tf.env.allowLocalModels !== 'undefined') tf.env.allowLocalModels = true;
    } catch (err) {
      this.estado = 'error';
      this.mensaje = (err && err.message) ? String(err.message) : 'No se pudo cargar el motor local.';
      const e = new Error('No se pudo cargar el motor local: ' + this.mensaje);
      e.codigo = 'CARGA';
      throw e;
    }

    const log = this._log;
    const inicio = Date.now();
    let ultimoAviso = 0;
    const progreso = function (p) {
      if (!log) return;
      if (p && p.status === 'progress' && p.total && Date.now() - ultimoAviso > 1500) {
        ultimoAviso = Date.now();
        log('  descargando ' + p.file + ' ' + Math.round(p.progress) + '%');
      } else if (p && p.status === 'done' && p.file) {
        log('  listo ' + p.file);
      }
    };

    // Primero el modelo grande (más calidad y naturalidad). Si no se pudiera
    // cargar (p. ej. sin internet y sin haberlo descargado), se intenta el
    // modelo ligero de reserva si ya estaba instalado.
    const candidatos = [MODELO, MODELO_RESERVA];
    let ultimoError = null;
    for (let k = 0; k < candidatos.length; k++) {
      const nombre = candidatos[k];
      try {
        asegurarArchivosModelo(nombre);
        const generador = await tf.pipeline('translation', nombre, {
          dtype: 'q8',
          cache_dir: DIR_MODELOS,
          progress_callback: progreso
        });
        this._generador = generador;
        this.modelo = nombre;
        this.estado = 'listo';
        this.mensaje = '';
        if (this._log) this._log('Motor local listo (' + nombre + ') en ' + ((Date.now() - inicio) / 1000).toFixed(1) + ' s.');
        return generador;
      } catch (err) {
        ultimoError = err;
        if (k === 0 && log) log('Aviso: no se pudo cargar ' + nombre + '; se intenta con el modelo de reserva ' + MODELO_RESERVA + '.');
      }
    }

    this.estado = 'error';
    this.mensaje = (ultimoError && ultimoError.message) ? String(ultimoError.message) : 'No se pudo cargar el motor local.';
    const e = new Error('No se pudo cargar el motor local: ' + this.mensaje);
    e.codigo = 'CARGA';
    throw e;
  }

  async _generar(entradas, maxTokens) {
    if (!this._generador) await this.cargar();
    const opciones = { max_new_tokens: maxTokens, num_beams: 1 };
    return await this._generador(entradas, opciones);
  }

  async _generarUna(frase) {
    const maxTokens = Math.min(448, Math.max(40, Math.ceil(frase.length * 0.72) + 24));
    const res = await this._generar(frase, maxTokens);
    return limpiarSalida(res && res[0] ? res[0].translation_text : '');
  }

  // Traduce una frase: primero con las marcas del glosario y los fragmentos
  // protegidos (URLs, citas, símbolos…); si alguna marca no sobrevive o la
  // salida no cuadra, se reintenta sin glosario y, en último caso, sin protección.
  async _traducirUna(frase) {
    const prot = protegerFragmentos(frase);
    if (prot.piezas.length && soloFragmentosProtegidos(prot.texto)) return frase;
    const textoBase = prot.texto;
    const g = marcarGlosario(textoBase);
    if (g.terminos.length) {
      const bruta = await this._generarUna(g.texto);
      const restaurada = restaurarGlosario(bruta, g.terminos);
      if (restaurada) {
        const rp = restaurarProtegidos(restaurada, prot.piezas);
        if (rp.ok && !salidaSospechosa(frase, rp.texto)) {
          return aplicarCorrecciones(frase, rp.texto) || frase;
        }
      }
    }
    const bruta = await this._generarUna(textoBase);
    const rp = restaurarProtegidos(bruta, prot.piezas);
    if (rp.ok) {
      return aplicarCorrecciones(frase, rp.texto) || frase;
    }
    const brutaSin = await this._generarUna(frase);
    return aplicarCorrecciones(frase, brutaSin) || frase;
  }

  // Traduce un texto (normalmente un fragmento de <= 450 caracteres) y devuelve la traducción.
  async _traducir(texto) {
    const originales = [];
    for (const f of partirEnFrases(texto)) {
      for (const p of partirFraseLarga(f, 450)) originales.push(p);
    }
    if (!originales.length) return '';
    if (!this._generador) await this.cargar();

    const items = originales.map(function (f) {
      const prot = protegerFragmentos(f);
      const g = marcarGlosario(prot.texto);
      return { original: f, marcado: g.texto, terminos: g.terminos, piezas: prot.piezas };
    });
    const resultados = new Array(items.length).fill(null);

    // El modelo grande rinde mejor frase a frase (en lote, el relleno puede
    // colar fragmentos sueltos como «La FIG.»). El modelo de reserva sí usa lotes.
    if (this.modelo === MODELO) {
      for (let i = 0; i < items.length; i++) {
        resultados[i] = await this._traducirUna(items[i].original);
      }
      return resultados.join(' ').replace(/\s+/g, ' ').trim();
    }

    const lotes = agruparPorLongitud(items.map(function (x) { return x.marcado; }));

    for (const lote of lotes) {
      if (lote.length === 1) {
        resultados[lote[0].i] = await this._traducirUna(items[lote[0].i].original);
        continue;
      }
      let salidas = null;
      try {
        const maxLen = lote.reduce(function (m, x) { return Math.max(m, x.f.length); }, 0);
        const maxTokens = Math.min(448, Math.max(40, Math.ceil(maxLen * 0.72) + 24));
        salidas = await this._generar(lote.map(function (x) { return x.f; }), maxTokens);
      } catch (e) {
        salidas = null; // si falla el lote, se traducen una a una
      }
      for (let k = 0; k < lote.length; k++) {
        const it = items[lote[k].i];
        const bruta = salidas && salidas[k] ? limpiarSalida(salidas[k].translation_text) : '';
        let buena = bruta;
        if (it.terminos.length) buena = restaurarGlosario(bruta, it.terminos);
        const rp = buena ? restaurarProtegidos(buena, it.piezas) : { ok: false, texto: '' };
        if (!buena || !rp.ok || salidaSospechosa(it.original, rp.texto)) {
          resultados[lote[k].i] = await this._traducirUna(it.original);
        } else {
          resultados[lote[k].i] = aplicarCorrecciones(it.original, rp.texto);
        }
      }
    }

    return resultados.join(' ').replace(/\s+/g, ' ').trim();
  }

  // Las peticiones se atienden de una en una para no saturar la CPU.
  traducir(texto) {
    const self = this;
    const tarea = function () { return self._traducir(String(texto)); };
    const p = this._cola.then(tarea, tarea);
    this._cola = p.then(function () {}, function () {});
    return p;
  }
}

/* ------------------------------------------------------------------ */

function crearMotor(opciones) {
  const m = new MotorLocal();
  if (opciones && typeof opciones.log === 'function') m._log = opciones.log;
  return m;
}

module.exports = {
  MotorLocal: MotorLocal,
  crearMotor: crearMotor,
  comprobarInstalacion: comprobarInstalacion,
  partirEnFrases: partirEnFrases,
  partirFraseLarga: partirFraseLarga,
  agruparPorLongitud: agruparPorLongitud,
  salidaSospechosa: salidaSospechosa,
  GLOSARIO: GLOSARIO,
  marcarGlosario: marcarGlosario,
  restaurarGlosario: restaurarGlosario,
  aplicarCorrecciones: aplicarCorrecciones,
  protegerFragmentos: protegerFragmentos,
  restaurarProtegidos: restaurarProtegidos,
  concordarInicio: concordarInicio,
  ajustarDeterminante: ajustarDeterminante,
  convertirPalabra: convertirPalabra,
  MODELO: MODELO,
  MODELO_RESERVA: MODELO_RESERVA,
  BASE: BASE,
  DIR_PAQUETE: DIR_PAQUETE,
  DIR_MODELOS: DIR_MODELOS,
  ARCHIVOS_MODELO: ARCHIVOS_MODELO
};

/* Descarga/carga el modelo desde la línea de comandos:
 *   node motor-local.js --descargar
 */
if (require.main === module) {
  const motor = crearMotor({ log: function (msg) { console.log(msg); } });
  console.log('Carpeta del motor: ' + BASE);
  const comp = comprobarInstalacion();
  if (comp.motivo === 'no-instalado') {
    console.error('Falta instalar el programa del motor. Ejecuta primero: npm install --prefix "' +
      path.join(BASE, 'motor') + '" @huggingface/transformers@4.3.2');
    process.exit(1);
  }
  if (!comp.ok) {
    console.log('Descargando el modelo (' + MODELO + ', ~335 MB). La primera vez tarda unos minutos…');
  }
  motor.cargar().then(async function () {
    const prueba = await motor.traducir('Hello world. This is a test.');
    console.log('Prueba: ' + prueba);
    console.log('Motor local listo.');
    process.exit(0);
  }).catch(function (err) {
    console.error('Error: ' + (err && err.message ? err.message : err));
    process.exit(1);
  });
}
