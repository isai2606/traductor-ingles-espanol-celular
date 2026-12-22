# Traductor inglés → español en el celular

Esta versión ya incluye todo lo necesario para funcionar en tu **celular o tablet** sin instalar nada de Windows.

> **No uses los archivos `.bat` ni `.ps1` en el celular:** esos son solo para computadoras con Windows. En el celular todo se hace desde el navegador.

---

## 1. Pasar la carpeta al celular

Copia la carpeta completa `Tradcuctor ingles-celular` a tu celular. Puedes usar:

- Cable USB
- WhatsApp / Telegram (envía los archivos uno por uno o comprimidos en ZIP)
- Google Drive, Dropbox, OneDrive, etc.
- Bluetooth

**Importante:** conserva todos los archivos y subcarpetas (`icons`, `ocr`, `pdfjs`, `index.html`, `motor-movil.js`, etc.). Si falta alguno, la app no funcionará bien.

---

## 2. Abrir la app

1. En el celular, abre el administrador de archivos.
2. Busca la carpeta `Tradcuctor ingles-celular`.
3. Toca el archivo **`index.html`**.
4. Se abrirá en tu navegador (Chrome en Android, Safari en iPhone).

---

## 3. Descargar el motor de traducción (primera vez)

La primera vez que abras la app, ve a **Ajustes: motor de traducción y cuota** (el acordeón que está abajo de la página).

Verás una tarjeta llamada **Motor del celular (sin internet)**:

- **Toca "Descargar motor (Wi-Fi)"**.
- Elige el modelo:
  - **Grande (~335 MB):** mejor calidad, pero necesita más espacio y tiempo. Solo si tienes buen Wi-Fi y espacio libre.
  - **Liviano:** descarga más rápido y ocupa menos espacio. Ideal si tienes poco espacio o conexión lenta.
- Espera a que termine la descarga. La barra de progreso te mostrará el avance.
- Cuando diga **Instalado · sin cuota**, ya puedes traducir sin internet.

> El modelo se guarda dentro del navegador del celular. **No se envía nada a internet** al traducir después de descargarlo.

---

## 4. Traducir

- **Texto:** pega el texto en inglés y toca **Traducir**.
- **Archivos:** toca la pestaña **Traducir archivos**, elige archivos TXT, MD, SRT, VTT, HTML, Word (.docx) o PDF (con texto seleccionable) y toca **Traducir archivos**.

---

## 5. Borrar el motor y liberar espacio

Si necesitas espacio en el celular, en **Ajustes** toca **Borrar y liberar espacio**. El modelo se eliminará y tendrás que volver a descargarlo si quieres usarlo sin internet de nuevo.

---

## Limitaciones en el celular

| Situación | Qué esperar |
|-----------|-------------|
| **Modelo Grande (~335 MB)** | Puede ocupar mucho espacio. Usa Wi-Fi, no datos móviles. |
| **iPhone / iPad (Safari)** | iOS es estricto con el almacenamiento del navegador. Si necesitas espacio, Safari puede borrar el modelo. Si deja de funcionar, descárgalo de nuevo en Ajustes. |
| **Poca RAM (menos de 4 GB)** | La app te sugerirá automáticamente el modelo Liviano. |
| **PDF escaneado** | Solo funciona con PDF que tengan texto seleccionable. Los PDF de imagen necesitarían OCR (no incluido). |
| **Primera vez** | Necesitas internet para descargar transformers.js y el modelo. Después funciona sin internet. |

---

## Solución de problemas

| Problema | Solución |
|----------|----------|
| El botón "Descargar motor" no hace nada | Asegúrate de tener conexión a internet y espacio libre. Prueba con el modelo Liviano. |
| "No hay suficiente espacio de almacenamiento" | Borra archivos innecesarios del celular e intenta con el modelo Liviano. |
| La app se abre en blanco | Asegúrate de que abriste `index.html` y no otro archivo. Prueba en otro navegador. |
| En iPhone el modelo desaparece | Descárgalo de nuevo en Ajustes. iOS puede limpiar el almacenamiento del navegador. |
| Quiero usarlo como app instalada | En Chrome (Android), toca el menú de 3 puntos y elige **"Agregar a pantalla de inicio"**. |

---

## ¿Qué no funciona en el celular?

Los archivos de esta carpeta que son **solo para Windows** y no debes intentar abrir en el celular:

- `Instalar motor local.bat`
- `instalar-motor.ps1`
- `Iniciar traductor.bat`
- `Detener traductor.bat`
- `lanzar.ps1`
- `servidor.js`

Estos requieren Node.js y rutas de Windows. En el celular usa directamente `index.html` y el motor integrado para móviles.
