import fs from 'node:fs';
import crypto from 'node:crypto';
import { Bot, InputFile } from 'grammy';
import {
  get, all, run, ajuste, setAjuste, guardarError, respaldarDB,
  asegurarUsuario, addCreditos
} from './db.js';
import {
  asignar, rotar, render, visibles, crear, NOMBRES, esc,
  MAX_CANALES, CANALES_MOVER, MAX_EXTRAS_INLINE,
  parseExtras, validarExtras, truncateSafe, toUtf8Safe, sanitizeTelegramHtml
} from './botoneras.js';
import { sincronizarDirectorio } from './github-sync.js';
import {
  initUserbot, userbotActivo, obtenerVistas, userbotConfigurado, cerrarUserbot
} from './userbot.js';

try { run('ALTER TABLE canales ADD COLUMN bot_username TEXT'); } catch {}

if (fs.existsSync('.env')) {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile('.env');
  } else {
    for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = (m[2] ?? '').replace(/^['"]|['"]$/g, '');
      }
    }
  }
}

const {
  BOT_TOKEN,
  ADMIN_IDS = '',
  TEST_CHANNEL_ID,
  TZ_BOT = 'America/Havana',
  DIRECTORIO_URL = 'https://adflowapp.world',
  CLONE_KEY = BOT_TOKEN
} = process.env;

if (!BOT_TOKEN) throw new Error('Falta BOT_TOKEN');

const ADMINS = ADMIN_IDS.split(',').map(Number).filter(Boolean);
const esSuper = id => ADMINS.includes(id);

const HORA = 3600e3;
const DIA = 24 * HORA;
const pausa = ms => new Promise(r => setTimeout(r, ms));

const keyEnc = crypto.createHash('sha256').update(CLONE_KEY).digest();

function encryptToken(t) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyEnc, iv);
  const enc = Buffer.concat([cipher.update(t, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64url');
}

function decryptToken(s) {
  try {
    const buf = Buffer.from(s, 'base64url');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyEnc, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch { return null; }
}

const hashToken = t => crypto.createHash('sha256').update(t).digest('hex');

const runningBots = new Map();
let mainBot = null;
let mainBotUsername = '';

function mainBotName() {
  return get("SELECT valor FROM ajustes WHERE clave='bot_nombre'")?.valor || 'BoostGram';
}
function mainBotUser() {
  return get("SELECT valor FROM ajustes WHERE clave='main_bot_username'")?.valor || 'Boost_GrmBot';
}

const agruparInline = (items, cols = 2) => {
  const rows = [];
  const c = Math.min(2, Math.max(1, Number(cols) || 2));
  for (let i = 0; i < items.length; i += c) rows.push(items.slice(i, i + c));
  return rows;
};

const teclado2 = items => {
  const rows = [];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  return { inline_keyboard: rows };
};

const htmlToPlainWithUrls = t => toUtf8Safe(t)
  .replace(/<a\s+href="([^"]+)"[^>]*>([^<]*)<\/a>/gi, '$2 ($1)')
  .replace(/<[^>]*>/g, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim() || '(sin texto)';

const ZONAS = [
  { id: 'America/Havana', label: '🇨🇺 La Habana' },
  { id: 'America/Mexico_City', label: '🇲🇽 México' },
  { id: 'America/Bogota', label: '🇨🇴 Bogotá' },
  { id: 'America/New_York', label: '🇺🇸 Nueva York' },
  { id: 'America/Los_Angeles', label: '🇺🇸 Los Ángeles' },
  { id: 'Europe/Madrid', label: '🇪🇸 Madrid' },
  { id: 'UTC', label: '🌍 UTC' }
];

const getUserTz = userId => ajuste('tz:' + userId) || TZ_BOT;
const setUserTz = (userId, tz) => setAjuste('tz:' + userId, tz);

function getParts(date, tz) {
  return Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date).map(x => [x.type, x.value])
  );
}

function getOffsetMinutes(tz, date = new Date()) {
  const p = getParts(date, tz);
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return (asUTC - date.getTime()) / 60000;
}

function convertirHora(horario, targetTz) {
  const [hh, mm] = horario.split(':').map(Number);
  const now = new Date();
  const p = getParts(now, TZ_BOT);
  const localAsUTC = Date.UTC(+p.year, +p.month - 1, +p.day, hh, mm);
  const offBot = getOffsetMinutes(TZ_BOT, now);
  const utc = localAsUTC - offBot * 60000;
  const out = getParts(new Date(utc), targetTz);
  return `${out.hour}:${out.minute}`;
}

async function apiCall(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      const s = e.parameters?.retry_after;
      if (!s || i >= 2) throw e;
      await pausa(s * 1000);
    }
  }
}

async function enviarMediaBotonera(botApi, chatId, foto, opts = {}) {
  if (foto.startsWith('gif:')) return botApi.sendAnimation(chatId, foto.slice(4), opts);
  if (foto.startsWith('vid:')) return botApi.sendVideo(chatId, foto.slice(4), opts);
  return botApi.sendPhoto(chatId, foto, opts);
}

async function enviarBotonera(bot, chatId, b, r) {
  const hasPhoto = !!b.foto;
  const texto = r.texto || '';
  const teclado = r.teclado;
  const ids = [];

  if (hasPhoto && texto.length > 0 && texto.length <= 1024) {
    try {
      const opts = { parse_mode: 'HTML', caption: texto };
      if (teclado) opts.reply_markup = teclado;
      const m = await apiCall(() => enviarMediaBotonera(bot.api, chatId, b.foto, opts));
      return [m.message_id];
    } catch (e) { guardarError('cap-html', e.message); }
    try {
      const plain = htmlToPlainWithUrls(texto);
      const opts = { caption: plain };
      if (teclado) opts.reply_markup = teclado;
      const m = await apiCall(() => enviarMediaBotonera(bot.api, chatId, b.foto, opts));
      return [m.message_id];
    } catch (e) { guardarError('cap-plain', e.message); }
  }

  if (hasPhoto) {
    try {
      const m = await apiCall(() => enviarMediaBotonera(bot.api, chatId, b.foto));
      ids.push(m.message_id);
    } catch (e) { guardarError('foto', e.message); }
  }

  const baseOpts = {};
  if (teclado) baseOpts.reply_markup = teclado;

  try {
    const m = await apiCall(() => bot.api.sendMessage(chatId, texto, { parse_mode: 'HTML', ...baseOpts }));
    ids.push(m.message_id);
    return ids;
  } catch (e) { guardarError('text-html', e.message); }

  try {
    const plain = htmlToPlainWithUrls(texto);
    const m = await apiCall(() => bot.api.sendMessage(chatId, plain, baseOpts));
    ids.push(m.message_id);
    return ids;
  } catch (e) {
    guardarError('text-plain', e.message);
    throw e;
  }
}

function prepararBotonera(b, botName, mainName) {
  const fix = s => {
    let t = String(s || '');
    if (mainName && t.startsWith(mainName)) t = '{bot}' + t.slice(mainName.length);
    return t.replace(/\{bot\}/g, botName);
  };
  return { ...b, titulo: fix(b.titulo), descripcion: fix(b.descripcion), extras: fix(b.extras) };
}

async function publicar(bot, b, meta) {
  const botName = meta.isClone ? (meta.cloneName || 'BoostGram') : mainBotName();
  const bFixed = prepararBotonera(b, botName, mainBotName());
  const r = render(bFixed, false, { addGlobalExtras: meta.isClone || ajuste('global_en_main') === '1' });
  if (!r.total) return 'sin canales';

  const prueba = ajuste('prueba') === '1';
  if (prueba && !TEST_CHANNEL_ID) return 'falta TEST_CHANNEL_ID';

  let destinos;
  if (prueba) {
    destinos = [{ id: Number(TEST_CHANNEL_ID) }];
  } else {
    destinos = visibles(b.id).filter(c => !c.bot_username || c.bot_username === bot.botInfo.username);
  }

  if (!prueba && (b.formato || 'botones') === 'mensaje' && !destinos.length) {
    destinos = all(
      `SELECT * FROM canales WHERE categoria=? AND estado='aprobado'
         AND plazo IS NULL AND (sancion IS NULL OR sancion<=?) AND pausado=0`,
      b.categoria, Date.now()
    ).filter(c => !c.bot_username || c.bot_username === bot.botInfo.username);
  }

  if (!destinos.length) return 'sin canales';

  const pubRes = run(
    'INSERT INTO publicaciones(botonera_id, bot_tipo, bot_username, fecha) VALUES(?,?,?,?)',
    b.id, meta.isClone ? 'clone' : 'main', bot.botInfo.username, Date.now()
  );
  const pubId = pubRes.lastInsertRowid;

  let enviados = 0;
  for (const c of destinos) {
    try {
      const ids = await enviarBotonera(bot, c.id, bFixed, r);
      const borrar = b.autoborrar ? Date.now() + (b.horas ?? 10) * HORA : null;
      for (const id of ids) {
        run('INSERT OR REPLACE INTO mensajes(canal, msg, borrar, pub_id) VALUES(?,?,?,?)', c.id, id, borrar, pubId);
      }
      if (b.fijar && ids.length) await bot.api.pinChatMessage(c.id, ids[ids.length - 1]).catch(() => {});
      run('UPDATE publicaciones SET enviados=enviados+1 WHERE id=?', pubId);
      run('UPDATE canales SET veces_publicado=COALESCE(veces_publicado,0)+1 WHERE id=?', c.id);

      if (userbotActivo() && ids.length) {
        try {
          const vistas = await obtenerVistas(c.id, ids);
          if (vistas > 0) run('UPDATE publicaciones SET vistas=vistas+? WHERE id=?', vistas, pubId);
        } catch {}
      }
      enviados++;
    } catch (e) {
      guardarError('publicar:' + c.id, e.message);
      run('UPDATE publicaciones SET fallidos=fallidos+1 WHERE id=?', pubId);
      if (!prueba) await revisar(bot, c);
    }
    await pausa(100);
  }
  return `${enviados}/${destinos.length} canales`;
}

function faltantes(m) {
  if (m.status !== 'administrator') return ['ser administrador'];
  return [
    !m.can_post_messages && 'publicar mensajes',
    !m.can_delete_messages && 'eliminar mensajes',
    !m.can_invite_users && 'invitar mediante enlace'
  ].filter(Boolean);
}

async function problema(bot, c, motivo) {
  if (c.plazo) return;
  run('UPDATE canales SET plazo=? WHERE id=?', Date.now() + 24 * HORA, c.id);
  const ok = await bot.api.sendMessage(
    c.dueno,
    `⚠️ Problema en "${esc(c.titulo)}": ${motivo}.\nTienes 24 horas para corregirlo o se retirará de BoostGram.`,
    { parse_mode: 'HTML' }
  ).then(() => true, () => false);
  if (!ok) {
    for (const a of ADMINS) {
      await bot.api.sendMessage(a, `No pude avisar al dueño de "${esc(c.titulo)}" (${motivo}).`, { parse_mode: 'HTML' }).catch(() => {});
    }
  }
}

async function revisar(bot, c) {
  try {
    const m = await apiCall(() => bot.api.getChatMember(c.id, bot.botInfo.id));
    const f = faltantes(m);
    if (f.length) {
      if (c.bot_username && c.bot_username !== bot.botInfo.username) return;
      return await problema(bot, c, 'faltan permisos: ' + f.join(', '));
    }

    const chat = await apiCall(() => bot.api.getChat(c.id));
    const link = chat.username
      ? `https://t.me/${chat.username}`
      : c.link?.includes('/+')
        ? c.link
        : (await apiCall(() => bot.api.createChatInviteLink(c.id))).invite_link;

    const subs = await apiCall(() => bot.api.getChatMemberCount(c.id));
    const foto = chat.photo?.big_file_id || chat.photo?.small_file_id || c.foto || null;

    if (c.plazo) {
      await bot.api.sendMessage(c.dueno, `✅ "${esc(c.titulo)}" vuelve a estar activo.`, { parse_mode: 'HTML' }).catch(() => {});
      asignar(c.id);
    }

    run('UPDATE canales SET titulo=?, link=?, subs=?, foto=?, plazo=NULL, creado=COALESCE(creado, ?) WHERE id=?',
      chat.title, link, subs, foto, Date.now(), c.id);
  } catch (e) {
    guardarError('revisar:' + c.id, e.message);
    if (e.error_code === 403 || /chat not found/i.test(e.description ?? '')) {
      await problema(bot, c, 'el bot fue eliminado o no tiene acceso');
    }
  }
}

async function retirar(bot, c) {
  for (const m of all('SELECT msg FROM mensajes WHERE canal=?', c.id)) {
    await bot.api.deleteMessage(c.id, m.msg).catch(() => {});
  }
  run('DELETE FROM mensajes WHERE canal=?', c.id);
  run('DELETE FROM canales WHERE id=?', c.id);
  await bot.api.leaveChat(c.id).catch(() => {});
  await bot.api.sendMessage(c.dueno, `❌ "${esc(c.titulo)}" fue retirado de BoostGram.`, { parse_mode: 'HTML' }).catch(() => {});
}

