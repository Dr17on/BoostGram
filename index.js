import fs from 'node:fs';
import { Bot, InlineKeyboard, InputFile } from 'grammy';
import { get, all, run, ajuste, setAjuste, guardarError, respaldarDB } from './db.js';
import { asignar, rotar, render, visibles, crear, NOMBRES, esc, MAX_CANALES } from './botoneras.js';

// Cargar .env automáticamente (Node 20.6+ o fallback manual)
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

const { BOT_TOKEN, ADMIN_IDS = '', TEST_CHANNEL_ID, TZ_BOT = 'America/Havana' } = process.env;
if (!BOT_TOKEN) throw new Error('Falta BOT_TOKEN');

const ADMINS = ADMIN_IDS.split(',').map(Number).filter(Boolean);
const bot = new Bot(BOT_TOKEN);

const HORA = 3600e3;
const pausa = ms => new Promise(r => setTimeout(r, ms));
const HTML = { parse_mode: 'HTML' };

async function api(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const s = e.parameters?.retry_after;
      if (!s || i >= 2) throw e;
      await pausa(s * 1000);
    }
  }
}

const avisar = (id, t, extra) => bot.api.sendMessage(id, t, extra).then(() => true, () => false);
const avisarAdmins = (t, extra) => Promise.all(ADMINS.map(a => avisar(a, t, extra)));

async function problema(c, motivo) {
  if (c.plazo) return;
  run('UPDATE canales SET plazo=? WHERE id=?', Date.now() + 24 * HORA, c.id);
  const ok = await avisar(
    c.dueno,
    `⚠️ Problema en "${esc(c.titulo)}": ${motivo}.\nTienes 24 horas para corregirlo o se retirará de BoostGram.`
  );
  if (!ok) {
    await avisarAdmins(`No pude avisar al dueño de "${c.titulo}" (${motivo}).`);
  }
}

function faltantes(m) {
  if (m.status !== 'administrator') return ['ser administrador'];
  return [
    !m.can_post_messages && 'publicar mensajes',
    !m.can_delete_messages && 'eliminar mensajes',
    !m.can_invite_users && 'invitar mediante enlace'
  ].filter(Boolean);
}

async function revisar(c) {
  try {
    const m = await api(() => bot.api.getChatMember(c.id, bot.botInfo.id));
    const f = faltantes(m);
    if (f.length) return await problema(c, 'faltan permisos: ' + f.join(', '));

    const chat = await api(() => bot.api.getChat(c.id));
    const link = chat.username
      ? `https://t.me/${chat.username}`
      : c.link?.includes('/+')
        ? c.link
        : (await api(() => bot.api.createChatInviteLink(c.id))).invite_link;

    const subs = await api(() => bot.api.getChatMemberCount(c.id));

    if (c.plazo) {
      await avisar(c.dueno, `✅ "${esc(c.titulo)}" vuelve a estar activo.`);
      asignar(c.id);
    }

    run(
      'UPDATE canales SET titulo=?, link=?, subs=?, plazo=NULL WHERE id=?',
      chat.title, link, subs, c.id
    );
  } catch (e) {
    guardarError('revisar:' + c.id, e.message);
    if (e.error_code === 403 || /chat not found/i.test(e.description ?? '')) {
      await problema(c, 'el bot fue eliminado o no tiene acceso');
    } else {
      console.error('revisar', c.id, e.message);
    }
  }
}

async function retirar(c) {
  for (const m of all('SELECT msg FROM mensajes WHERE canal=?', c.id)) {
    await bot.api.deleteMessage(c.id, m.msg).catch(() => {});
  }
  run('DELETE FROM mensajes WHERE canal=?', c.id);
  run('DELETE FROM canales WHERE id=?', c.id);
  await bot.api.leaveChat(c.id).catch(() => {});
  await avisar(c.dueno, `❌ "${esc(c.titulo)}" fue retirado de BoostGram.`);
}

