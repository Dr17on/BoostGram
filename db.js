import Database from 'better-sqlite3';
import fs from 'node:fs';

fs.mkdirSync('data', { recursive: true });
const db = new Database('data/boostgram.db');
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS canales (
    id INTEGER PRIMARY KEY,
    dueno INTEGER,
    titulo TEXT,
    link TEXT,
    subs INTEGER DEFAULT 0,
    categoria TEXT,
    estado TEXT DEFAULT 'nuevo',
    botonera INTEGER,
    plazo INTEGER,
    borrados INTEGER DEFAULT 0,
    sancion INTEGER,
    pausado INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS botoneras (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    categoria TEXT,
    titulo TEXT,
    descripcion TEXT DEFAULT '',
    horarios TEXT DEFAULT '13:20',
    dias TEXT DEFAULT '1234567',
    horas INTEGER DEFAULT 10,
    formato TEXT DEFAULT 'texto',
    columnas INTEGER DEFAULT 2,
    foto TEXT,
    extras TEXT,
    fijar INTEGER DEFAULT 0,
    autoborrar INTEGER DEFAULT 1,
    activa INTEGER DEFAULT 1,
    min_subs INTEGER DEFAULT 0,
    max_subs INTEGER DEFAULT 0,
    ultima TEXT
  );

  CREATE TABLE IF NOT EXISTS mensajes (
    canal INTEGER,
    msg INTEGER,
    borrar INTEGER,
    PRIMARY KEY (canal, msg)
  );

  CREATE TABLE IF NOT EXISTS ajustes (
    clave TEXT PRIMARY KEY,
    valor TEXT
  );

  CREATE TABLE IF NOT EXISTS errores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha INTEGER,
    contexto TEXT,
    mensaje TEXT
  );
`);

export { db };

export const get = (sql, ...args) => db.prepare(sql).get(...args);
export const all = (sql, ...args) => db.prepare(sql).all(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);

export const ajuste = clave => {
  const row = db.prepare('SELECT valor FROM ajustes WHERE clave=?').get(clave);
  return row?.valor ?? null;
};

export const setAjuste = (clave, valor) => {
  db.prepare(
    'INSERT INTO ajustes(clave, valor) VALUES(?,?) ' +
    'ON CONFLICT(clave) DO UPDATE SET valor=excluded.valor'
  ).run(clave, String(valor));
};

export const guardarError = (contexto, mensaje) => {
  try {
    run('INSERT INTO errores(fecha, contexto, mensaje) VALUES(?,?,?)',
      Date.now(), contexto, String(mensaje).slice(0, 500));
  } catch {}
};

export const respaldarDB = (ruta = 'data/respaldo.db') => {
  fs.mkdirSync('data', { recursive: true });
  fs.rmSync(ruta, { force: true });
  db.exec(`VACUUM INTO '${ruta.replace(/'/g, "''")}'`);
  return ruta;
};