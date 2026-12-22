import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
mkdirSync('data', { recursive: true });
export const db = new Database('data/boostgram.db');
db.exec(`
CREATE TABLE IF NOT EXISTS canales(id INTEGER PRIMARY KEY, dueno INTEGER, titulo TEXT, link TEXT,
  categoria TEXT, estado TEXT DEFAULT 'nuevo', subs INTEGER DEFAULT 0, botonera INTEGER,
  plazo INTEGER, borrados INTEGER DEFAULT 0, sancion INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS botoneras(id INTEGER PRIMARY KEY, titulo TEXT, categoria TEXT,
  descripcion TEXT DEFAULT 'Canales que crecen juntos', horarios TEXT DEFAULT '13:20',
  dias TEXT DEFAULT '1234567', horas INTEGER DEFAULT 10, formato TEXT DEFAULT 'texto',
  columnas INTEGER DEFAULT 2, foto TEXT DEFAULT '', extras TEXT DEFAULT '', fijar INTEGER DEFAULT 0,
  autoborrar INTEGER DEFAULT 1, activa INTEGER DEFAULT 1, ultima TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS mensajes(canal INTEGER, msg INTEGER, borrar INTEGER, PRIMARY KEY(canal,msg));
CREATE TABLE IF NOT EXISTS ajustes(k TEXT PRIMARY KEY, v TEXT);
`);
export const get = (q, ...p) => db.prepare(q).get(...p);
export const all = (q, ...p) => db.prepare(q).all(...p);
export const run = (q, ...p) => db.prepare(q).run(...p);
export const ajuste = k => get('SELECT v FROM ajustes WHERE k=?', k)?.v;
export const setAjuste = (k, v) => run('INSERT OR REPLACE INTO ajustes VALUES(?,?)', k, String(v));