async function publicar(b) {
  const { texto, teclado, total } = render(b);
  if (!total) return 'sin canales';

  const prueba = ajuste('prueba') === '1';
  if (prueba && !TEST_CHANNEL_ID) return 'falta TEST_CHANNEL_ID';

  const destinos = prueba ? [{ id: Number(TEST_CHANNEL_ID) }] : visibles(b.id);
  let enviados = 0;

  for (const c of destinos) {
    try {
      const ids = [];

      if (b.foto) {
        try {
          const ph = await api(() => bot.api.sendPhoto(c.id, b.foto));
          ids.push(ph.message_id);
        } catch (e) {
          guardarError('foto:' + c.id, e.message);
        }
      }

      const m = await api(() => bot.api.sendMessage(c.id, texto, {
        ...HTML,
        reply_markup: teclado,
        link_preview_options: { is_disabled: true }
      }));
      ids.push(m.message_id);

      const borrar = b.autoborrar ? Date.now() + (b.horas ?? 10) * HORA : null;
      for (const id of ids) run('INSERT OR REPLACE INTO mensajes VALUES(?,?,?)', c.id, id, borrar);

      if (b.fijar) await bot.api.pinChatMessage(c.id, m.message_id).catch(() => {});
      enviados++;
    } catch (e) {
      guardarError('publicar:' + c.id, e.message);
      console.error('publicar', c.id, e.message);
      if (!prueba) await revisar(c);
    }
    await pausa(100);
  }

  return `${enviados}/${destinos.length} canales`;
}

async function borrarVencidos() {
  for (const m of all('SELECT * FROM mensajes WHERE borrar IS NOT NULL AND borrar<=?', Date.now())) {
    try {
      await api(() => bot.api.deleteMessage(m.canal, m.msg));
    } catch (e) {
      const desc = e.description ?? '';
      if (e.error_code === 400 && /not found|can't be deleted/i.test(desc)) {
        run('UPDATE canales SET borrados=borrados+1 WHERE id=?', m.canal);
        const c = get('SELECT * FROM canales WHERE id=?', m.canal);
        if (c && c.borrados >= 4) {
          run('UPDATE canales SET borrados=0, sancion=? WHERE id=?', Date.now() + 72 * HORA, c.id);
          await avisar(c.dueno, `🚫 "${esc(c.titulo)}" queda sancionado 3 días por borrar publicaciones.`);
        }
      } else {
        guardarError('borrar:' + m.canal, e.message);
      }
    }
    run('DELETE FROM mensajes WHERE canal=? AND msg=?', m.canal, m.msg);
  }
}

const respaldo = async () => {
  try {
    const ruta = respaldarDB('data/respaldo.db');
    for (const a of ADMINS) {
      await bot.api.sendDocument(a, new InputFile(ruta)).catch(() => {});
    }
  } catch (e) {
    guardarError('respaldo', e.message);
  }
};

let ocupado = false;
async function tick() {
  if (ocupado) return;
  ocupado = true;
  try {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: TZ_BOT,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).formatToParts(new Date()).map(x => [x.type, x.value])
    );
    const fecha = `${p.year}-${p.month}-${p.day}`;
    const hora = `${p.hour}:${p.minute}`;
    const dia = String(new Date(fecha + 'T12:00Z').getUTCDay() || 7);

    if (ajuste('pausa') !== '1') {
      for (const b of all('SELECT * FROM botoneras WHERE activa=1')) {
        if (!b.horarios.split(',').map(s => s.trim()).includes(hora)) continue;
        if (!b.dias.includes(dia)) continue;
        if (b.ultima === fecha + hora) continue;

        run('UPDATE botoneras SET ultima=? WHERE id=?', fecha + hora, b.id);
        const res = await publicar(b);
        await avisarAdmins(`🤖 ${b.titulo}: ${res}`);
      }
    }

    await borrarVencidos();

    for (const c of all('SELECT * FROM canales WHERE plazo IS NOT NULL AND plazo<=?', Date.now())) {
      await revisar({ ...c });
      const actual = get('SELECT * FROM canales WHERE id=?', c.id);
      if (actual?.plazo) await retirar(actual);
    }

    if (Date.now() - Number(ajuste('revision') ?? 0) > 6 * HORA) {
      setAjuste('revision', Date.now());
      for (const c of all("SELECT * FROM canales WHERE estado='aprobado'")) {
        await revisar(c);
        await pausa(200);
      }
    }

    if (ajuste('dia') !== fecha) {
      setAjuste('dia', fecha);
      rotar();
      await respaldo();
    }
  } catch (e) {
    guardarError('tick', e.message);
    console.error(e);
  } finally {
    ocupado = false;
  }
}