async function borrarVencidos(bot) {
  for (const m of all('SELECT * FROM mensajes WHERE borrar IS NOT NULL AND borrar<=?', Date.now())) {
    const pubId = m.pub_id;
    try {
      await apiCall(() => bot.api.deleteMessage(m.canal, m.msg));
      if (pubId) run('UPDATE publicaciones SET borrados_ok=borrados_ok+1 WHERE id=?', pubId);
    } catch (e) {
      const desc = e.description ?? '';
      if (e.error_code === 400 && /not found|can't be deleted/i.test(desc)) {
        run('UPDATE canales SET borrados=borrados+1 WHERE id=?', m.canal);
        if (pubId) run('UPDATE publicaciones SET borrados_manual=borrados_manual+1 WHERE id=?', pubId);
        const c = get('SELECT * FROM canales WHERE id=?', m.canal);
        if (c && c.borrados >= 4) {
          run('UPDATE canales SET borrados=0, sancion=? WHERE id=?', Date.now() + 72 * HORA, c.id);
          await bot.api.sendMessage(c.dueno, `🚫 "${esc(c.titulo)}" queda sancionado 3 días por borrar publicaciones.`, { parse_mode: 'HTML' }).catch(() => {});
        }
      }
    }
    run('DELETE FROM mensajes WHERE canal=? AND msg=?', m.canal, m.msg);

    if (pubId) {
      const rest = get('SELECT COUNT(*) AS n FROM mensajes WHERE pub_id=?', pubId).n;
      if (rest === 0) {
        const pub = get('SELECT * FROM publicaciones WHERE id=? AND finalizado=0', pubId);
        if (pub) {
          run('UPDATE publicaciones SET finalizado=1 WHERE id=?', pub.id);
          if (ajuste('informes') !== '0') {
            const b = get('SELECT * FROM botoneras WHERE id=?', pub.botonera_id);
            const txt = `📊 <b>Informe de publicación</b>\n\n🎛 Botonera: ${esc(b?.titulo || '—')} (#${pub.botonera_id})\n🤖 Bot: @${pub.bot_username} (${pub.bot_tipo})\n📅 Fecha: ${new Date(pub.fecha).toLocaleString('es-ES')}\n📨 Enviados: ${pub.enviados}\n⚠️ Fallidos: ${pub.fallidos}\n🗑️ Borrados ok: ${pub.borrados_ok}\n✋ Borrados manuales: ${pub.borrados_manual}\n👁️ Vistas: ${pub.vistas || '—'}`;
            for (const a of ADMINS) await bot.api.sendMessage(a, txt, { parse_mode: 'HTML' }).catch(() => {});
          }
        }
      }
    }
  }
}

function darCreditosCanal(canalId) {
  const c = get('SELECT * FROM canales WHERE id=?', canalId);
  if (!c || c.creditos_dados) return;
  run('UPDATE canales SET creditos_dados=1 WHERE id=?', c.id);
  addCreditos(c.dueno, 5);
}

const ETIQUETAS_CAMPO = {
  titulo: '📝 Título',
  descripcion: '📄 Descripción',
  horarios: '🕒 Horarios',
  dias: '📅 Días',
  horas: '⏳ Duración (horas)',
  formato: '🔘 Formato',
  columnas: '🔢 Columnas',
  foto: '🖼️ Foto/GIF/Video',
  extras: '➕ Botones extra',
  fijar: '📌 Fijar',
  autoborrar: '🗑️ Auto-borrar',
  activa: '✅ Activa',
  min_subs: '📉 Mín. suscriptores',
  max_subs: '📈 Máx. suscriptores',
  categoria: '🏷️ Categoría',
  extras_pos: '📍 Posición extras',
  emojis_texto: '😀 Emojis (texto)'
};

const CAMPOS = {
  titulo: null,
  descripcion: null,
  horarios: /^([01]\d|2[0-3]):[0-5]\d(,([01]\d|2[0-3]):[0-5]\d)*$/,
  dias: /^[1-7]+$/,
  horas: /^([1-9]|[1-3]\d|4[0-7])$/,
  formato: /^(texto|botones|mensaje)$/,
  columnas: /^(1|2|intercalar)$/,
  foto: null,
  extras: null,
  fijar: /^[01]$/,
  autoborrar: /^[01]$/,
  activa: /^[01]$/,
  min_subs: /^\d+$/,
  max_subs: /^\d+$/,
  categoria: /^(publico|adultos)$/,
  extras_pos: /^(start|middle|end)$/,
  emojis_texto: null
};

const CAMPOS_OPCIONES = {
  formato: [['botones', '🔘 Botones inline'], ['texto', '📝 Texto'], ['mensaje', '📨 Mensaje']],
  categoria: [['publico', '🌐 Público'], ['adultos', '🔞 +18']],
  columnas: [['1', '1️⃣ Una columna'], ['2', '2️⃣ Dos columnas'], ['intercalar', '🔀 Intercalar (1 y 2)']],
  extras_pos: [['start', '⬆️ Principio'], ['middle', '⏺️ Medio'], ['end', '⬇️ Final']]
};

const DIAS_NOMBRES = { 1: 'Lun', 2: 'Mar', 3: 'Mié', 4: 'Jue', 5: 'Vie', 6: 'Sáb', 7: 'Dom' };

const GUIA_HTML = `<b>📖 Guía de formato HTML</b>

Etiquetas permitidas:
• <code>&lt;b&gt;negrita&lt;/b&gt;</code>
• <code>&lt;i&gt;cursiva&lt;/i&gt;</code>
• <code>&lt;u&gt;subrayado&lt;/u&gt;</code>
• <code>&lt;s&gt;tachado&lt;/s&gt;</code>
• <code>&lt;code&gt;texto&lt;/code&gt;</code>
• <code>&lt;a href="https://t.me/canal"&gt;enlace&lt;/a&gt;</code>
• <code>&lt;blockquote&gt;cita&lt;/blockquote&gt;</code>

Variables: {usuarios}, {canales}, {botoneras}, {suscriptores}, {bot}`;

