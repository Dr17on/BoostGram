import { all, get, run } from './db.js';

export const NOMBRES = {
  publico: 'BoostGram Público',
  adultos: 'BoostGram +18'
};

export const MAX_CANALES = 30;

export const esc = t => String(t ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

export function visibles(botoneraId) {
  return all(
    `SELECT * FROM canales
     WHERE botonera=?
       AND estado='aprobado'
       AND (plazo IS NULL)
       AND (sancion IS NULL OR sancion<=?)
       AND pausado=0`,
    botoneraId, Date.now()
  );
}

export function crear(categoria, base = null, indice = null) {
  const tituloBase = base?.titulo?.replace(/\s*\(\d+\)$/, '') ?? NOMBRES[categoria] ?? categoria;
  const titulo = indice ? `${tituloBase} (${indice})` : tituloBase;

  const r = run(
    `INSERT INTO botoneras
      (categoria, titulo, descripcion, horarios, dias, horas, formato, columnas,
       foto, extras, fijar, autoborrar, activa, min_subs, max_subs)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    categoria,
    titulo,
    base?.descripcion ?? `Canales de ${NOMBRES[categoria] ?? categoria}`,
    base?.horarios ?? '13:20',
    base?.dias ?? '1234567',
    base?.horas ?? 10,
    base?.formato ?? 'texto',
    base?.columnas ?? 2,
    base?.foto ?? null,
    base?.extras ?? null,
    base?.fijar ?? 0,
    base?.autoborrar ?? 1,
    base?.activa ?? 1,
    base?.min_subs ?? 0,
    base?.max_subs ?? 0
  );

  return get('SELECT * FROM botoneras WHERE id=?', r.lastInsertRowid);
}

export function asignar(canalId) {
  const c = get(
    `SELECT * FROM canales
     WHERE id=? AND estado='aprobado' AND plazo IS NULL AND pausado=0`,
    canalId
  );
  if (!c) return null;

  let boards = all(
    `SELECT b.*, (
       SELECT COUNT(*) FROM canales c
       WHERE c.botonera=b.id AND c.estado='aprobado'
     ) AS n
     FROM botoneras b
     WHERE b.categoria=? AND b.activa=1
     ORDER BY n ASC, b.id ASC`,
    c.categoria
  );

  if (!boards.length) {
    const nueva = crear(c.categoria);
    run('UPDATE canales SET botonera=? WHERE id=?', nueva.id, canalId);
    return nueva;
  }

  if (boards[0].n < MAX_CANALES) {
    run('UPDATE canales SET botonera=? WHERE id=?', boards[0].id, canalId);
    return boards[0];
  }

  const total = boards.length;
  const base = boards[0];
  const clon = crear(c.categoria, base, total + 1);
  run('UPDATE canales SET botonera=? WHERE id=?', clon.id, canalId);
  return clon;
}

export function rotar() {
  const categorias = all('SELECT DISTINCT categoria FROM botoneras WHERE activa=1')
    .map(r => r.categoria);

  for (const categoria of categorias) {
    const canales = all(
      `SELECT id FROM canales
       WHERE categoria=? AND estado='aprobado'
         AND plazo IS NULL
         AND (sancion IS NULL OR sancion<=?)
         AND pausado=0`,
      categoria, Date.now()
    );

    if (!canales.length) continue;

    const mezcla = [...canales].sort(() => Math.random() - 0.5);
    let boards = all(
      'SELECT * FROM botoneras WHERE categoria=? AND activa=1 ORDER BY id ASC',
      categoria
    );
    if (!boards.length) boards = [crear(categoria)];

    let idx = 0;
    for (const canal of mezcla) {
      let board = boards[idx];
      const ocupados = get(
        "SELECT COUNT(*) AS n FROM canales WHERE botonera=? AND estado='aprobado'",
        board.id
      ).n;

      if (ocupados >= MAX_CANALES) {
        board = crear(categoria, boards[0], boards.length + 1);
        boards.push(board);
      }

      run('UPDATE canales SET botonera=? WHERE id=?', board.id, canal.id);
      idx = (idx + 1) % boards.length;
    }
  }
}

function parseExtras(extras) {
  if (!extras) return [];
  return extras
    .split(';')
    .map(s => s.trim())
    .filter(Boolean)
    .map(parte => {
      const pos = parte.lastIndexOf(' - ');
      if (pos === -1) return null;
      const text = parte.slice(0, pos).trim();
      const url = parte.slice(pos + 3).trim();
      return text && /^https?:\/\//i.test(url) ? { text, url } : null;
    })
    .filter(Boolean);
}

export function render(b) {
  const vars = {
    usuarios: get('SELECT COUNT(DISTINCT dueno) AS n FROM canales').n,
    canales: get("SELECT COUNT(*) AS n FROM canales WHERE estado='aprobado'").n,
    botoneras: get('SELECT COUNT(*) AS n FROM botoneras WHERE activa=1').n,
    suscriptores: get("SELECT COALESCE(SUM(subs),0) AS n FROM canales WHERE estado='aprobado'").n
  };

  const reemplazar = t => String(t ?? '').replace(
    /\{(usuarios|canales|botoneras|suscriptores)\}/g,
    (_, k) => vars[k]
  );

  let canales = visibles(b.id);
  if (b.min_subs > 0) canales = canales.filter(c => (c.subs ?? 0) >= b.min_subs);
  if (b.max_subs > 0) canales = canales.filter(c => (c.subs ?? 0) <= b.max_subs);

  if (!canales.length) return { texto: '', teclado: undefined, total: 0 };

  const titulo = reemplazar(b.titulo);
  const descripcion = reemplazar(b.descripcion);
  const extrasBtns = parseExtras(reemplazar(b.extras));

  let texto = `<b>${titulo}</b>`;
  if (descripcion) texto += `\n\n${descripcion}`;

  const rows = [];

  if (b.formato === 'texto') {
    const lista = canales.map(
      c => `• <a href="${esc(c.link)}">${esc(c.titulo)}</a>`
    ).join('\n');
    texto += `\n\n${lista}`;

    for (const e of extrasBtns) rows.push([{ text: e.text, url: e.url }]);
  } else {
    const cols = Math.min(2, Math.max(1, Number(b.columnas) || 2));
    let fila = [];
    for (const c of canales) {
      fila.push({ text: c.titulo.slice(0, 60), url: c.link });
      if (fila.length === cols) {
        rows.push(fila);
        fila = [];
      }
    }
    if (fila.length) rows.push(fila);

    for (const e of extrasBtns) rows.push([{ text: e.text, url: e.url }]);
  }

  return {
    texto,
    teclado: rows.length ? { inline_keyboard: rows } : undefined,
    total: canales.length
  };
}