// Registro de canales
bot.on('my_chat_member', async ctx => {
  if (ctx.chat.type !== 'channel' || ctx.chat.id === Number(TEST_CHANNEL_ID)) return;

  const nuevo = ctx.myChatMember.new_chat_member;
  const c = get('SELECT * FROM canales WHERE id=?', ctx.chat.id);
  if (c) return revisar(c);

  if (nuevo.status !== 'administrator') return;

  run(
    'INSERT INTO canales(id,dueno,titulo) VALUES(?,?,?)',
    ctx.chat.id, ctx.from.id, ctx.chat.title
  );
  await revisar(get('SELECT * FROM canales WHERE id=?', ctx.chat.id));

  await avisar(
    ctx.from.id,
    `¿Registrar "${esc(ctx.chat.title)}"? Elige la categoría:`,
    {
      reply_markup: new InlineKeyboard()
        .text('Público', `cat:${ctx.chat.id}:publico`)
        .text('+18', `cat:${ctx.chat.id}:adultos`)
    }
  );
});

bot.callbackQuery(/^cat:(-?\d+):(publico|adultos)$/, async ctx => {
  const [, id, cat] = ctx.match;
  const r = run(
    "UPDATE canales SET categoria=?, estado='pendiente' WHERE id=? AND dueno=? AND estado='nuevo'",
    cat, id, ctx.from.id
  );
  if (!r.changes) return ctx.answerCallbackQuery('Ya registrado o no es tu canal');

  const c = get('SELECT * FROM canales WHERE id=?', id);
  await avisarAdmins(
    `Nuevo canal: ${c.titulo} (${cat}, ${c.subs} subs)\n${c.link ?? 'sin enlace'}`,
    {
      reply_markup: new InlineKeyboard()
        .text('✅ Aprobar', `ok:${id}`)
        .text('❌ Rechazar', `no:${id}`)
    }
  );
  await ctx.editMessageText('Enviado para aprobación ✅');
});

bot.callbackQuery(/^(ok|no):(-?\d+)$/, async ctx => {
  if (!ADMINS.includes(ctx.from.id)) return ctx.answerCallbackQuery();

  const [, accion, id] = ctx.match;
  const c = get("SELECT * FROM canales WHERE id=? AND estado='pendiente'", id);
  if (!c) return ctx.answerCallbackQuery('Ya procesado');

  if (accion === 'no') {
    await retirar(c);
  } else if (c.plazo || !c.link) {
    return ctx.answerCallbackQuery('Faltan permisos en ese canal');
  } else {
    run("UPDATE canales SET estado='aprobado' WHERE id=?", id);
    asignar(c.id);
    await avisar(c.dueno, `✅ "${esc(c.titulo)}" fue aprobado.`);
  }

  await ctx.editMessageText(`${c.titulo}: ${accion === 'ok' ? 'aprobado' : 'rechazado'}`);
});

bot.command('start', ctx =>
  ctx.reply('🟢 BoostGram\nAñádeme como administrador de tu canal (publicar, eliminar e invitar) para registrarlo.')
);

// Panel de superadmin
const admin = bot.filter(ctx => ctx.chat?.type === 'private' && ADMINS.includes(ctx.from?.id));

const AYUDA = `Panel BoostGram
/botoneras - lista
/ver ID - vista previa
/publicar ID
/diagnostico ID
/editar ID campo valor
/eliminar ID
/rotar  /pausa  /prueba  /respaldo
/notificar texto
/errores - últimos errores

Campos editables:
titulo, descripcion, horarios (10:08,22:08), dias (1=lun..7=dom), horas, formato (texto|botones), columnas (1|2), foto (URL o -), extras (Texto - URL ; ...), fijar (0|1), autoborrar (0|1), activa (0|1), min_subs, max_subs

HTML permitido en titulo/descripcion: <b>negrita</b> <i>cursiva</i> <a href="https://t.me/x">enlace</a>`;

admin.command('panel', ctx => ctx.reply(AYUDA));

admin.command('botoneras', ctx => ctx.reply(
  all('SELECT * FROM botoneras').map(b =>
    `${b.id}. [${b.categoria}] ${b.titulo}: ${visibles(b.id).length}/${MAX_CANALES}, ${b.horarios}, ${b.formato}, ${b.activa ? 'activa' : 'inactiva'}`
  ).join('\n') || 'Sin botoneras'
));

const conBotonera = fn => ctx => {
  const id = Number((ctx.match ?? '').split(' ')[0]);
  const b = get('SELECT * FROM botoneras WHERE id=?', id);
  return b ? fn(ctx, b) : ctx.reply('Indica un ID válido (/botoneras)');
};

admin.command('ver', conBotonera((ctx, b) => {
  const r = render(b);
  if (!r.total) return ctx.reply('Sin canales visibles');
  return ctx.reply(r.texto, { ...HTML, reply_markup: r.teclado });
}));