function setupBot(bot, meta) {
  const isAdminFor = id => esSuper(id) || (meta.isClone && id === meta.ownerId);
  const botDisplayName = () => meta.isClone ? (meta.cloneName || 'BoostGram') : mainBotName();
  const esperando = new Map();

  const avisar = (id, t, extra = {}) =>
    bot.api.sendMessage(id, t, { parse_mode: 'HTML', ...extra }).then(() => true, () => false);

  const editar = async (ctx, texto, teclado) => {
    const safe = sanitizeTelegramHtml(texto);
    const msg = ctx.callbackQuery?.message;
    const hasMedia = msg && (msg.photo || msg.animation || msg.video);
    try {
      if (hasMedia) await ctx.editMessageCaption(safe, { parse_mode: 'HTML', reply_markup: teclado });
      else await ctx.editMessageText(safe, { parse_mode: 'HTML', reply_markup: teclado });
    } catch {
      await ctx.reply(safe, { parse_mode: 'HTML', reply_markup: teclado });
    }
  };

  const editarMsg = async (chatId, msgId, texto, teclado) => {
    const safe = sanitizeTelegramHtml(texto);
    if (!msgId) return bot.api.sendMessage(chatId, safe, { parse_mode: 'HTML', reply_markup: teclado });
    try {
      await bot.api.editMessageText(chatId, msgId, safe, { parse_mode: 'HTML', reply_markup: teclado });
    } catch {
      await bot.api.sendMessage(chatId, safe, { parse_mode: 'HTML', reply_markup: teclado });
    }
  };

  const textoBienvenidaActual = () => {
    const key = meta.isClone && meta.cloneId ? 'clone_welcome:' + meta.cloneId : (meta.isClone ? 'bienvenida_clones' : 'bienvenida_texto');
    const custom = ajuste(key);
    const fallback = meta.isClone
      ? `🟢 <b>${esc(botDisplayName())}</b>\n\n📣 Promoción cruzada de canales.\nEntra en <b>📋 Mis canales</b> para agregar tu canal.`
      : `🟢 <b>BoostGram</b>\n\n📣 Promoción cruzada de canales.\nEntra en <b>📋 Mis canales</b> para agregar tu canal.`;
    let txt = custom || fallback;
    if (meta.isClone) txt += `\n\n🤖 <i>Creado con @${esc(mainBotUser())}</i>`;
    return txt;
  };

  const getWelcomeBtns = () => {
    try {
      const arr = JSON.parse(ajuste('bienvenida_botones') || '[]');
      return Array.isArray(arr) ? arr.filter(x => x && x.text && x.url) : [];
    } catch { return []; }
  };

  const userItems = adm => {
    const items = [
      { text: '📋 Mis canales', callback_data: 'u:my' },
      { text: '💎 Créditos', callback_data: 'u:credits' },
      { text: '🤖 Otros Bots', callback_data: 'u:bots' },
      { text: '📊 Estadísticas', callback_data: 'u:stats' },
      { text: '⚙️ Ajustes', callback_data: 'u:settings' },
      { text: 'ℹ️ Ayuda', callback_data: 'u:help' }
    ];
    if (!meta.isClone) items.splice(2, 0, { text: '🧬 Mis Clones', callback_data: 'u:clones' });
    if (adm) items.push({ text: '🛠 Panel Admin', callback_data: 'a:home' });
    return items;
  };

  const userKb = (adm = false, extras = []) => {
    const rows = [];
    if (/^https:\/\//i.test(DIRECTORIO_URL)) {
      rows.push([
        { text: '📱 Directorio', web_app: { url: DIRECTORIO_URL } },
        { text: '🌐 Abrir web', url: DIRECTORIO_URL }
      ]);
    }
    const extraBtns = extras.map(e => ({ text: e.text, url: e.url }));
    rows.push(...agruparInline(extraBtns, 2));
    rows.push(...teclado2(userItems(adm)).inline_keyboard);
    return { inline_keyboard: rows };
  };

  async function enviarBienvenida(chatId, adm = false) {
    const texto = sanitizeTelegramHtml(textoBienvenidaActual());
    const tipo = ajuste('bienvenida_media_tipo');
    const media = ajuste('bienvenida_media_id');
    const kb = userKb(adm, getWelcomeBtns());

    if (media && (tipo === 'photo' || tipo === 'animation' || tipo === 'video')) {
      if (texto.length <= 1024) {
        const opts = { caption: texto, parse_mode: 'HTML', reply_markup: kb };
        try {
          if (tipo === 'photo') return await bot.api.sendPhoto(chatId, media, opts);
          if (tipo === 'animation') return await bot.api.sendAnimation(chatId, media, opts);
          return await bot.api.sendVideo(chatId, media, opts);
        } catch (e) { guardarError('welcome-media', e.message); }
      } else {
        if (tipo === 'photo') await bot.api.sendPhoto(chatId, media).catch(() => {});
        else if (tipo === 'animation') await bot.api.sendAnimation(chatId, media).catch(() => {});
        else await bot.api.sendVideo(chatId, media).catch(() => {});
      }
    }
    return bot.api.sendMessage(chatId, texto, { parse_mode: 'HTML', reply_markup: kb });
  }

  const displayTitle = t => {
    let s = String(t || '');
    const mn = mainBotName();
    if (mn && s.startsWith(mn)) s = '{bot}' + s.slice(mn.length);
    return s.replace(/\{bot\}/g, botDisplayName());
  };

  const boardTexto = b => `🎛 <b>${esc(displayTitle(b.titulo))}</b> (#${b.id})
🏷️ Categoría: ${b.categoria}
🕒 Horarios: ${b.horarios}
📅 Días: ${b.dias}
⏳ Duración: ${b.horas} h
🔘 Formato: ${b.formato || 'botones'} · 🔢 Columnas: ${b.columnas}
🖼️ Foto: ${b.foto ? 'sí' : 'no'} · ➕ Extras: ${b.extras ? 'sí' : 'no'}
📌 Fijar: ${b.fijar ? 'sí' : 'no'} · 🗑️ Auto-borrar: ${b.autoborrar ? 'sí' : 'no'}
✅ Activa: ${b.activa ? 'sí' : 'no'}
📉📈 Mín/Máx subs: ${b.min_subs}/${b.max_subs}
😀 Emojis texto: ${b.emojis_texto ? esc(b.emojis_texto) : 'no'}
👥 Canales visibles: ${visibles(b.id).length}/${MAX_CANALES}`;

  const kbBoard = id => teclado2([
    { text: '👁 Vista previa', callback_data: `a:b:${id}:view` },
    { text: '📩 Publicar', callback_data: `a:b:${id}:pub` },
    { text: '✏️ Editar', callback_data: `a:b:${id}:edit` },
    { text: '🔍 Diagnóstico', callback_data: `a:b:${id}:diag` },
    { text: '🗑 Eliminar', callback_data: `a:b:${id}:del` },
    { text: '🔙 Botoneras', callback_data: 'a:boards' }
  ]);

  const kbEdit = id => {
    const items = Object.keys(CAMPOS)
      .filter(c => c !== 'extras_pos')
      .map(c => ({ text: ETIQUETAS_CAMPO[c] || c, callback_data: `a:b:${id}:f:${c}` }));
    items.push({ text: '🔙 Volver a la ficha', callback_data: `a:b:${id}` });
    return teclado2(items);
  };

  const kbUserChannel = c => {
    const items = [];
    if (c.estado === 'aprobado') {
      items.push({
        text: c.pausado ? '▶️ Reanudar' : '⏸ Pausar',
        callback_data: `u:c:${c.id}:${c.pausado ? 'resume' : 'pause'}`
      });
      items.push({ text: '⭐ Destacar', callback_data: `u:destacar:${c.id}` });
    }
    items.push({ text: '🗑 Eliminar', callback_data: `u:c:${c.id}:delask` });
    items.push({ text: '🔙 Mis canales', callback_data: 'u:my' });
    return teclado2(items);
  };

  const enviarBoard = async (ctx, id, edit = false) => {
    const b = get('SELECT * FROM botoneras WHERE id=?', id);
    if (!b) return ctx.reply('❌ Botonera no encontrada');
    if (edit) return editar(ctx, boardTexto(b), kbBoard(id));
    return ctx.reply(boardTexto(b), { parse_mode: 'HTML', reply_markup: kbBoard(id) });
  };

  const mostrarEdicion = async (ctx, boardId, prefijo = '') => {
    const b = get('SELECT * FROM botoneras WHERE id=?', boardId);
    if (!b) return ctx.reply('❌ Botonera no encontrada');
    const txt = `${prefijo ? prefijo + '\n\n' : ''}✏️ <b>Editar #${boardId}: ${esc(displayTitle(b.titulo))}</b>\nElige campo a modificar (o /cancelar):`;
    if (ctx.callbackQuery) return editar(ctx, txt, kbEdit(boardId));
    return ctx.reply(txt, { parse_mode: 'HTML', reply_markup: kbEdit(boardId) });
  };

  const mostrarDias = async (ctx, boardId, prefijo = '') => {
    const b = get('SELECT * FROM botoneras WHERE id=?', boardId);
    if (!b) return ctx.reply('❌ Botonera no encontrada');
    const items = [];
    for (let i = 1; i <= 7; i++) {
      const on = b.dias.includes(String(i));
      items.push({ text: `${on ? '✅' : '⬜️'} ${DIAS_NOMBRES[i]}`, callback_data: `a:b:${boardId}:day:${i}` });
    }
    items.push({ text: '✅ Todos', callback_data: `a:b:${boardId}:daysall` });
    items.push({ text: '🔙 Volver a edición', callback_data: `a:b:${boardId}:edit` });
    return editar(ctx, `${prefijo ? prefijo + '\n\n' : ''}📅 <b>Días de envío</b> (#${boardId})\nActual: <code>${b.dias}</code>`, teclado2(items));
  };

  const kbOpciones = (boardId, campo) => {
    const b = get('SELECT * FROM botoneras WHERE id=?', boardId);
    const opts = CAMPOS_OPCIONES[campo] || [];
    const items = opts.map(([val, label]) => ({
      text: `${String(b?.[campo]) === val ? '✅ ' : ''}${label}`,
      callback_data: `a:b:${boardId}:set:${campo}:${val}`
    }));
    items.push({ text: '🔙 Volver a edición', callback_data: `a:b:${boardId}:edit` });
    return teclado2(items);
  };

  const mostrarOpciones = async (ctx, boardId, campo, prefijo = '') => {
    const b = get('SELECT * FROM botoneras WHERE id=?', boardId);
    if (!b) return ctx.reply('❌ Botonera no encontrada');
    return editar(ctx, `${prefijo ? prefijo + '\n\n' : ''}⚙️ <b>${ETIQUETAS_CAMPO[campo]}</b> (#${boardId})\nActual: <code>${b[campo]}</code>\n\nElige una opción:`, kbOpciones(boardId, campo));
  };

  function ayudaCampo(campo) {
    switch (campo) {
      case 'titulo': return '📝 Título del mensaje. HTML permitido. Usa {bot} para el nombre del bot.';
      case 'descripcion': return '📄 Texto debajo del título. HTML y variables {usuarios},{canales},{botoneras},{suscriptores},{bot}.';
      case 'horarios': return '🕒 Horas HH:MM separadas por coma. Ej: 10:08,22:08';
      case 'dias': return '📅 Usa botones (1=Lun...7=Dom).';
      case 'horas': return '⏳ Duración en horas (1-47).';
      case 'formato': return '🔘 botones (inline), texto (enlaces) o mensaje (solo texto+extras).';
      case 'columnas': return '🔢 1, 2 o intercalar.';
      case 'foto': return '🖼️ Envía/reenvía foto, GIF o video. Usa - para quitarla.';
      case 'extras': return `➕ Botones extra:\n• Uno por fila: Texto | URL\n• Varios en fila: Texto1 | URL1 - Texto2 | URL2\nMáx ${MAX_EXTRAS_INLINE} en inline. Usa - para vaciar.`;
      case 'fijar': return '📌 1 para fijar, 0 no.';
      case 'autoborrar': return '🗑️ 1 auto-borrar, 0 no.';
      case 'activa': return '✅ 1 activa, 0 inactiva.';
      case 'min_subs': return '📉 Mínimo de subs (0 sin mínimo).';
      case 'max_subs': return '📈 Máximo de subs (0 sin máximo).';
      case 'categoria': return '🏷️ publico o adultos.';
      case 'extras_pos': return '📍 start, middle o end (solo botones inline).';
      case 'emojis_texto': return '😀 Emojis para canales en formato texto. Ej: 🔥,⭐,💎. Usa - para vaciar.';
      default: return 'Envía el nuevo valor.';
    }
  }

  const extraerMedia = msg => {
    if (msg.photo?.length) {
      const p = msg.photo[msg.photo.length - 1];
      return { tipo: 'photo', id: p.file_id, botonera: p.file_id };
    }
    if (msg.animation) return { tipo: 'animation', id: msg.animation.file_id, botonera: `gif:${msg.animation.file_id}` };
    if (msg.video) return { tipo: 'video', id: msg.video.file_id, botonera: `vid:${msg.video.file_id}` };
    if (msg.video_note) return { tipo: 'video', id: msg.video_note.file_id, botonera: `vid:${msg.video_note.file_id}` };
    if (msg.document && /^image\//.test(msg.document.mime_type ?? '')) {
      return { tipo: 'photo', id: msg.document.file_id, botonera: msg.document.file_id };
    }
    return null;
  };

  // ===== CALLBACKS USUARIO =====
  bot.callbackQuery(/^u:(.+)$/, async ctx => {
    esperando.delete(ctx.from.id);
    const parts = ctx.match[1].split(':');
    const accion = parts[0];
    await ctx.answerCallbackQuery().catch(() => {});

    if (accion === 'home') {
      return editar(ctx, textoBienvenidaActual(), userKb(isAdminFor(ctx.from.id), getWelcomeBtns()));
    }

    if (accion === 'add' || accion === 'addinfo') {
      const url = `https://t.me/${bot.botInfo.username}?startchannel=fase`;
      return editar(
        ctx,
        `➕ <b>Agregar canal</b>\n\nEl bot debe ser administrador con:\n• Publicar mensajes\n• Eliminar mensajes\n• Invitar usuarios mediante enlace`,
        teclado2([
          { text: '➕ Seleccionar canal', url },
          { text: '🔙 Mis canales', callback_data: 'u:my' }
        ])
      );
    }

    if (accion === 'help') {
      return editar(
        ctx,
        `🟢 <b>BoostGram — Ayuda</b>\n\n📌 Registra canales y los promociona en botoneras.\n➕ Entra en 📋 Mis canales para agregar uno.\n💎 Gana créditos invitando amigos (+2) o al aprobar canal (+5) y destaca canales ⭐.\n🌐 Directorio: ${esc(DIRECTORIO_URL)}\n🤖 Otros Bots: pulsa para ver clones activos.\n⚙️ Ajustes: zona horaria, informes y userbot.`,
        teclado2([{ text: '🔙 Volver', callback_data: 'u:home' }])
      );
    }

    if (accion === 'credits') {
      const u = asegurarUsuario(ctx.from.id, ctx.from.username);
      const refLink = `https://t.me/${bot.botInfo.username}?start=ref_${ctx.from.id}`;
      return editar(
        ctx,
        `💎 <b>Tus créditos: ${u.creditos}</b>\n\nGana créditos:\n• +2 por amigo con tu enlace.\n• +5 por canal aprobado.\n\n🔗 <b>Tu enlace:</b>\n<code>${esc(refLink)}</code>`,
        teclado2([
          { text: '🔗 Compartir', url: `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent('Únete a BoostGram')}` },
          { text: '🔙 Volver', callback_data: 'u:home' }
        ])
      );
    }

    if (accion === 'bots') {
      const clones = all('SELECT * FROM clones WHERE activo=1 ORDER BY id DESC').filter(c => c.username && (!meta.cloneId || c.id !== meta.cloneId));
      const items = [];
      if (meta.isClone) {
        items.push({ text: `🤖 @${mainBotUser()} (principal)`, url: `https://t.me/${mainBotUser()}` });
      }
      for (const c of clones) {
        items.push({ text: `🤖 @${c.username}`, url: `https://t.me/${c.username}` });
      }
      if (!items.length) {
        return editar(ctx, '🤖 No hay otros bots activos por ahora.', teclado2([{ text: '🔙 Volver', callback_data: 'u:home' }]));
      }
      items.push({ text: '🔙 Volver', callback_data: 'u:home' });
      return editar(ctx, '🤖 <b>Otros Bots activos</b>\nToca uno para abrirlo:', teclado2(items));
    }

    if (accion === 'clones') {
      if (meta.isClone) return ctx.answerCallbackQuery('Solo en el bot principal', { show_alert: true });
      const clones = all('SELECT * FROM clones WHERE dueno=? ORDER BY id DESC', ctx.from.id);
      const items = clones.map(c => ({
        text: `${c.activo ? '🟢' : '🔴'} @${c.username || 'clone'}`,
        callback_data: `u:clone:${c.id}`
      }));
      if (clones.length < 2) items.push({ text: '➕ Crear clon', callback_data: 'u:clone:new' });
      else items.push({ text: '🚫 Límite 2 alcanzado', callback_data: 'u:clones' });
      items.push({ text: '🔙 Volver', callback_data: 'u:home' });
      return editar(ctx, `🧬 <b>Mis Clones</b> (${clones.length}/2)\n\nCada clon es un bot propio con directorio compartido.`, teclado2(items));
    }

    if (accion === 'clone') {
      if (meta.isClone) return ctx.answerCallbackQuery('Solo en el bot principal', { show_alert: true });
      const sub = parts[1];
      if (sub === 'new') {
        const count = get('SELECT COUNT(*) AS n FROM clones WHERE dueno=?', ctx.from.id).n;
        if (count >= 2) return editar(ctx, '🚫 Ya tienes 2 clones (límite).', teclado2([{ text: '🔙 Volver', callback_data: 'u:clones' }]));
        esperando.set(ctx.from.id, { tipo: 'clone_token', promptMsgId: ctx.callbackQuery.message?.message_id });
        return editar(ctx, `➕ <b>Crear clon</b>\n\n1. Crea un bot en @BotFather y copia su token.\n2. Envíame el token aquí.\n\n⚠️ El superadmin podrá mostrar botones globales en sus botoneras. Directorio compartido con @${esc(mainBotUser())}.`, teclado2([{ text: '🔙 Volver', callback_data: 'u:clones' }]));
      }
      const cloneId = Number(sub);
      const c = get('SELECT * FROM clones WHERE id=? AND dueno=?', cloneId, ctx.from.id);
      if (!c) return ctx.answerCallbackQuery('No es tu clon');
      return editar(
        ctx,
        `🧬 <b>Clon @${c.username || '—'}</b>\nEstado: ${c.activo ? '🟢 activo' : '🔴 inactivo'}\nCreado: ${new Date(c.creado).toLocaleString('es-ES')}`,
        teclado2([
          { text: c.activo ? '⏸ Pausar' : '▶️ Activar', callback_data: `u:clonetoggle:${c.id}` },
          { text: '🗑 Eliminar clon', callback_data: `u:clonedel:${c.id}` },
          { text: '🔙 Mis clones', callback_data: 'u:clones' }
        ])
      );
    }

    if (accion === 'clonedel') {
      const cloneId = Number(parts[1]);
      const c = get('SELECT * FROM clones WHERE id=? AND dueno=?', cloneId, ctx.from.id);
      if (!c) return;
      return editar(
        ctx,
        `🗑️ ¿Eliminar el clon @${c.username || '—'}?\n\nSe detendrá el bot clon y podrás crear otro (cupo ${get('SELECT COUNT(*) AS n FROM clones WHERE dueno=?', ctx.from.id).n}/2 → ${Math.max(0, get('SELECT COUNT(*) AS n FROM clones WHERE dueno=?', ctx.from.id).n - 1)}/2).`,
        teclado2([
          { text: '✅ Sí, eliminar', callback_data: `u:clonedelyes:${cloneId}` },
          { text: '❌ Cancelar', callback_data: `u:clone:${cloneId}` }
        ])
      );
    }

    if (accion === 'clonedelyes') {
      const cloneId = Number(parts[1]);
      const c = get('SELECT * FROM clones WHERE id=? AND dueno=?', cloneId, ctx.from.id);
      if (!c) return;
      const token = decryptToken(c.token_cifrado);
      if (token) {
        const h = hashToken(token);
        const inst = runningBots.get(h);
        if (inst && inst !== mainBot) {
          try { await inst.stop(); } catch {}
          runningBots.delete(h);
        }
      }
      run('DELETE FROM clones WHERE id=? AND dueno=?', cloneId, ctx.from.id);
      return editar(ctx, `🗑️ Clon @${c.username || '—'} eliminado. Ya puedes crear otro desde Mis Clones.`, teclado2([{ text: '🔙 Mis clones', callback_data: 'u:clones' }]));
    }

    if (accion === 'clonetoggle') {
      const cloneId = Number(parts[1]);
      const c = get('SELECT * FROM clones WHERE id=? AND dueno=?', cloneId, ctx.from.id);
      if (!c) return;
      const nuevo = c.activo ? 0 : 1;
      run('UPDATE clones SET activo=? WHERE id=?', nuevo, cloneId);
      if (nuevo === 0) {
        const token = decryptToken(c.token_cifrado);
        if (token) {
          const h = hashToken(token);
          const inst = runningBots.get(h);
          if (inst && inst !== mainBot) {
            try { await inst.stop(); } catch {}
            runningBots.delete(h);
          }
        }
      } else {
        await startCloneBot({ ...c, activo: 1 });
      }
      return editar(ctx, `🧬 Clon @${c.username || '—'}: ${nuevo ? '🟢 activado' : '🔴 pausado'}.`, teclado2([{ text: '🔙 Mis clones', callback_data: 'u:clones' }]));
    }

    if (accion === 'tz') {
      const cur = getUserTz(ctx.from.id);
      const items = ZONAS.map((z, i) => ({
        text: `${z.id === cur ? '✅ ' : ''}${z.label}`,
        callback_data: `u:tzset:${i}`
      }));
      items.push({ text: '🔙 Volver', callback_data: 'u:home' });
      return editar(ctx, `🌍 <b>Zona horaria</b>\nActual: <code>${cur}</code>`, teclado2(items));
    }

    if (accion === 'tzset') {
      const idx = Number(parts[1]);
      const z = ZONAS[idx];
      if (!z) return;
      setUserTz(ctx.from.id, z.id);
      return editar(ctx, `✅ Zona horaria: ${z.label} (<code>${z.id}</code>).`, teclado2([{ text: '🔙 Volver', callback_data: 'u:tz' }]));
    }

    if (accion === 'stats') {
      const total = get('SELECT COUNT(*) AS n FROM canales WHERE dueno=?', ctx.from.id).n;
      const aprob = get("SELECT COUNT(*) AS n FROM canales WHERE dueno=? AND estado='aprobado'", ctx.from.id).n;
      const subs = get("SELECT COALESCE(SUM(subs),0) AS n FROM canales WHERE dueno=? AND estado='aprobado'", ctx.from.id).n;
      const tz = getUserTz(ctx.from.id);
      const u = asegurarUsuario(ctx.from.id, ctx.from.username);
      return editar(ctx, `📊 <b>Tus estadísticas</b>\n\n📢 Canales aprobados: ${aprob} de ${total}\n👥 Suscriptores: ${subs}\n💎 Créditos: ${u.creditos}\n🌍 Zona: <code>${tz}</code>`, teclado2([{ text: '🔙 Volver', callback_data: 'u:home' }]));
    }

    if (accion === 'settings' || accion === 'toggleinf') {
      if (accion === 'toggleinf') {
        const v = ajuste('informes') === '0' ? '1' : '0';
        setAjuste('informes', v);
        await ctx.answerCallbackQuery(`Informes: ${v === '1' ? 'ON' : 'OFF'}`).catch(() => {});
      }
      const inf = ajuste('informes') !== '0';
      const ub = userbotActivo();
      const ubTxt = ub ? '🟢 Conectado' : (userbotConfigurado() ? '🟡 Configurado (sin conexión)' : '🔴 No configurado');
      return editar(
        ctx,
        `⚙️ <b>Ajustes</b>\n\n🌍 Zona horaria: <code>${getUserTz(ctx.from.id)}</code>\n📊 Informes: ${inf ? '🟢 Activados' : '🔴 Desactivados'}\n🤖 Userbot: ${ubTxt}`,
        teclado2([
          { text: '🌍 Zona horaria', callback_data: 'u:tz' },
          { text: `📊 Informes: ${inf ? 'ON' : 'OFF'}`, callback_data: 'u:toggleinf' },
          { text: '🤖 Userbot', callback_data: 'u:userbot' },
          { text: '🔙 Volver', callback_data: 'u:home' }
        ])
      );
    }

    if (accion === 'userbot') {
      if (!esSuper(ctx.from.id)) return ctx.answerCallbackQuery('Solo superadmin configura el userbot.', { show_alert: true });
      const ub = userbotActivo();
      const items = [{ text: '✏️ Configurar', callback_data: 'u:ubcfg' }];
      if (ub) items.push({ text: '🔌 Desconectar', callback_data: 'u:ubdisc' });
      items.push({ text: '🔙 Volver', callback_data: 'u:settings' });
      return editar(ctx, `🤖 <b>Userbot (GramJS)</b>\n\nEstado: ${ub ? '🟢 Conectado' : '🔴 Desconectado'}\n\nNecesitas API_ID, API_HASH y StringSession.`, teclado2(items));
    }

    if (accion === 'ubcfg') {
      if (!esSuper(ctx.from.id)) return;
      esperando.set(ctx.from.id, { tipo: 'ub_cfg', promptMsgId: ctx.callbackQuery.message?.message_id });
      return editar(ctx, '✏️ Envía: <code>API_ID | API_HASH | SESSION</code>\n/cancelar para salir.', teclado2([{ text: '🔙 Volver', callback_data: 'u:settings' }]));
    }

    if (accion === 'ubdisc') {
      if (!esSuper(ctx.from.id)) return;
      setAjuste('ub_enabled', '0');
      try { await cerrarUserbot(); } catch {}
      return editar(ctx, '🔌 Userbot desconectado.', teclado2([{ text: '🔙 Volver', callback_data: 'u:userbot' }]));
    }

    if (accion === 'my') {
      try {
        const chs = all('SELECT * FROM canales WHERE dueno=? ORDER BY estado, id DESC', ctx.from.id);
        if (!chs.length) {
          return editar(ctx, '📋 No tienes canales registrados.\n\nPulsa ➕ Agregar canal para añadir uno.', teclado2([
            { text: '➕ Agregar canal', callback_data: 'u:addinfo' },
            { text: '🔙 Volver', callback_data: 'u:home' }
          ]));
        }
        const items = chs.map(c => {
          const title = truncateSafe(String(c.titulo || 'Canal'), 20);
          const icon = c.estado === 'aprobado' ? '🟢' : c.estado === 'pendiente' ? '🟡' : '⚪️';
          const star = (c.destacado_hasta || 0) > Date.now() ? '⭐' : '';
          return { text: `${icon}${star} ${title}`, callback_data: `u:c:${c.id}` };
        });
        items.push({ text: '➕ Agregar canal', callback_data: 'u:addinfo' });
        items.push({ text: '🔙 Volver', callback_data: 'u:home' });
        return editar(ctx, '📋 <b>Tus canales</b>\nElige uno:', teclado2(items));
      } catch (e) {
        guardarError('u:my', e.message);
        return ctx.reply('❌ Error al cargar tus canales.');
      }
    }

    if (accion === 'destacar') {
      const id = Number(parts[1]);
      const c = get('SELECT * FROM canales WHERE id=? AND dueno=?', id, ctx.from.id);
      if (!c) return ctx.answerCallbackQuery('No es tu canal');
      if (c.estado !== 'aprobado') return ctx.answerCallbackQuery('Solo canales aprobados');
      const u = asegurarUsuario(ctx.from.id, ctx.from.username);
      const activo = (c.destacado_hasta || 0) > Date.now()
        ? `Actualmente destacado hasta: ${new Date(c.destacado_hasta).toLocaleString('es-ES')}`
        : 'Actualmente no está destacado.';
      return editar(
        ctx,
        `⭐ <b>Destacar "${esc(c.titulo)}"</b>\n\n💎 Tus créditos: ${u.creditos}\n${activo}\n\nPrecios:\n• 1 día — 5 💎\n• 3 días — 12 💎\n• 7 días — 25 💎`,
        teclado2([
          { text: '1️⃣ 1 día (5 💎)', callback_data: `u:destacarpay:${id}:1` },
          { text: '3️⃣ 3 días (12 💎)', callback_data: `u:destacarpay:${id}:3` },
          { text: '7️⃣ 7 días (25 💎)', callback_data: `u:destacarpay:${id}:7` },
          { text: '🔙 Volver', callback_data: `u:c:${id}` }
        ])
      );
    }

    if (accion === 'destacarpay') {
      const id = Number(parts[1]);
      const dias = Number(parts[2]);
      const costos = { 1: 5, 3: 12, 7: 25 };
      const costo = costos[dias];
      if (!costo) return;
      const c = get('SELECT * FROM canales WHERE id=? AND dueno=?', id, ctx.from.id);
      if (!c) return ctx.answerCallbackQuery('No es tu canal');
      const u = asegurarUsuario(ctx.from.id, ctx.from.username);
      if (u.creditos < costo) return ctx.answerCallbackQuery(`Te faltan créditos (tienes ${u.creditos}, necesitas ${costo}).`, { show_alert: true });
      addCreditos(ctx.from.id, -costo);
      const base = Math.max(Date.now(), c.destacado_hasta || 0);
      run('UPDATE canales SET destacado_hasta=? WHERE id=?', base + dias * DIA, id);
      await ctx.answerCallbackQuery('✅ Canal destacado').catch(() => {});
      return editar(ctx, `✅ "${esc(c.titulo)}" destacado por ${dias} día(s).\n💎 Créditos restantes: ${u.creditos - costo}`, teclado2([{ text: '🔙 Volver al canal', callback_data: `u:c:${id}` }]));
    }

    if (accion === 'c') {
      const id = Number(parts[1]);
      const sub = parts[2];
      const c = get('SELECT * FROM canales WHERE id=? AND dueno=?', id, ctx.from.id);
      if (!c) return ctx.answerCallbackQuery('No es tu canal');

      if (!sub) {
        const tz = getUserTz(ctx.from.id);
        const b = c.botonera ? get('SELECT * FROM botoneras WHERE id=?', c.botonera) : null;
        let horariosTxt = '—';
        if (b) {
          const hs = b.horarios.split(',').map(h => h.trim()).filter(Boolean);
          horariosTxt = hs.map(h => convertirHora(h, tz)).join(', ');
        }
        const dest = (c.destacado_hasta || 0) > Date.now()
          ? `⭐ Destacado hasta: ${new Date(c.destacado_hasta).toLocaleString('es-ES')}`
          : '⭐ No destacado';
        const txt = `📢 <b>${esc(c.titulo)}</b>
🏷️ Estado: ${c.estado}
📂 Categoría: ${c.categoria ?? '—'} · Tema: ${c.tema || 'otros'}
👥 Subs: ${c.subs}
⏸ Pausado: ${c.pausado ? 'sí' : 'no'}
${dest}
🕒 Horarios en tu zona (${tz}): ${horariosTxt}
${c.plazo ? '⚠️ Plazo abierto' : ''}
${c.sancion && c.sancion > Date.now() ? '🚫 Sancionado' : ''}`;
        return editar(ctx, txt, kbUserChannel(c));
      }

      if (sub === 'pause' || sub === 'resume') {
        if (c.estado !== 'aprobado') return ctx.answerCallbackQuery('Solo canales aprobados');
        run('UPDATE canales SET pausado=? WHERE id=?', sub === 'pause' ? 1 : 0, id);
        const nc = get('SELECT * FROM canales WHERE id=?', id);
        return editar(ctx, `📢 <b>${esc(nc.titulo)}</b>\n⏸ Pausado: ${nc.pausado ? 'sí' : 'no'}`, kbUserChannel(nc));
      }

      if (sub === 'delask') {
        return editar(ctx, `🗑️ ¿Eliminar "${esc(c.titulo)}"? El bot saldrá del canal.`, teclado2([
          { text: '✅ Sí, eliminar', callback_data: `u:c:${id}:del` },
          { text: '❌ Cancelar', callback_data: `u:c:${id}` }
        ]));
      }

      if (sub === 'del') {
        await retirar(bot, c);
        return editar(ctx, '🗑️ Canal eliminado.', teclado2([{ text: '🔙 Mis canales', callback_data: 'u:my' }]));
      }
    }
  });

  // ===== CALLBACKS ADMIN =====
  const adminTexto = () => `🛠 <b>Panel de Administración</b>

🎛 <b>Botoneras</b> — Crear, editar, previsualizar y publicar.
⏳ <b>Pendientes</b> — Aprobar o rechazar canales nuevos.
➕ <b>Añadir canal</b> — Enlace rápido para agregar un canal.
📊 <b>Estado</b> — Estadísticas generales.
🔄 <b>Rotar</b> — Mezclar canales entre botoneras.
⏯ <b>Pausa</b> — Pausar/reanudar publicaciones.
🧪 <b>Prueba</b> — Publicar solo en canal de prueba.
⚡ <b>Autoaprobar</b> — Aprobar canales automáticamente.
👋 <b>Bienvenida</b> — Editar inicio (texto, media, botones).
❓ <b>Guía HTML</b> — Ayuda de formato HTML y variables.
👤 <b>Menú usuario</b> — Volver al menú de usuario.

Elige una opción:`;

  const adminMenu = (ctx) => {
    const items = [
      { text: '🎛 Botoneras', callback_data: 'a:boards' },
      { text: '⏳ Pendientes', callback_data: 'a:pending' },
      { text: '➕ Añadir canal', callback_data: 'a:add' },
      { text: '📊 Estado', callback_data: 'a:status' },
      { text: '🔄 Rotar', callback_data: 'a:rotate' },
      { text: `⏯ Pausa: ${ajuste('pausa') === '1' ? 'ON' : 'OFF'}`, callback_data: 'a:toggle:pausa' },
      { text: `🧪 Prueba: ${ajuste('prueba') === '1' ? 'ON' : 'OFF'}`, callback_data: 'a:toggle:prueba' },
      { text: `⚡ Autoaprobar: ${ajuste('autoaprobar') === '1' ? 'ON' : 'OFF'}`, callback_data: 'a:toggle:autoaprobar' },
      { text: '👋 Bienvenida', callback_data: 'a:welcome' },
      { text: '❓ Guía HTML', callback_data: 'a:html' },
      { text: '👤 Menú usuario', callback_data: 'u:home' }
    ];
    if (esSuper(ctx.from.id)) {
      items.push({ text: '📢 Anuncios', callback_data: 'a:ads' });
      items.push({ text: '🧬 Clones', callback_data: 'a:clones' });
      items.push({ text: '🌐 Global Clones', callback_data: 'a:global' });
      items.push({ text: '💎 Dar créditos', callback_data: 'a:creditos' });
      items.push({ text: '💾 Respaldo', callback_data: 'a:backup' });
      items.push({ text: '📢 Notificar', callback_data: 'a:notify' });
      items.push({ text: '🔄 Forzar sync web', callback_data: 'a:sync' });
    }
    return teclado2(items);
  };

  bot.callbackQuery(/^a:(.+)$/, async ctx => {
    if (!isAdminFor(ctx.from.id)) return ctx.answerCallbackQuery('No autorizado');
    esperando.delete(ctx.from.id);
    const parts = ctx.match[1].split(':');
    const accion = parts[0];
    await ctx.answerCallbackQuery().catch(() => {});

    if (accion === 'home') return editar(ctx, adminTexto(), adminMenu(ctx));

    if (accion === 'sync') {
      if (!esSuper(ctx.from.id)) return;
      const res = await sincronizarDirectorio(bot);
      return ctx.reply(res.ok ? `✅ ${res.msg}` : `❌ ${res.msg}`);
    }

    if (accion === 'welcome') {
      return editar(
        ctx,
        `👋 <b>Mensaje de bienvenida</b>\n\nTexto:\n${esc(textoBienvenidaActual().slice(0, 400))}`,
        teclado2([
          { text: '✏️ Editar texto', callback_data: 'a:w:text' },
          { text: '🖼️ Foto/GIF/Video', callback_data: 'a:w:media' },
          { text: '➕ Añadir botón', callback_data: 'a:w:addbtn' },
          { text: '🗑️ Quitar botones', callback_data: 'a:w:clearbtns' },
          { text: '🧹 Quitar media', callback_data: 'a:w:clearmedia' },
          { text: '👁 Vista previa', callback_data: 'a:w:preview' },
          { text: '🔙 Panel', callback_data: 'a:home' }
        ])
      );
    }

    if (accion === 'w') {
      const sub = parts[1];
      const mid = ctx.callbackQuery.message?.message_id;
      if (sub === 'text') { esperando.set(ctx.from.id, { tipo: 'welcome_text', promptMsgId: mid }); return editar(ctx, '✏️ Envía el nuevo texto de bienvenida.\n/cancelar para salir.', teclado2([{ text: '🔙 Volver', callback_data: 'a:welcome' }])); }
      if (sub === 'media') { esperando.set(ctx.from.id, { tipo: 'welcome_media', promptMsgId: mid }); return editar(ctx, '🖼️ Envía foto, GIF o video. Usa - para quitarla.', teclado2([{ text: '🔙 Volver', callback_data: 'a:welcome' }])); }
      if (sub === 'addbtn') { esperando.set(ctx.from.id, { tipo: 'welcome_btn', promptMsgId: mid }); return editar(ctx, '➕ Envía: Texto - URL', teclado2([{ text: '🔙 Volver', callback_data: 'a:welcome' }])); }
      if (sub === 'clearbtns') { setAjuste('bienvenida_botones', '[]'); return editar(ctx, '🗑️ Botones eliminados.', teclado2([{ text: '🔙 Bienvenida', callback_data: 'a:welcome' }])); }
      if (sub === 'clearmedia') { setAjuste('bienvenida_media_tipo', ''); setAjuste('bienvenida_media_id', ''); return editar(ctx, '🧹 Media eliminada.', teclado2([{ text: '🔙 Bienvenida', callback_data: 'a:welcome' }])); }
      if (sub === 'preview') { await enviarBienvenida(ctx.chat.id, true); return; }
    }

    if (['ads', 'adnew', 'ad', 'adtoggle', 'addel'].includes(accion)) {
      if (!esSuper(ctx.from.id)) return ctx.answerCallbackQuery('Solo superadmin', { show_alert: true });
    }

    if (accion === 'ads') {
      const ads = all('SELECT * FROM ads ORDER BY orden, id DESC');
      const items = ads.map(a => ({ text: `${a.activo ? '🟢' : '🔴'} ${truncateSafe(a.titulo || a.texto || 'Anuncio', 22)}`, callback_data: `a:ad:${a.id}` }));
      items.push({ text: '➕ Nuevo anuncio', callback_data: 'a:adnew' });
      items.push({ text: '🔙 Panel', callback_data: 'a:home' });
      return editar(ctx, '📢 <b>Anuncios del directorio</b>', teclado2(items));
    }

    if (accion === 'adnew') {
      esperando.set(ctx.from.id, { tipo: 'ad_new', promptMsgId: ctx.callbackQuery.message?.message_id });
      return editar(ctx, `➕ <b>Nuevo anuncio</b>\n\nEnvía en una línea:\n<code>Título | Texto | URL | Foto(opcional)</code>\n\nEj:\n<code>Mi canal | Únete | https://t.me/micanal | https://i.imgur.com/foto.jpg</code>`, teclado2([{ text: '🔙 Anuncios', callback_data: 'a:ads' }]));
    }

    if (accion === 'ad') {
      const adId = Number(parts[1]);
      const a = get('SELECT * FROM ads WHERE id=?', adId);
      if (!a) return;
      return editar(ctx, `📢 <b>${esc(a.titulo || 'Anuncio')}</b>\nTexto: ${esc(a.texto || '—')}\nURL: ${a.url || '—'}\nFoto: ${a.foto ? 'sí' : 'no'}\nActivo: ${a.activo ? 'sí' : 'no'}`, teclado2([
        { text: a.activo ? '⏸ Desactivar' : '▶️ Activar', callback_data: `a:adtoggle:${adId}` },
        { text: '🗑 Eliminar', callback_data: `a:addel:${adId}` },
        { text: '🔙 Anuncios', callback_data: 'a:ads' }
      ]));
    }

    if (accion === 'adtoggle') {
      const adId = Number(parts[1]);
      const a = get('SELECT * FROM ads WHERE id=?', adId);
      if (a) run('UPDATE ads SET activo=? WHERE id=?', a.activo ? 0 : 1, adId);
      return editar(ctx, '✅ Cambiado.', teclado2([{ text: '🔙 Anuncios', callback_data: 'a:ads' }]));
    }

    if (accion === 'addel') {
      run('DELETE FROM ads WHERE id=?', Number(parts[1]));
      return editar(ctx, '🗑 Anuncio eliminado.', teclado2([{ text: '🔙 Anuncios', callback_data: 'a:ads' }]));
    }

    if (accion === 'clones') {
      if (!esSuper(ctx.from.id)) return;
      const clones = all('SELECT * FROM clones ORDER BY id DESC');
      const items = clones.map(c => ({ text: `${c.activo ? '🟢' : '🔴'} @${c.username || 'clone'} (${c.dueno})`, callback_data: `a:clone:${c.id}` }));
      items.push({ text: '🔙 Panel', callback_data: 'a:home' });
      return editar(ctx, '🧬 <b>Clones de usuarios</b>', teclado2(items));
    }

    if (accion === 'clone') {
      if (!esSuper(ctx.from.id)) return;
      const c = get('SELECT * FROM clones WHERE id=?', Number(parts[1]));
      if (!c) return;
      return editar(ctx, `🧬 <b>Clon @${c.username || '—'}</b>\nDueño: <code>${c.dueno}</code>\nEstado: ${c.activo ? '🟢 activo' : '🔴 inactivo'}`, teclado2([
        { text: c.activo ? '⏸ Pausar' : '▶️ Activar', callback_data: `a:clonetoggle:${c.id}` },
        { text: '🗑 Eliminar', callback_data: `a:clonedel:${c.id}` },
        { text: '🔙 Clones', callback_data: 'a:clones' }
      ]));
    }

    if (accion === 'clonedel') {
      if (!esSuper(ctx.from.id)) return;
      const cloneId = Number(parts[1]);
      const c = get('SELECT * FROM clones WHERE id=?', cloneId);
      if (!c) return;
      const token = decryptToken(c.token_cifrado);
      if (token) {
        const h = hashToken(token);
        const inst = runningBots.get(h);
        if (inst && inst !== mainBot) { try { await inst.stop(); } catch {} runningBots.delete(h); }
      }
      run('DELETE FROM clones WHERE id=?', cloneId);
      return editar(ctx, `🗑 Clon @${c.username || '—'} eliminado.`, teclado2([{ text: '🔙 Clones', callback_data: 'a:clones' }]));
    }

    if (accion === 'clonetoggle') {
      if (!esSuper(ctx.from.id)) return;
      const cloneId = Number(parts[1]);
      const c = get('SELECT * FROM clones WHERE id=?', cloneId);
      if (!c) return;
      const nuevo = c.activo ? 0 : 1;
      run('UPDATE clones SET activo=? WHERE id=?', nuevo, cloneId);
      if (nuevo === 0) {
        const token = decryptToken(c.token_cifrado);
        if (token) {
          const h = hashToken(token);
          const inst = runningBots.get(h);
          if (inst && inst !== mainBot) { try { await inst.stop(); } catch {} runningBots.delete(h); }
        }
      } else await startCloneBot({ ...c, activo: 1 });
      return editar(ctx, `✅ Clon ${nuevo ? 'activado' : 'pausado'}.`, teclado2([{ text: '🔙 Clones', callback_data: 'a:clones' }]));
    }

    if (accion === 'global') {
      if (!esSuper(ctx.from.id)) return;
      const g = ajuste('global_extras') || '';
      const enMain = ajuste('global_en_main') === '1';
      return editar(ctx, `🌐 <b>Botones globales para clones</b>\n\nFormato: <code>Texto | URL</code> por línea, máx ${MAX_EXTRAS_INLINE}.\n\nActual:\n<code>${esc(g || '(vacío)')}</code>\n\n¿También en principal?: ${enMain ? 'SÍ' : 'NO'}`, teclado2([
        { text: '✏️ Editar botones', callback_data: 'a:globaledit' },
        { text: enMain ? '🔴 Quitar de principal' : '🟢 Aplicar a principal', callback_data: 'a:globalmain' },
        { text: '🔙 Panel', callback_data: 'a:home' }
      ]));
    }

    if (accion === 'globaledit') {
      if (!esSuper(ctx.from.id)) return;
      esperando.set(ctx.from.id, { tipo: 'global_extras', promptMsgId: ctx.callbackQuery.message?.message_id });
      return editar(ctx, '✏️ Envía botones globales (<code>Texto | URL</code> por línea) o - para vaciar.', teclado2([{ text: '🔙 Volver', callback_data: 'a:global' }]));
    }

    if (accion === 'globalmain') {
      if (!esSuper(ctx.from.id)) return;
      const v = ajuste('global_en_main') === '1' ? '0' : '1';
      setAjuste('global_en_main', v);
      return editar(ctx, `✅ Global en principal: ${v === '1' ? 'SÍ' : 'NO'}`, teclado2([{ text: '🔙 Volver', callback_data: 'a:global' }]));
    }

    if (accion === 'creditos') {
      if (!esSuper(ctx.from.id)) return;
      esperando.set(ctx.from.id, { tipo: 'dar_creditos', promptMsgId: ctx.callbackQuery.message?.message_id });
      return editar(ctx, '💎 Envía: <code>ID cantidad</code>', teclado2([{ text: '🔙 Panel', callback_data: 'a:home' }]));
    }

    if (accion === 'boards') {
      const boards = all('SELECT * FROM botoneras ORDER BY id');
      const items = boards.map(b => ({
        text: `🎛 ${b.id}. [${b.categoria}] ${truncateSafe(displayTitle(b.titulo), 18)} (${visibles(b.id).length}/${MAX_CANALES})`,
        callback_data: `a:b:${b.id}`
      }));
      items.push({ text: '➕ Nueva Pública', callback_data: 'a:bnew:publico' });
      items.push({ text: '➕ Nueva +18', callback_data: 'a:bnew:adultos' });
      items.push({ text: '🔙 Panel', callback_data: 'a:home' });
      return editar(ctx, '🎛 <b>Botoneras</b>\nElige una:', teclado2(items));
    }

    if (accion === 'bnew') {
      const cat = parts[1];
      const cid = meta.isClone ? meta.cloneId : 0;
      const count = get('SELECT COUNT(*) AS n FROM botoneras WHERE categoria=? AND clone_id=?', cat, cid).n;
      const base = get('SELECT * FROM botoneras WHERE categoria=? AND clone_id=? ORDER BY id LIMIT 1', cat, cid);
      const nb = crear(cat, base, count + 1, cid, botDisplayName());
      return editar(ctx, `✅ Creada botonera #${nb.id}: ${esc(displayTitle(nb.titulo))}`, teclado2([{ text: '🔙 Botoneras', callback_data: 'a:boards' }]));
    }

    if (accion === 'b') {
      const id = Number(parts[1]);
      const sub = parts[2];
      if (!sub) return enviarBoard(ctx, id, true);

      if (sub === 'view') {
        const b = get('SELECT * FROM botoneras WHERE id=?', id);
        if (!b) return ctx.reply('❌ No encontrada');
        const bFixed = prepararBotonera(b, botDisplayName(), mainBotName());
        const r = render(bFixed, true, { addGlobalExtras: meta.isClone || ajuste('global_en_main') === '1' });
        if (!r.texto) return ctx.reply('❌ Sin contenido');
        try { await enviarBotonera(bot, ctx.chat.id, bFixed, r); }
        catch (e) { guardarError('preview:' + id, e.message); await ctx.reply('❌ Vista previa falló: ' + e.message); }
        return;
      }

      if (sub === 'pub') {
        const b = get('SELECT * FROM botoneras WHERE id=?', id);
        if (!b) return ctx.reply('❌ No encontrada');
        return ctx.reply(`📩 Publicación: ${await publicar(bot, b, meta)}`);
      }

      if (sub === 'diag') {
        const canales = all('SELECT * FROM canales WHERE botonera=?', id);
        for (const c of canales) await revisar(bot, c);
        const mal = all("SELECT titulo FROM canales WHERE botonera=? AND (plazo IS NOT NULL OR estado!='aprobado')", id);
        return ctx.reply(`🔍 Canales: ${canales.length}. Con problemas: ${mal.map(c => c.titulo).join(', ') || 'ninguno'}`);
      }

      if (sub === 'del') {
        const canales = all('SELECT id FROM canales WHERE botonera=?', id);
        run('DELETE FROM botoneras WHERE id=?', id);
        run('UPDATE canales SET botonera=NULL WHERE botonera=?', id);
        for (const c of canales) {
          if (get("SELECT 1 FROM canales WHERE id=? AND estado='aprobado'", c.id)) asignar(c.id);
        }
        return editar(ctx, '🗑️ Botonera eliminada', teclado2([{ text: '🔙 Botoneras', callback_data: 'a:boards' }]));
      }

      if (sub === 'edit') return mostrarEdicion(ctx, id);

      if (sub === 'set') {
        const campo = parts[3];
        const valRaw = parts[4];
        if (!Object.hasOwn(CAMPOS, campo)) return;
        if (CAMPOS[campo] && !CAMPOS[campo].test(valRaw)) return ctx.answerCallbackQuery('Valor inválido');
        if (campo === 'formato' && valRaw === 'botones') {
          const b = get('SELECT * FROM botoneras WHERE id=?', id);
          if (b?.extras) {
            const v = validarExtras(b.extras);
            if (v.count > MAX_EXTRAS_INLINE) return ctx.answerCallbackQuery(`Tienes ${v.count} extras (máx ${MAX_EXTRAS_INLINE}).`, { show_alert: true });
          }
        }
        let val = valRaw;
        if (['horas', 'fijar', 'autoborrar', 'activa', 'min_subs', 'max_subs'].includes(campo)) val = Number(valRaw);
        else if (campo === 'columnas') val = valRaw === 'intercalar' ? 'intercalar' : Number(valRaw);
        else if (campo === 'emojis_texto') val = valRaw === '-' ? '' : valRaw;
        run(`UPDATE botoneras SET ${campo}=? WHERE id=?`, val, id);
        if (campo === 'categoria') rotar();
        return mostrarEdicion(ctx, id, `✅ ${ETIQUETAS_CAMPO[campo] || campo} actualizado.`);
      }

      if (sub === 'day') {
        const day = parts[3];
        const b = get('SELECT * FROM botoneras WHERE id=?', id);
        if (!b) return;
        let dias = b.dias || '';
        if (dias.includes(day)) dias = dias.replace(day, ''); else dias += day;
        dias = [...new Set(dias.split(''))].filter(x => x >= '1' && x <= '7').sort().join('') || day;
        run('UPDATE botoneras SET dias=? WHERE id=?', dias, id);
        return mostrarDias(ctx, id, `✅ Día ${DIAS_NOMBRES[day]} actualizado.`);
      }

      if (sub === 'daysall') {
        run('UPDATE botoneras SET dias=? WHERE id=?', '1234567', id);
        return mostrarDias(ctx, id, '✅ Todos los días activados.');
      }

      if (sub === 'f') {
        const campo = parts[3];
        if (!Object.hasOwn(CAMPOS, campo)) return ctx.reply('❌ Campo no válido');
        const b = get('SELECT * FROM botoneras WHERE id=?', id);
        if (!b) return ctx.reply('❌ Botonera no encontrada');
        if (campo === 'dias') return mostrarDias(ctx, id);
        if (CAMPOS_OPCIONES[campo]) return mostrarOpciones(ctx, id, campo);
        esperando.set(ctx.from.id, { tipo: 'editar', boardId: id, campo, promptMsgId: ctx.callbackQuery.message?.message_id });
        const actual = b[campo];
        const actualStr = (actual === null || actual === undefined || actual === '') ? '(vacío)' : esc(truncateSafe(String(actual), 120));
        return editar(ctx, `✏️ <b>Editar ${ETIQUETAS_CAMPO[campo] || campo}</b>\n\n${ayudaCampo(campo)}\n\nActual: <code>${actualStr}</code>\n\nEnvía el nuevo valor o /cancelar.`, teclado2([{ text: '🔙 Volver a edición', callback_data: `a:b:${id}:edit` }]));
      }
    }

    if (accion === 'pending') {
      const pend = all("SELECT * FROM canales WHERE estado='pendiente'");
      if (!pend.length) return editar(ctx, `⏳ No hay canales pendientes.\n⚡ Autoaprobar: ${ajuste('autoaprobar') === '1' ? 'ON' : 'OFF'}`, teclado2([{ text: '🔙 Panel', callback_data: 'a:home' }]));
      const items = [];
      for (const c of pend) {
        const t = truncateSafe(String(c.titulo || 'Canal'), 18);
        items.push({ text: `✅ ${t}`, callback_data: `ok:${c.id}` });
        items.push({ text: `❌ ${t}`, callback_data: `no:${c.id}` });
      }
      items.push({ text: `✅ Aprobar todas (${pend.length})`, callback_data: 'a:approveall' });
      items.push({ text: '🔙 Panel', callback_data: 'a:home' });
      return editar(ctx, `⏳ <b>Canales pendientes</b>\n⚡ Autoaprobar: ${ajuste('autoaprobar') === '1' ? 'ON' : 'OFF'}`, teclado2(items));
    }

    if (accion === 'approveall') {
      const pend = all("SELECT * FROM canales WHERE estado='pendiente'");
      let ok = 0, fail = 0;
      for (const c of pend) {
        await revisar(bot, c);
        const actual = get('SELECT * FROM canales WHERE id=?', c.id);
        if (!actual || actual.plazo || !actual.link) { fail++; continue; }
        run("UPDATE canales SET estado='aprobado', creado=COALESCE(creado, ?) WHERE id=?", Date.now(), c.id);
        asignar(c.id);
        darCreditosCanal(c.id);
        await bot.api.sendMessage(c.dueno, `✅ "${esc(actual.titulo)}" fue aprobado.`, { parse_mode: 'HTML' }).catch(() => {});
        ok++;
      }
      return editar(ctx, `✅ Aprobados: ${ok}\n⚠️ Con problemas: ${fail}`, teclado2([{ text: '🔙 Panel', callback_data: 'a:home' }]));
    }

    if (accion === 'add') {
      const url = `https://t.me/${bot.botInfo.username}?startchannel=fase`;
      return editar(ctx, `➕ <b>Agregar canal</b>\n\nPermisos: publicar, eliminar e invitar.`, teclado2([
        { text: '➕ Seleccionar canal', url },
        { text: '🔙 Panel', callback_data: 'a:home' }
      ]));
    }

    if (accion === 'status') {
      const totalCanales = get('SELECT COUNT(*) AS n FROM canales').n;
      const aprob = get("SELECT COUNT(*) AS n FROM canales WHERE estado='aprobado'").n;
      const pend = get("SELECT COUNT(*) AS n FROM canales WHERE estado='pendiente'").n;
      const nuevos = get("SELECT COUNT(*) AS n FROM canales WHERE estado='nuevo'").n;
      const pausados = get("SELECT COUNT(*) AS n FROM canales WHERE pausado=1").n;
      const sancionados = get("SELECT COUNT(*) AS n FROM canales WHERE sancion IS NOT NULL AND sancion>?", Date.now()).n;
      const conPlazo = get("SELECT COUNT(*) AS n FROM canales WHERE plazo IS NOT NULL").n;
      const usuarios = get('SELECT COUNT(*) AS n FROM usuarios').n;
      const boardsTotal = get('SELECT COUNT(*) AS n FROM botoneras').n;
      const boardsActivas = get("SELECT COUNT(*) AS n FROM botoneras WHERE activa=1").n;
      const msgs = get('SELECT COUNT(*) AS n FROM mensajes').n;
      const clones = get('SELECT COUNT(*) AS n FROM clones').n;
      const pubs = get('SELECT COUNT(*) AS n FROM publicaciones').n;
      const mem = Math.round(process.memoryUsage().rss / 1024 / 1024);
      return editar(ctx, `📊 <b>Estado detallado</b>\n\n👥 Usuarios: ${usuarios}\n📢 Canales: ${totalCanales}\n  ✅ ${aprob} · ⏳ ${pend} · ⚪️ ${nuevos} · ⏸ ${pausados} · 🚫 ${sancionados} · ⚠️ ${conPlazo}\n🎛 Botoneras: ${boardsTotal} (activas ${boardsActivas})\n📨 Mensajes: ${msgs}\n📊 Publicaciones: ${pubs}\n🧬 Clones: ${clones}\n🤖 Userbot: ${userbotActivo() ? '🟢' : '🔴'}\n💾 RAM: ${mem} MB\n⏯ Pausa: ${ajuste('pausa') === '1' ? 'ON' : 'OFF'}\n🧪 Prueba: ${ajuste('prueba') === '1' ? 'ON' : 'OFF'}\n⚡ Autoaprobar: ${ajuste('autoaprobar') === '1' ? 'ON' : 'OFF'}`, teclado2([{ text: '🔙 Panel', callback_data: 'a:home' }]));
    }

    if (accion === 'rotate') { rotar(); return editar(ctx, '🔄 Canales mezclados', teclado2([{ text: '🔙 Panel', callback_data: 'a:home' }])); }

    if (accion === 'toggle') {
      const clave = parts[1];
      if (!['pausa', 'prueba', 'autoaprobar'].includes(clave)) return;
      setAjuste(clave, ajuste(clave) === '1' ? 0 : 1);
      return editar(ctx, adminTexto(), adminMenu(ctx));
    }

    if (accion === 'backup') {
      if (!esSuper(ctx.from.id)) return;
      const ruta = respaldarDB('data/respaldo.db');
      for (const a of ADMINS) await bot.api.sendDocument(a, new InputFile(ruta)).catch(() => {});
      return ctx.reply('💾 Respaldo enviado');
    }

    if (accion === 'notify') {
      if (!esSuper(ctx.from.id)) return;
      esperando.set(ctx.from.id, { tipo: 'notificar', promptMsgId: ctx.callbackQuery.message?.message_id });
      return editar(ctx, '📢 Envía el texto a notificar (/cancelar para salir):', teclado2([{ text: '🔙 Panel', callback_data: 'a:home' }]));
    }

    if (accion === 'html') return ctx.reply(GUIA_HTML, { parse_mode: 'HTML' });
  });

  // ===== my_chat_member, cat, ok/no =====
  bot.on('my_chat_member', async ctx => {
    if (ctx.chat.type !== 'channel' || ctx.chat.id === Number(TEST_CHANNEL_ID)) return;
    const nuevo = ctx.myChatMember.new_chat_member;
    const c = get('SELECT * FROM canales WHERE id=?', ctx.chat.id);
    if (c) {
      if (!c.bot_username && bot.botInfo.username) run('UPDATE canales SET bot_username=? WHERE id=?', bot.botInfo.username, c.id);
      return revisar(bot, c);
    }
    if (nuevo.status !== 'administrator') return;
    run('INSERT INTO canales(id, dueno, titulo, bot_username, creado) VALUES(?,?,?,?,?)', ctx.chat.id, ctx.from.id, ctx.chat.title, bot.botInfo.username, Date.now());
    await revisar(bot, get('SELECT * FROM canales WHERE id=?', ctx.chat.id));
    await bot.api.sendMessage(ctx.from.id, `🏷️ ¿Registrar "${esc(ctx.chat.title)}"? Elige categoría:`, {
      parse_mode: 'HTML',
      reply_markup: teclado2([
        { text: '🌐 Público', callback_data: `cat:${ctx.chat.id}:publico` },
        { text: '🔞 +18', callback_data: `cat:${ctx.chat.id}:adultos` }
      ])
    }).catch(() => {});
  });

  bot.callbackQuery(/^cat:(-?\d+):(publico|adultos)$/, async ctx => {
    const [, id, cat] = ctx.match;
    const canalId = Number(id);
    const c = get('SELECT * FROM canales WHERE id=? AND dueno=? AND estado=?', canalId, ctx.from.id, 'nuevo');
    if (!c) return ctx.answerCallbackQuery('Ya registrado o no es tu canal');
    await ctx.answerCallbackQuery().catch(() => {});
    const auto = ajuste('autoaprobar') === '1';
    const cNow = get('SELECT * FROM canales WHERE id=?', canalId);
    if (isAdminFor(ctx.from.id) || auto) {
      if (cNow.plazo || !cNow.link) {
        run("UPDATE canales SET categoria=?, estado='pendiente' WHERE id=?", cat, canalId);
        return ctx.editMessageText('⚠️ No se pudo aprobar automáticamente. Queda pendiente.').catch(() => {});
      }
      run("UPDATE canales SET categoria=?, estado='aprobado', creado=COALESCE(creado, ?) WHERE id=?", cat, Date.now(), canalId);
      asignar(canalId);
      darCreditosCanal(canalId);
      return ctx.editMessageText('✅ Canal aprobado automáticamente.').catch(() => {});
    }
    run("UPDATE canales SET categoria=?, estado='pendiente' WHERE id=?", cat, canalId);
    const c2 = get('SELECT * FROM canales WHERE id=?', canalId);
    for (const a of ADMINS) {
      await bot.api.sendMessage(a, `🆕 Nuevo canal: ${esc(c2.titulo)} (${cat}, ${c2.subs} subs)\n${c2.link ?? 'sin enlace'}`, {
        parse_mode: 'HTML',
        reply_markup: teclado2([
          { text: '✅ Aprobar', callback_data: `ok:${canalId}` },
          { text: '❌ Rechazar', callback_data: `no:${canalId}` }
        ])
      }).catch(() => {});
    }
    await ctx.editMessageText('⏳ Enviado para aprobación.').catch(() => {});
  });

  bot.callbackQuery(/^(ok|no):(-?\d+)$/, async ctx => {
    if (!isAdminFor(ctx.from.id)) return ctx.answerCallbackQuery();
    const [, accion, idStr] = ctx.match;
    const id = Number(idStr);
    const c = get("SELECT * FROM canales WHERE id=? AND estado='pendiente'", id);
    if (!c) return ctx.answerCallbackQuery('Ya procesado');
    if (accion === 'ok' && (c.plazo || !c.link)) return ctx.answerCallbackQuery('Faltan permisos');
    if (accion === 'no') await retirar(bot, c);
    else {
      run("UPDATE canales SET estado='aprobado', creado=COALESCE(creado, ?) WHERE id=?", Date.now(), id);
      asignar(id);
      darCreditosCanal(id);
      await bot.api.sendMessage(c.dueno, `✅ "${esc(c.titulo)}" fue aprobado.`, { parse_mode: 'HTML' }).catch(() => {});
    }
    await ctx.answerCallbackQuery().catch(() => {});
    await ctx.editMessageText(`${c.titulo}: ${accion === 'ok' ? '✅ aprobado' : '❌ rechazado'}`).catch(() => {});
  });

  // ===== COMANDOS =====
  bot.command('start', async ctx => {
    if (ctx.chat.type !== 'private') return;
    esperando.delete(ctx.from.id);
    const payload = String(ctx.match || '');
    const refMatch = payload.match(/^ref_(\d+)$/);
    const esNuevo = !get('SELECT 1 FROM usuarios WHERE id=?', ctx.from.id);
    asegurarUsuario(ctx.from.id, ctx.from.username);
    if (refMatch && !meta.isClone) {
      const refId = Number(refMatch[1]);
      if (esNuevo && refId && refId !== ctx.from.id) {
        run('UPDATE usuarios SET referido_por=? WHERE id=?', refId, ctx.from.id);
        if (get('SELECT 1 FROM usuarios WHERE id=?', refId)) {
          addCreditos(refId, 2);
          await bot.api.sendMessage(refId, `🎉 Un amigo entró con tu enlace. +2 💎 créditos.`).catch(() => {});
        }
      }
    }
    await enviarBienvenida(ctx.chat.id, isAdminFor(ctx.from.id));
  });

  bot.command('panel', ctx => {
    if (!isAdminFor(ctx.from.id)) return ctx.reply('⛔ No autorizado');
    esperando.delete(ctx.from.id);
    return ctx.reply(adminTexto(), { parse_mode: 'HTML', reply_markup: adminMenu(ctx) });
  });

  bot.command('admin', ctx => {
    if (!isAdminFor(ctx.from.id)) return ctx.reply('⛔ No autorizado');
    esperando.delete(ctx.from.id);
    return ctx.reply(adminTexto(), { parse_mode: 'HTML', reply_markup: adminMenu(ctx) });
  });

  bot.command('tema', ctx => {
    if (!isAdminFor(ctx.from.id)) return;
    const m = (ctx.match || '').trim().match(/^(-?\d+)\s+(\S+)$/);
    if (!m) return ctx.reply('Uso: /tema <id_canal> <tema>\nEj: /tema -100123 peliculas');
    run('UPDATE canales SET tema=? WHERE id=?', m[2], Number(m[1]));
    return ctx.reply('✅ Tema actualizado.');
  });

  bot.command('sync', async ctx => {
    if (!esSuper(ctx.from.id)) return ctx.reply('Solo superadmin');
    const res = await sincronizarDirectorio(bot);
    return ctx.reply(res.ok ? `✅ ${res.msg}` : `❌ ${res.msg}`);
  });

  bot.command('errores', ctx => {
    if (!isAdminFor(ctx.from.id)) return;
    const errs = all('SELECT * FROM errores ORDER BY id DESC LIMIT 15');
    return ctx.reply(errs.map(e => `[${new Date(e.fecha).toISOString().slice(0, 19)}] ${e.contexto}: ${e.mensaje}`).join('\n') || 'Sin errores');
  });

  bot.command('cancelar', ctx => {
    esperando.delete(ctx.from.id);
    return ctx.reply('❌ Cancelado.');
  });

  // ===== MENSAJES / MEDIA / WEB_APP_DATA =====
  bot.on('message', async ctx => {
    if (!ctx.from || ctx.chat.type !== 'private') return;

    // WebApp data (reacciones y comentarios del directorio)
    if (ctx.message?.web_app_data?.data) {
      try {
        const data = JSON.parse(ctx.message.web_app_data.data);
        const c = get('SELECT * FROM canales WHERE id=?', Number(data.canalId));
        if (!c) return;
        const u = asegurarUsuario(ctx.from.id, ctx.from.username);
        if (data.action === 'react' && data.emoji) {
          run('INSERT INTO reacciones(canal, user_id, emoji, fecha) VALUES(?,?,?,?)', c.id, ctx.from.id, String(data.emoji).slice(0, 8), Date.now());
          await ctx.reply(`✅ Reacción ${data.emoji} registrada en "${esc(c.titulo)}".`).catch(() => {});
        } else if (data.action === 'comment' && data.text) {
          run('INSERT INTO comentarios(canal, user_id, username, texto, fecha) VALUES(?,?,?,?,?)',
            c.id, ctx.from.id, ctx.from.username || 'Usuario', toUtf8Safe(String(data.text)).slice(0, 300), Date.now());
          await ctx.reply(`✅ Comentario registrado en "${esc(c.titulo)}".`).catch(() => {});
        }
        await bot.api.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
        sincronizarDirectorio(bot).catch(() => {});
      } catch {}
      return;
    }

    if (ctx.message.text?.startsWith('/')) return;

    const st = esperando.get(ctx.from.id);
    if (!st) return;

    const media = extraerMedia(ctx.message);

    if (st.tipo === 'welcome_media') {
      if (media) {
        setAjuste('bienvenida_media_tipo', media.tipo);
        setAjuste('bienvenida_media_id', media.id);
        esperando.delete(ctx.from.id);
        return editarMsg(ctx.chat.id, st.promptMsgId, '✅ Media guardada.', teclado2([{ text: '🔙 Bienvenida', callback_data: 'a:welcome' }]));
      }
      if (ctx.message.text?.trim() === '-') {
        setAjuste('bienvenida_media_tipo', '');
        setAjuste('bienvenida_media_id', '');
        esperando.delete(ctx.from.id);
        return editarMsg(ctx.chat.id, st.promptMsgId, '✅ Media eliminada.', teclado2([{ text: '🔙 Bienvenida', callback_data: 'a:welcome' }]));
      }
      return ctx.reply('🖼️ Envía foto, GIF o video (o - para quitarla). /cancelar para salir.');
    }

    if (st.tipo === 'welcome_btn') {
      const text = ctx.message.text || '';
      const pos = text.lastIndexOf(' - ');
      if (pos === -1) return ctx.reply('Formato inválido. Usa: Texto - URL');
      const btxt = text.slice(0, pos).trim();
      const url = text.slice(pos + 3).trim();
      if (!btxt || !/^https?:\/\//i.test(url)) return ctx.reply('Texto o URL inválidos.');
      const arr = getWelcomeBtns();
      arr.push({ text: btxt, url });
      setAjuste('bienvenida_botones', JSON.stringify(arr));
      esperando.delete(ctx.from.id);
      return editarMsg(ctx.chat.id, st.promptMsgId, '✅ Botón añadido.', teclado2([{ text: '🔙 Bienvenida', callback_data: 'a:welcome' }]));
    }

    if (st.tipo === 'clone_token') {
      if (meta.isClone) { esperando.delete(ctx.from.id); return ctx.reply('Los clones solo desde el bot principal.'); }
      const token = (ctx.message.text || '').trim();
      if (!token || !/^\d+:[\w-]+$/.test(token)) return ctx.reply('❌ Token inválido. /cancelar para salir.');
      if (token === BOT_TOKEN) return ctx.reply('❌ Ese es el token del bot principal.');
      const cifrado = encryptToken(token);
      if (get('SELECT 1 FROM clones WHERE token_cifrado=?', cifrado)) return ctx.reply('❌ Token ya en uso.');
      const count = get('SELECT COUNT(*) AS n FROM clones WHERE dueno=?', ctx.from.id).n;
      if (count >= 2) { esperando.delete(ctx.from.id); return editarMsg(ctx.chat.id, st.promptMsgId, '🚫 Ya tienes 2 clones (límite).', teclado2([{ text: '🔙 Volver', callback_data: 'u:clones' }])); }
      try {
        const testBot = new Bot(token);
        const me = await testBot.api.getMe();
        if (!me.is_bot) throw new Error('No es un bot');
        const r = run('INSERT INTO clones(dueno, username, titulo, token_cifrado, activo, creado) VALUES(?,?,?,?,1,?)',
          ctx.from.id, me.username, me.first_name || me.username, cifrado, Date.now());
        const row = get('SELECT * FROM clones WHERE id=?', r.lastInsertRowid);
        esperando.delete(ctx.from.id);
        await editarMsg(ctx.chat.id, st.promptMsgId, `✅ Clon @${me.username} creado y activado.`, teclado2([{ text: '🔙 Mis clones', callback_data: 'u:clones' }]));
        await startCloneBot(row);
      } catch (e) { return ctx.reply('❌ No pude validar el token: ' + e.message); }
      return;
    }

    if (st.tipo === 'ad_new') {
      if (!esSuper(ctx.from.id)) { esperando.delete(ctx.from.id); return; }
      const text = (ctx.message.text || '').trim();
      const parts = text.split('|').map(s => s.trim());
      if (parts.length < 3) return ctx.reply('❌ Usa: Título | Texto | URL | Foto(opcional)');
      const [titulo, texto, urlRaw, fotoRaw] = parts;
      const url = /^https?:\/\//i.test(urlRaw) ? urlRaw : null;
      if (!url) return ctx.reply('❌ URL inválida.');
      run('INSERT INTO ads(titulo, texto, foto, url, activo, orden) VALUES(?,?,?,?,1,0)',
        toUtf8Safe(titulo), toUtf8Safe(texto), fotoRaw || null, url);
      esperando.delete(ctx.from.id);
      sincronizarDirectorio(bot).catch(() => {});
      return editarMsg(ctx.chat.id, st.promptMsgId, '✅ Anuncio creado.', teclado2([{ text: '🔙 Anuncios', callback_data: 'a:ads' }]));
    }

    if (st.tipo === 'global_extras') {
      if (!esSuper(ctx.from.id)) { esperando.delete(ctx.from.id); return; }
      const text = (ctx.message.text || '').trim();
      if (text === '-') {
        setAjuste('global_extras', '');
        esperando.delete(ctx.from.id);
        return editarMsg(ctx.chat.id, st.promptMsgId, '✅ Botones globales vaciados.', teclado2([{ text: '🔙 Volver', callback_data: 'a:global' }]));
      }
      const v = validarExtras(text);
      if (!v.ok) return ctx.reply('❌ Formato inválido. Usa líneas: Texto | URL');
      setAjuste('global_extras', text);
      esperando.delete(ctx.from.id);
      return editarMsg(ctx.chat.id, st.promptMsgId, '✅ Botones globales guardados.', teclado2([{ text: '🔙 Volver', callback_data: 'a:global' }]));
    }

    if (st.tipo === 'dar_creditos') {
      if (!esSuper(ctx.from.id)) { esperando.delete(ctx.from.id); return; }
      const m = (ctx.message.text || '').trim().match(/^(-?\d+)\s+(-?\d+)$/);
      if (!m) return ctx.reply('❌ Usa: ID cantidad');
      const uid = Number(m[1]), cant = Number(m[2]);
      asegurarUsuario(uid);
      const nuevo = addCreditos(uid, cant);
      esperando.delete(ctx.from.id);
      await editarMsg(ctx.chat.id, st.promptMsgId, `✅ Usuario ${uid} ahora tiene ${nuevo} créditos.`, teclado2([{ text: '🔙 Panel', callback_data: 'a:home' }]));
      await bot.api.sendMessage(uid, `💎 Créditos ajustados en ${cant}. Total: ${nuevo}.`).catch(() => {});
      return;
    }

    if (st.tipo === 'ub_cfg') {
      if (!esSuper(ctx.from.id)) { esperando.delete(ctx.from.id); return; }
      const m = (ctx.message.text || '').trim().split('|').map(s => s.trim());
      if (m.length < 3) return ctx.reply('❌ Usa: API_ID | API_HASH | SESSION');
      setAjuste('ub_api_id', m[0]);
      setAjuste('ub_api_hash', m[1]);
      setAjuste('ub_session', m[2]);
      setAjuste('ub_enabled', '1');
      esperando.delete(ctx.from.id);
      await initUserbot();
      return editarMsg(ctx.chat.id, st.promptMsgId, userbotActivo() ? '✅ Userbot conectado.' : '⚠️ Guardado pero sin conexión.', teclado2([{ text: '🔙 Ajustes', callback_data: 'u:settings' }]));
    }

    if (st.tipo === 'editar' && st.campo === 'foto') {
      const { boardId } = st;
      if (media) {
        run('UPDATE botoneras SET foto=? WHERE id=?', media.botonera, boardId);
        esperando.delete(ctx.from.id);
        const b = get('SELECT * FROM botoneras WHERE id=?', boardId);
        return editarMsg(ctx.chat.id, st.promptMsgId, `✅ Foto guardada.\n\n${boardTexto(b)}\n\n✏️ Elige otro campo:`, kbEdit(boardId));
      }
      if (ctx.message.text?.trim() === '-') {
        run('UPDATE botoneras SET foto=NULL WHERE id=?', boardId);
        esperando.delete(ctx.from.id);
        const b = get('SELECT * FROM botoneras WHERE id=?', boardId);
        return editarMsg(ctx.chat.id, st.promptMsgId, `✅ Foto eliminada.\n\n${boardTexto(b)}\n\n✏️ Elige otro campo:`, kbEdit(boardId));
      }
      if (!ctx.message.text) return ctx.reply('🖼️ Envía foto, GIF o video o URL. Usa - para quitarla.');
    }

    const text = ctx.message.text;
    if (!text) return ctx.reply('Envía texto o /cancelar');

    if (st.tipo === 'welcome_text') {
      const key = meta.isClone && meta.cloneId ? 'clone_welcome:' + meta.cloneId : (meta.isClone ? 'bienvenida_clones' : 'bienvenida_texto');
      setAjuste(key, text);
      esperando.delete(ctx.from.id);
      return editarMsg(ctx.chat.id, st.promptMsgId, '✅ Texto actualizado.', teclado2([{ text: '🔙 Bienvenida', callback_data: 'a:welcome' }]));
    }

    if (st.tipo === 'notificar') {
      if (!esSuper(ctx.from.id)) { esperando.delete(ctx.from.id); return; }
      let n = 0;
      for (const { dueno } of all('SELECT DISTINCT dueno FROM canales')) {
        if (await avisar(dueno, text)) n++;
        await pausa(100);
      }
      esperando.delete(ctx.from.id);
      return editarMsg(ctx.chat.id, st.promptMsgId, `📢 Enviado a ${n} usuarios`, teclado2([{ text: '🔙 Panel', callback_data: 'a:home' }]));
    }

    if (st.tipo === 'editar') {
      const { boardId, campo } = st;
      const valRaw = text.trim();
      const regex = CAMPOS[campo];
      if (regex && !regex.test(valRaw)) return ctx.reply(`❌ Valor inválido.\n${ayudaCampo(campo)}\n/cancelar para salir.`);

      if (campo === 'extras') {
        if (valRaw === '-') {
          run('UPDATE botoneras SET extras=NULL WHERE id=?', boardId);
          esperando.delete(ctx.from.id);
          const b = get('SELECT * FROM botoneras WHERE id=?', boardId);
          return editarMsg(ctx.chat.id, st.promptMsgId, `✅ Extras eliminados.\n\n${boardTexto(b)}\n\n✏️ Elige otro campo:`, kbEdit(boardId));
        }
        const v = validarExtras(valRaw);
        if (!v.ok) return ctx.reply('❌ Formato inválido.\n• Uno por fila: Texto | URL\n• Varios en fila: Texto1 | URL1 - Texto2 | URL2\n/cancelar para salir.');
        const bActual = get('SELECT * FROM botoneras WHERE id=?', boardId);
        if ((bActual.formato || 'botones') === 'botones' && v.count > MAX_EXTRAS_INLINE) {
          return ctx.reply(`❌ Máximo ${MAX_EXTRAS_INLINE} botones extra en inline. Enviaste ${v.count}.`);
        }
        run('UPDATE botoneras SET extras=? WHERE id=?', valRaw, boardId);
        esperando.delete(ctx.from.id);
        const b2 = get('SELECT * FROM botoneras WHERE id=?', boardId);
        if ((b2.formato || 'botones') === 'botones') {
          return editarMsg(ctx.chat.id, st.promptMsgId, `✅ Extras guardados (${v.count}).\n\n📍 <b>Posición de extras</b>\nActual: <code>${b2.extras_pos ?? 'end'}</code>`, kbOpciones(boardId, 'extras_pos'));
        }
        return editarMsg(ctx.chat.id, st.promptMsgId, `✅ Extras guardados.\n\n${boardTexto(b2)}\n\n✏️ Elige otro campo:`, kbEdit(boardId));
      }

      let val = valRaw;
      if (campo === 'foto') val = valRaw === '-' ? null : valRaw;
      else if (campo === 'emojis_texto') val = valRaw === '-' ? '' : valRaw;
      else if (['horas', 'fijar', 'autoborrar', 'activa', 'min_subs', 'max_subs'].includes(campo)) val = Number(valRaw);
      else if (campo === 'columnas') val = valRaw === 'intercalar' ? 'intercalar' : Number(valRaw);

      run(`UPDATE botoneras SET ${campo}=? WHERE id=?`, val, boardId);
      if (campo === 'categoria') rotar();
      esperando.delete(ctx.from.id);
      const b = get('SELECT * FROM botoneras WHERE id=?', boardId);
      return editarMsg(ctx.chat.id, st.promptMsgId, `✅ <b>${ETIQUETAS_CAMPO[campo] || campo}</b> guardado.\n\n${boardTexto(b)}\n\n✏️ Elige otro campo:`, kbEdit(boardId));
    }
  });

  bot.catch(e => {
    guardarError('bot.catch', e.error?.message ?? String(e.error));
    console.error(e.error);
  });
}

let ocupado = false;
async function tick() {
  if (ocupado || !mainBot) return;
  ocupado = true;
  try {
    const p = getParts(new Date(), TZ_BOT);
    const fecha = `${p.year}-${p.month}-${p.day}`;
    const hora = `${p.hour}:${p.minute}`;
    const dia = String(new Date(fecha + 'T12:00Z').getUTCDay() || 7);

    if (ajuste('pausa') !== '1') {
      for (const b of all('SELECT * FROM botoneras WHERE activa=1')) {
        if (!b.horarios.split(',').map(s => s.trim()).includes(hora)) continue;
        if (!b.dias.includes(dia)) continue;
        if (b.ultima === fecha + hora) continue;
        run('UPDATE botoneras SET ultima=? WHERE id=?', fecha + hora, b.id);

        for (const [, inst] of runningBots) {
          const m = inst.__meta;
          if (m.isClone && b.clone_id !== m.cloneId) continue;
          if (!m.isClone && b.clone_id !== 0) continue;
          const res = await publicar(inst, b, m);
          const adminRef = ADMINS[0];
          if (adminRef) {
            const who = m.isClone ? '@' + (m.cloneUsername || 'clon') : 'principal';
            await inst.api.sendMessage(adminRef, `🤖 ${esc(b.titulo)} (${who}): ${res}`, { parse_mode: 'HTML' }).catch(() => {});
          }
        }
      }
    }

    for (const [, inst] of runningBots) await borrarVencidos(inst);

    for (const c of all('SELECT * FROM canales WHERE plazo IS NOT NULL AND plazo<=?', Date.now())) {
      if (c.bot_username && c.bot_username !== mainBot.botInfo.username) continue;
      await revisar(mainBot, { ...c });
      const actual = get('SELECT * FROM canales WHERE id=?', c.id);
      if (actual?.plazo) await retirar(mainBot, actual);
    }

    if (Date.now() - Number(ajuste('revision') ?? 0) > 6 * HORA) {
      setAjuste('revision', Date.now());
      for (const c of all("SELECT * FROM canales WHERE estado='aprobado'")) {
        if (c.bot_username && c.bot_username !== mainBot.botInfo.username) continue;
        await revisar(mainBot, c);
        await pausa(150);
      }
    }

    if (ajuste('dia') !== fecha) {
      setAjuste('dia', fecha);
      rotar();
      try {
        const ruta = respaldarDB('data/respaldo.db');
        for (const a of ADMINS) await mainBot.api.sendDocument(a, new InputFile(ruta)).catch(() => {});
      } catch {}
    }
  } catch (e) {
    guardarError('tick', e.message);
    console.error(e);
  } finally { ocupado = false; }
}

async function startCloneBot(cloneRow) {
  const token = decryptToken(cloneRow.token_cifrado);
  if (!token) return;
  const h = hashToken(token);
  if (runningBots.has(h)) return;
  if (token === BOT_TOKEN) return;

  const cloneBot = new Bot(token);
  const meta = {
    isClone: true,
    cloneId: cloneRow.id,
    ownerId: cloneRow.dueno,
    cloneName: cloneRow.titulo || cloneRow.username || 'BoostGram',
    cloneUsername: cloneRow.username
  };
  cloneBot.__meta = meta;

  try {
    setupBot(cloneBot, meta);
    await cloneBot.init();
    runningBots.set(h, cloneBot);

    // Crear botoneras propias del clon con su nombre real
    for (const cat of Object.keys(NOMBRES)) {
      if (!get('SELECT 1 FROM botoneras WHERE categoria=? AND clone_id=?', cat, meta.cloneId)) {
        crear(cat, null, null, meta.cloneId, meta.cloneName);
      }
    }

    cloneBot.start({ allowed_updates: ['message', 'callback_query', 'my_chat_member'] }).catch(async e => {
      guardarError('clone.start:' + cloneRow.id, e.message ?? String(e));
      runningBots.delete(h);
      if (e.error_code === 409) {
        for (const a of ADMINS) await mainBot?.api.sendMessage(a, `⚠️ Conflicto 409 en clon @${cloneRow.username}`).catch(() => {});
      }
    });
    const me = await cloneBot.api.getMe().catch(() => null);
    if (me) {
      run('UPDATE clones SET username=?, titulo=? WHERE id=?', me.username, me.first_name || me.username, cloneRow.id);
      meta.cloneName = me.first_name || me.username || meta.cloneName;
    }
  } catch (e) {
    guardarError('clone.setup:' + cloneRow.id, e.message ?? String(e));
  }
}

// ARRANQUE
mainBot = new Bot(BOT_TOKEN);
mainBot.__meta = { isClone: false, cloneId: 0, ownerId: 0, cloneName: null, cloneUsername: null };
setupBot(mainBot, mainBot.__meta);

await mainBot.init();
mainBotUsername = mainBot.botInfo.username;
setAjuste('main_bot_username', mainBotUsername);
setAjuste('bot_nombre', mainBot.botInfo.first_name || 'BoostGram');
runningBots.set(hashToken(BOT_TOKEN), mainBot);

for (const cat of Object.keys(NOMBRES)) {
  if (!get('SELECT 1 FROM botoneras WHERE categoria=? AND clone_id=0', cat)) {
    crear(cat, null, null, 0, mainBot.botInfo.first_name || 'BoostGram');
  }
}

await initUserbot();

for (const cloneRow of all('SELECT * FROM clones WHERE activo=1')) {
  await startCloneBot(cloneRow);
}

sincronizarDirectorio(mainBot).catch(() => {});
setInterval(async () => {
  const last = Number(ajuste('dir_sync') ?? 0);
  if (Date.now() - last > 10 * 60e3) {
    setAjuste('dir_sync', Date.now());
    await sincronizarDirectorio(mainBot);
  }
}, 60e3);

setInterval(tick, 20e3);
mainBot.start({ allowed_updates: ['message', 'callback_query', 'my_chat_member'] });
console.log('BoostGram en marcha @' + mainBotUsername);
