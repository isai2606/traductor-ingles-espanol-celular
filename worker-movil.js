const GRANDE = 'khabouss/opus-mt-tc-big-en-es-onnx';
const LIVIANO = 'Xenova/opus-mt-en-es';
// El modelo grande no trae tokenizer.json: se entrega el que viene con la app.
const red = self.fetch.bind(self);
self.fetch = (u, o) => String(u.url || u).includes(GRANDE) && String(u.url || u).endsWith('/tokenizer.json')
  ? red(new URL('tokenizer-tc-big.json', self.location.href)) : red(u, o);

let generador;
self.onmessage = async ({ data }) => {
  try {
    if (data.tipo === 'cargar') {
      const tf = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2');
      generador = await tf.pipeline('translation', data.grande ? GRANDE : LIVIANO, {
        dtype: 'q8',
        progress_callback: (p) => {
          if (p.status === 'progress' && /onnx/.test(p.file)) postMessage({ avance: p.file.split('/').pop() + ' ' + Math.round(p.progress) + '%' });
        }
      });
      postMessage({ id: data.id, ok: true });
    } else {
      const parrafos = [];
      for (const parrafo of data.texto.split('\n')) {
        const frases = parrafo.match(/.+?(?:[.!?]+["')\]]*(?=\s+[A-Z"'(\[])|$)/g) || [];
        const salida = [];
        for (const f of frases) {
          if (!f.trim()) continue;
          const r = await generador(f.trim(), { max_new_tokens: Math.min(448, Math.ceil(f.length * 0.72) + 40), num_beams: 1 });
          salida.push(r[0].translation_text.trim());
        }
        parrafos.push(salida.join(' '));
      }
      postMessage({ id: data.id, ok: true, texto: parrafos.join('\n') });
    }
  } catch (e) {
    postMessage({ id: data.id, ok: false, error: String((e && e.message) || e) });
  }
};