admin.command('publicar', conBotonera(async (ctx, b) => ctx.reply(await publicar(b))));

admin.command('diagnostico', conBotonera(async (ctx, b) => {
  const canales = all('SELECT * FROM canales WHERE botonera=?', b.id);
  for (const c of canales) await revisar(c);
  const mal = all(
    'SELECT titulo FROM canales WHERE botonera=? AND (plazo IS NOT NULL OR estado!=\'aprobado\')',
    b.id
  );
  await ctx.reply(`Canales: ${canales.length}. Con problemas: ${mal.map(c => c.titulo).join(', ') || 'ninguno'}`);
}));

const CAMPOS = {
  titulo: null,
  descripcion: null,
  horarios: /^([01]\d|2[0-3]):[0-5]\d(,([01]\d|2[0-3]):[0-5]\d)*$/,
  dias: /^[1-7]+$/,
  horas: /^([1-9]|[1-3]\d|4[0-7])$/,
  formato: /^(texto|botones)$/,
  columnas: /^[12]$/,
  foto: null,
  extras: null,
  fijar: /^[01]$/,
  autoborrar: /^[01]$/,
  activa: /^[01]$/,
  min_subs: /^\d+$/,
  max_subs: /^\d+$/,
  categoria: /^(publico|adultos)$/
};

admin.command('editar', conBotonera((ctx, b) => {
  const m = ctx.match.match(/^\d+\s+(\w+)(?:\s+([\s\S]*))?$/) ?? [];
  const campo = m[1];
  let valor = m[2] ?? '';

  if (!Object.hasOwn(CAMPOS, campo ?? '')) return ctx.reply('Campo no válido (/panel)');
  if (CAMPOS[campo] && !CAMPOS[campo].test(valor)) return ctx.reply('Valor no válido');

  if (campo === 'foto' || campo === 'extras') {
    valor = valor.trim() === '-' ? null : valor.trim();
  }

  run(`UPDATE botoneras SET ${campo}=? WHERE id=?`, valor, b.id);
  return ctx.reply('Guardado. Revisa con /ver ' + b.id);
}));

admin.command('eliminar', conBotonera((ctx, b) => {
  const canales = all('SELECT id FROM canales WHERE botonera=?', b.id);
  run('DELETE FROM botoneras WHERE id=?', b.id);
  run('UPDATE canales SET botonera=NULL WHERE botonera=?', b.id);
  for (const c of canales) {
    if (get("SELECT 1 FROM canales WHERE id=? AND estado='aprobado'", c.id)) asignar(c.id);
  }
  return ctx.reply('Eliminada');
}));

const alternar = clave => ctx => {
  const v = ajuste(clave) === '1' ? 0 : 1;
  setAjuste(clave, v);
  return ctx.reply(`${clave}: ${v ? 'ACTIVADA' : 'desactivada'}`);
};

admin.command('pausa', alternar('pausa'));
admin.command('prueba', alternar('prueba'));
admin.command('rotar', ctx => { rotar(); return ctx.reply('Canales mezclados'); });
admin.command('respaldo', async ctx => { await respaldo(); return ctx.reply('Respaldo enviado'); });

admin.command('errores', ctx => {
  const errs = all('SELECT * FROM errores ORDER BY id DESC LIMIT 10');
  return ctx.reply(errs.map(e =>
    `[${new Date(e.fecha).toISOString()}] ${e.contexto}: ${e.mensaje}`
  ).join('\n') || 'Sin errores');
});

admin.command('notificar', async ctx => {
  if (!ctx.match) return ctx.reply('Uso: /notificar texto');
  let n = 0;
  for (const { dueno } of all('SELECT DISTINCT dueno FROM canales')) {
    if (await avisar(dueno, ctx.match)) n++;
    await pausa(100);
  }
  await ctx.reply(`Enviado a ${n} usuarios`);
});

bot.catch(e => {
  guardarError('bot.catch', e.error?.message ?? String(e.error));
  console.error(e.error);
});

// Crear las dos botoneras iniciales si no existen
for (const cat of Object.keys(NOMBRES)) {
  if (!get('SELECT 1 FROM botoneras WHERE categoria=?', cat)) {
    crear(cat);
  }
}

await bot.init();
setInterval(tick, 20e3);
await bot.start({ allowed_updates: ['message', 'callback_query', 'my_chat_member'] });
console.log('BoostGram en marcha');