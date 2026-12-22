import { InlineKeyboard } from 'grammy';
import { get, all, run } from './db.js';
export const MAX = 30;
export const NOMBRES = { publico: '🟢 BoostGram Público', adultos: '🟢 BoostGram +18' };
export const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function crear(categoria) {
  const base = get('SELECT * FROM botoneras WHERE categoria=? ORDER BY id', categoria);
  const n = get('SELECT COUNT(*) n FROM botoneras WHERE categoria=?', categoria).n;
  const titulo = n ? `${NOMBRES[categoria]} (${n + 1})` : NOMBRES[categoria];
  const id = run('INSERT INTO botoneras(titulo,categoria) VALUES(?,?)', titulo, categoria).lastInsertRowid;
  if (base) for (const c of ['descripcion','horarios','dias','horas','formato','columnas','foto','extras','fijar','autoborrar'])
    run(`UPDATE botoneras SET ${c}=? WHERE id=?`, base[c], id);
  return id;
}
export function asignar(canalId) {
  const c = get('SELECT * FROM canales WHERE id=?', canalId);
  const libre = get(`SELECT b.id, COUNT(c.id) n FROM botoneras b LEFT JOIN canales c ON c.botonera=b.id
    WHERE b.categoria=? AND b.activa=1 GROUP BY b.id HAVING n<? ORDER BY n`, c.categoria, MAX);
  run('UPDATE canales SET botonera=? WHERE id=?', libre ? libre.id : crear(c.categoria), canalId);
}
export function rotar() {
  for (const cat of Object.keys(NOMBRES)) {
    const canales = all("SELECT id FROM canales WHERE categoria=? AND estado='aprobado'", cat);
    for (let i = canales.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [canales[i], canales[j]] = [canales[j], canales[i]];
    }
    const ids = all('SELECT id FROM botoneras WHERE categoria=? AND activa=1', cat).map(b => b.id);
    while (ids.length * MAX < canales.length) ids.push(crear(cat));
    canales.forEach((c, i) => run('UPDATE canales SET botonera=? WHERE id=?', ids[i % ids.length], c.id));
  }
}
export const visibles = id => all(`SELECT * FROM canales WHERE botonera=? AND estado='aprobado'
  AND plazo IS NULL AND sancion<?`, id, Date.now());

export function render(b) {
  const canales = visibles(b.id);
  const vars = {
    canales: get("SELECT COUNT(*) n FROM canales WHERE estado='aprobado'").n,
    botoneras: get('SELECT COUNT(*) n FROM botoneras WHERE activa=1').n,
    suscriptores: get("SELECT COALESCE(SUM(subs),0) n FROM canales WHERE estado='aprobado'").n,
    usuarios: get('SELECT COUNT(DISTINCT dueno) n FROM canales').n };
  let texto = `<b>${esc(b.titulo)}</b>\n\n` + b.descripcion.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
  const teclado = new InlineKeyboard();
  if (b.formato === 'botones') canales.forEach((c, i) => {
    teclado.url(c.titulo.slice(0, 60), c.link);
    if ((i + 1) % b.columnas === 0) teclado.row();
  });
  else texto += '\n\n' + canales.map(c => `🟢 <a href="${c.link}">${esc(c.titulo)}</a>`).join('\n');
  // extras: "Texto - https://url ; Otro - https://url"
  for (const e of b.extras.split(';')) {
    const [t, ...u] = e.split(' - ');
    if (u.length) teclado.row().url(t.trim(), u.join(' - ').trim());
  }
  return { texto, teclado, total: canales.length };
}
