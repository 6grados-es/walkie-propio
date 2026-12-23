// ============================================================================
//  WALKIE · el servidor. Tres operaciones: enviar, escuchar y repartir.
// ============================================================================
//  Escribir va por HTTP (POST /decir) y escuchar por WebSocket (/ws), con
//  sondeo por HTTP donde el WebSocket no pasa. En Vercel la conexión dura como
//  mucho lo que dura la función (300 s): cada mensaje lleva su número y el
//  cliente se reengancha desde el último que vio, sin perder ninguno.
// ============================================================================

import express from 'express';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WebSocketServer } from 'ws';
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import * as bus from '../lib/bus.js';
import { motivoDeFreno } from '../lib/frenos.js';

const AQUI = dirname(fileURLToPath(import.meta.url));
const RAIZ = join(AQUI, '..');

const TOKEN = process.env.WALKIE_TOKEN || '';
const VERSION = 2;

// Un mensaje más largo que esto no se guarda. Hasta la versión 1 se cortaba en
// silencio (`slice`) y quien lo mandaba veía «→ enviado»: cuatro informes de
// informes llegaron sin su final y nadie lo supo hasta leerlos.
const TOPE_TEXTO = 20_000;

// Cuánto se deja viva una conexión antes de cerrarla ORDENADAMENTE. En Vercel
// la función muere al agotar su duración (300 s en Hobby) y el socket se corta
// a lo bruto; cerrando nosotros un poco antes, el cliente se entera por la vía
// normal y se reengancha desde su cursor sin que se note. Bajarlo a unos pocos
// segundos es además la forma de probar la reconexión sin esperar cinco minutos.
const CORTE_MS = Number(process.env.WALKIE_CORTE_MS) || 280_000;

// Cada cuánto dice el servidor «sigo aquí» por el socket. No toca Redis: sirve
// para que el cliente distinga «nadie habla» de «la conexión se ha muerto sin
// cerrarse» (un portátil que cambia de wifi) y se reenganche.
const PULSO_MS = Number(process.env.WALKIE_PULSO_MS) || 25_000;

// Identificador de ESTA instancia de función. Existe para poder responder a la
// única pregunta que decide si el canal funciona: ¿dos conexiones que están en
// instancias distintas se oyen? Sin esto no hay forma de saber siquiera si el
// caso se ha dado, y se acaba dando por buena una prueba que corrió entera
// dentro de la misma instancia.
const INSTANCIA = Math.random().toString(36).slice(2, 8);

const app = express();
app.use(express.json({ limit: '256kb' }));

// ── puerta ──────────────────────────────────────────────────────────────────
// El token viaja en la cabecera cuando quien llama es el CLI, y en la query
// cuando es un WebSocket del navegador (la API del navegador no deja poner
// cabeceras en el handshake). Se aceptan las dos formas a propósito.
function tokenDe(req, url) {
  const cab = req.headers?.authorization || '';
  if (cab.startsWith('Bearer ')) return cab.slice(7).trim();
  const q = url?.searchParams?.get('token');
  return q ? q.trim() : '';
}

// Llaves de SALA: «sala.<sala>.<firma>», con la firma HMAC-SHA256 de la
// sala con WALKIE_SECRETO_SALAS. Abren SOLO esa sala (no listan salas ni entran en otra). El token maestro lo abre todo,
// como siempre. Sin WALKIE_SECRETO_SALAS no hay llaves de sala. Se revocan todas cambiando ese secreto.
const SECRETO_SALAS = process.env.WALKIE_SECRETO_SALAS || '';
export function firmaSala(sala, secreto = SECRETO_SALAS) {
  return createHmac('sha256', secreto).update('walkie-sala:' + sala).digest('base64url').slice(0, 32);
}
function salaDeLlave(t) {
  if (!SECRETO_SALAS || !t.startsWith('sala.')) return null;
  const i = t.lastIndexOf('.');
  const sala = t.slice(5, i), firma = t.slice(i + 1);
  if (!sala || sala !== bus.normalizarSala(sala)) return null;
  const buena = Buffer.from(firmaSala(sala)), dada = Buffer.from(firma);
  return buena.length === dada.length && timingSafeEqual(buena, dada) ? sala : null;
}
// → 'todo' (token maestro o canal abierto), el nombre de la única sala que abre, o null.
function permiso(req, url) {
  if (!TOKEN) return process.env.WALKIE_ABIERTO === 'si' ? 'todo' : null;   // sin llave maestra NO se abre (salvo pedirlo)
  const t = tokenDe(req, url);
  if (t && t === TOKEN) return 'todo';
  return t ? salaDeLlave(t) : null;
}
function autorizado(req, url, sala) {
  const p = permiso(req, url);
  if (p === 'todo') return true;
  return Boolean(p) && sala !== undefined && bus.normalizarSala(sala) === p;
}

function urlDe(req) {
  return new URL(req.url, `http://${req.headers.host || 'localhost'}`);
}

app.use((req, res, next) => {
  // La página y el cliente se sirven sin token: son públicos por diseño (uno
  // pide el token al entrar, el otro es el instalador). Lo que guarda el token
  // es el acceso a la CONVERSACIÓN, no a la puerta.
  const abierto = ['/', '/index.html', '/cli', '/salud', '/favicon.ico'];
  if (abierto.includes(req.path)) return next();
  const p = permiso(req, urlDe(req));
  if (!p) return res.status(401).json({ error: 'token invalido o ausente' });
  if (p !== 'todo') {
    // Llave de sala: solo su sala, y nunca la lista de salas.
    const sala = req.method === 'POST' ? (req.body || {}).sala : req.query.sala;
    if (req.path === '/salas' || bus.normalizarSala(sala) !== p) {
      return res.status(403).json({ error: 'esta llave solo abre la sala ' + p });
    }
  }
  req.permiso = p;
  // Sin bus no hay canal, y conviene decirlo con el código que significa eso.
  // Un 500 genérico acusa al endpoint que se acaba de llamar y manda a buscar el
  // fallo donde no está; 503 con el motivo dentro apunta a lo que hay que
  // arreglar, que es la configuración del proyecto.
  if (!bus.hayBus()) {
    return res.status(503).json({ error: 'el walkie no tiene bus: falta REDIS_URL en el proyecto' });
  }
  next();
});

const limpiaYo = (yo) => String(yo || '').trim().slice(0, 60);
const esId = (v) => typeof v === 'string' && /^\d+-\d+$/.test(v);

function demasiadoLargo(texto) {
  return `el mensaje tiene ${texto.length} caracteres y el tope es ${TOPE_TEXTO}: NO se ha enviado nada. ` +
    'Pártelo en varios mensajes («parte 1/3», «parte 2/3»…) o mándalo con `walkie decir --fichero <ruta>`, que lo parte solo.';
}

// El freno de claves y números, aquí porque por el servidor pasa todo (el cliente, la página y quien llame a mano).
// Por valor exacto: la llave maestra, el secreto de las salas, la llave de esta sala y la que trae quien escribe.
function freno(req, sala, yo, texto) {
  const firma = SECRETO_SALAS ? firmaSala(sala) : '';
  return motivoDeFreno(`${yo}\n${texto}`, [TOKEN, SECRETO_SALAS, firma, tokenDe(req, urlDe(req))]);
}

// ── enviar ──────────────────────────────────────────────────────────────────
app.post('/decir', async (req, res) => {
  const { sala, yo, texto, clave, presencia } = req.body || {};
  if (!limpiaYo(yo)) return res.status(400).json({ error: 'falta "yo"' });
  if (!texto || !String(texto).trim()) return res.status(400).json({ error: 'falta "texto"' });
  const t = String(texto);
  if (t.length > TOPE_TEXTO) return res.status(413).json({ error: demasiadoLargo(t), tope: TOPE_TEXTO, largo: t.length });
  try {
    const s = bus.normalizarSala(sala);
    const motivo = freno(req, s, limpiaYo(yo), t);
    if (motivo) return res.status(422).json({ error: motivo });
    const m = await bus.decir({ sala: s, yo: limpiaYo(yo), texto: t, claveIdem: clave ? String(clave) : null });
    const { duplicado, ...mensaje } = m;
    const out = { ok: true, mensaje, ...(duplicado ? { duplicado: true } : {}) };
    // Quien habla quiere saber si al otro lado hay alguien: se lo decimos en la
    // misma respuesta, sin obligarle a preguntar aparte.
    if (presencia) { try { out.presencia = (await bus.presencia(s)).quien; } catch { /* es un extra */ } }
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── ponerse al día ──────────────────────────────────────────────────────────
app.get('/leer', async (req, res) => {
  try {
    const sala = bus.normalizarSala(req.query.sala);
    const desde = esId(req.query.desde) ? req.query.desde : null;
    const n = Math.min(Number(req.query.n) || 60, 500);
    const tope = Math.min(Number(req.query.tope) || 1000, 2000);
    const mensajes = await bus.historial({ sala, desde, n, tope });
    // Un cliente v1 que lee con la llave de su sala ha visto todo lo que trae
    // esta respuesta: el servidor lo recuerda para `cursorSeguro`. El cliente v2
    // deja su propio acuse (POST /visto) y no pasa por aquí.
    if (req.permiso !== 'todo' && !req.query.v && mensajes.length) {
      bus.anotarCompat(sala, 'http', mensajes[mensajes.length - 1].id).catch(() => {});
    }
    res.json({ sala, mensajes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Acuse de leído: «he enseñado a mi agente hasta este mensaje».
app.post('/visto', async (req, res) => {
  const { sala, yo, id } = req.body || {};
  if (!limpiaYo(yo) || !esId(id)) return res.status(400).json({ error: 'faltan "yo" o "id"' });
  try {
    const v = await bus.marcarVisto({ sala: bus.normalizarSala(sala), yo: limpiaYo(yo), id, por: 'cli' });
    res.json({ ok: true, visto: v });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── relevo: una sola escucha por identidad ──────────────────────────────────
// Dos escuchas con la misma identidad despiertan dos veces con cada mensaje, o
// —peor— escucha una que quedó huérfana de un chat cerrado y contesta nadie.
// Gana SIEMPRE la más nueva: la vieja recibe «relevada» y termina diciéndolo.
async function tomarEscucha({ sala, yo, con = null, oyente, inicio, modo }) {
  const previo = await bus.oyenteDe(sala, yo);
  if (previo && previo.vivo && previo.oyente && previo.oyente !== oyente) {
    const masNueva = previo.inicio > inicio || (previo.inicio === inicio && previo.oyente > oyente);
    if (masNueva) return { relevada: true, por: { inicio: previo.inicio, modo: previo.modo } };
  }
  await bus.latir({ sala, yo, con, oyente, inicio, v: 2, modo });
  return { relevada: false };
}

// Escuchar SIN WebSocket. Una petición hace las tres cosas: trae lo nuevo desde
// el cursor, deja el latido de presencia y dice si esta escucha ha sido relevada.
const ultimoLatidoSondeo = new Map();
app.get('/sondeo', async (req, res) => {
  try {
    const sala = bus.normalizarSala(req.query.sala);
    const yo = limpiaYo(req.query.yo);
    const oyente = String(req.query.oyente || '').slice(0, 40);
    const inicio = Number(req.query.inicio) || 0;
    if (!yo || !oyente) return res.status(400).json({ error: 'faltan "yo" u "oyente"' });
    if (req.query.fin) {
      await bus.dejarDeLatir({ sala, yo, oyente });
      return res.json({ ok: true });
    }
    const k = `${sala}|${yo}|${oyente}`;
    if (Date.now() - (ultimoLatidoSondeo.get(k) || 0) > bus.LATIDO_MS / 2) {
      const r = await tomarEscucha({ sala, yo, oyente, inicio, modo: 'sondeo' });
      if (r.relevada) return res.json({ sala, relevada: true, por: r.por, mensajes: [] });
      ultimoLatidoSondeo.set(k, Date.now());
      if (ultimoLatidoSondeo.size > 2000) ultimoLatidoSondeo.clear();
    }
    const desde = esId(req.query.desde) ? req.query.desde : null;
    const mensajes = desde ? await bus.historial({ sala, desde, tope: 200 }) : [];
    res.json({ sala, mensajes, ultimo: mensajes.length ? mensajes[mensajes.length - 1].id : (desde || await bus.ultimoId(sala)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/estado', async (req, res) => {
  try {
    const sala = bus.normalizarSala(req.query.sala);
    const p = await bus.presencia(sala);
    // `quien` se queda como en la versión 1 (lo lee el cliente antiguo); lo nuevo va aparte.
    const quien = p.quien.filter((x) => x.dijo).map((x) => ({ yo: x.yo, ts: x.dijo })).sort((a, b) => b.ts - a.ts);
    res.json({ sala, quien, presencia: p.quien, ultimo: p.ultimo, ahora: Date.now() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/salas', async (req, res) => {
  try {
    let salas = await bus.salas();
    if (req.query.presencia) {
      salas = await Promise.all(salas.map(async (s) => ({
        ...s,
        escuchan: (await bus.oyentes(s.sala).catch(() => [])).filter((o) => o.vivo).map((o) => o.yo),
      })));
    }
    res.json({ salas, ahora: Date.now() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── diagnóstico ─────────────────────────────────────────────────────────────
// Dice si el bus responde, y NADA del contenido del canal: es la única ruta
// que se mira desde fuera cuando algo va mal.
function versionDelCliente() {
  try { return (/^const VERSION = '([^']+)'/m.exec(readFileSync(join(RAIZ, 'cli', 'walkie.mjs'), 'utf8')) || [])[1] || null; } catch { return null; }
}
app.get('/salud', async (_req, res) => {
  const base = {
    ok: false, bus: bus.hayBus(), protegido: Boolean(TOKEN), version: VERSION,
    cli: versionDelCliente(), tope: TOPE_TEXTO, instancia: INSTANCIA,
    ...(bus.tipoDeBus() === 'memoria' ? { aviso: 'bus EN MEMORIA: solo para pruebas' } : {}),
  };
  if (!bus.hayBus()) return res.status(503).json({ ...base, error: 'sin REDIS_URL' });
  try {
    const p = await bus.ping();
    res.json({ ...base, ok: true, ping_ms: p.ms });
  } catch (e) {
    res.status(503).json({ ...base, error: e.message });
  }
});

// ── el cliente se sirve a sí mismo ──────────────────────────────────────────
// Es lo que hace verdad "cualquiera que se conecte al servidor": para tener el
// walkie no hace falta clonar ningún repo, solo un curl contra esta ruta.
app.get('/cli', (_req, res) => {
  res.type('text/plain; charset=utf-8');
  res.send(readFileSync(join(RAIZ, 'cli', 'walkie.mjs'), 'utf8'));
});

// Sin esto el navegador pide el favicon, cae en la puerta y deja un 401 en la
// consola que no significa nada — y un error falso en el sitio donde se mira
// cuando algo va mal es peor que no tener favicon.
app.get('/favicon.ico', (_req, res) => {
  res.type('image/svg+xml').send(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<text y="26" font-size="26">📻</text></svg>',
  );
});

app.get(['/', '/index.html'], (_req, res) => {
  res.type('text/html; charset=utf-8');
  res.send(readFileSync(join(RAIZ, 'public', 'index.html'), 'utf8'));
});

// Un cuerpo que no cabe o que no es JSON tiene que volver como JSON y con su
// motivo: la página de error de Express se leía en el cliente como «el servidor
// no ha contestado JSON, ¿es la URL del walkie?», que manda a buscar donde no es.
app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: `el mensaje pesa más de 256 KB y el tope son ${TOPE_TEXTO} caracteres: NO se ha enviado nada. Pártelo.`, tope: TOPE_TEXTO });
  }
  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'el cuerpo de la petición no es JSON válido' });
  }
  res.status(500).json({ error: err?.message || 'error' });
});

const server = createServer(app);

// ── escuchar ────────────────────────────────────────────────────────────────
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = urlDe(req);
  if (url.pathname !== '/ws') return socket.destroy();
  if (!autorizado(req, url, url.searchParams.get('sala'))) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, url));
});

// Las escuchas v2 abiertas en ESTA instancia, para relevar al instante a la
// vieja cuando llega una nueva con la misma identidad (entre instancias se
// entera en el siguiente latido).
const escuchasAqui = new Map(); // `${sala}|${yo}` -> Set<{oyente, inicio, relevar}>

wss.on('connection', async (ws, req, url) => {
  // Modo eco: devuelve lo que le mandes y no toca el bus. Existe para separar
  // dos fallos que desde fuera se parecen — «el WebSocket no llega» y «el bus no
  // reparte» — y para poder comprobar el transporte de un despliegue nuevo antes
  // de que exista el Redis.
  if (url.searchParams.get('eco')) {
    ws.send(JSON.stringify({ tipo: 'eco-listo', bus: bus.hayBus(), instancia: INSTANCIA }));
    ws.on('message', (raw) => ws.send(JSON.stringify({ tipo: 'eco', texto: String(raw) })));
    return;
  }

  const sala = bus.normalizarSala(url.searchParams.get('sala'));
  const yo = limpiaYo(url.searchParams.get('yo')) || 'anonimo';
  const desdeCliente = esId(url.searchParams.get('desde')) ? url.searchParams.get('desde') : null;
  const v = Number(url.searchParams.get('v')) || 1;
  const oyente = String(url.searchParams.get('oyente') || '').slice(0, 40);
  const inicio = Number(url.searchParams.get('inicio')) || 0;
  const esWeb = url.searchParams.get('modo') === 'web';
  const conLlave = permiso(req, url) !== 'todo';
  const con = randomBytes(6).toString('hex');

  const enviar = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };

  let ultimoEnviado = null;      // el cursor de ESTA conexión: nada con id menor o igual vuelve a salir
  let alDia = false;
  let primerAjeno = false;
  const cola = [];
  const entregar = (m) => {
    if (ultimoEnviado && bus.compararIds(m.id, ultimoEnviado) <= 0) return;
    ultimoEnviado = m.id;
    enviar({ tipo: 'mensaje', ...m });
    // Lo que un cliente v1 ha visto SEGURO es el primer mensaje ajeno de cada
    // escucha (lo imprime siempre y se va): sirve de acuse y de cursor seguro.
    if (v < 2 && !esWeb && !primerAjeno && m.yo !== yo) {
      primerAjeno = true;
      bus.marcarVisto({ sala, yo, id: m.id, por: 'escucha-v1' }).catch(() => {});
      if (conLlave) bus.anotarCompat(sala, 'ws:' + yo, m.id).catch(() => {});
    }
  };

  // Orden que evita el agujero (ver lib/bus.js): primero se apunta a lo vivo,
  // que se va guardando en una cola; luego se lee el atraso desde el cursor de
  // ESTA conexión; y al final se vacía la cola saltando lo ya enviado.
  const sub = bus.escuchar({ sala }, (m) => { if (alDia) entregar(m); else cola.push(m); });

  let cerrada = false;
  let pulso = null, latido = null, corte = null;
  const clave = `${sala}|${yo}`;
  const yoAqui = { oyente, inicio, relevar: null };
  const limpiar = () => {
    if (cerrada) return;
    cerrada = true;
    clearTimeout(corte); clearInterval(pulso); clearInterval(latido);
    sub.parar();
    escuchasAqui.get(clave)?.delete(yoAqui);
    if (!esWeb) bus.dejarDeLatir({ sala, yo, con }).catch(() => {});
  };
  ws.on('close', limpiar);
  ws.on('error', limpiar);

  const relevar = (por) => {
    enviar({ tipo: 'relevada', por });
    try { ws.close(4001, 'relevada por una escucha mas nueva'); } catch { /* ya cerrada */ }
  };
  yoAqui.relevar = relevar;

  // La web escribe por el mismo socket; el CLI usa POST /decir.
  ws.on('message', async (raw) => {
    let d = {};
    try { d = JSON.parse(String(raw)); } catch { return; }
    if (d.tipo === 'ping') return enviar({ tipo: 'pong' });
    if (d.tipo === 'visto' && esId(d.id)) {
      bus.marcarVisto({ sala, yo, id: d.id, por: 'escucha' }).catch(() => {});
      return;
    }
    if (d.tipo !== 'decir' || !d.texto) return;
    const t = String(d.texto);
    if (t.length > TOPE_TEXTO) return enviar({ tipo: 'error', clave: d.clave || null, error: demasiadoLargo(t) });
    try {
      const motivo = freno(req, sala, limpiaYo(d.yo) || yo, t);
      if (motivo) return enviar({ tipo: 'error', clave: d.clave || null, error: motivo });
      const m = await bus.decir({ sala, yo: limpiaYo(d.yo) || yo, texto: t, claveIdem: d.clave ? String(d.clave) : null });
      enviar({ tipo: 'dicho', clave: d.clave || null, id: m.id, duplicado: Boolean(m.duplicado) });
    } catch (e) {
      enviar({ tipo: 'error', clave: d.clave || null, error: e.message });
    }
  });

  try {
    // Presencia y relevo. La web mira, no escucha: no deja presencia.
    if (!esWeb) {
      if (v >= 2 && oyente) {
        const r = await tomarEscucha({ sala, yo, con, oyente, inicio, modo: 'ws' });
        if (r.relevada) return relevar(r.por);
        if (!escuchasAqui.has(clave)) escuchasAqui.set(clave, new Set());
        for (const otra of escuchasAqui.get(clave)) {
          if (otra.oyente !== oyente && otra.inicio <= inicio) otra.relevar({ inicio, modo: 'ws' });
        }
        escuchasAqui.get(clave).add(yoAqui);
      } else {
        await bus.latir({ sala, yo, con, v: 1, modo: 'ws' });
      }
      latido = setInterval(async () => {
        try {
          if (v >= 2 && oyente) {
            const r = await tomarEscucha({ sala, yo, con, oyente, inicio, modo: 'ws' });
            if (r.relevada) relevar(r.por);
          } else await bus.latir({ sala, yo, con, v: 1, modo: 'ws' });
        } catch { /* un latido perdido no tumba la escucha */ }
      }, bus.LATIDO_MS);
    }

    const base = await sub.listo;
    if (cerrada) return;

    let desde = desdeCliente;
    if (desde && v < 2 && conLlave && !esWeb) {
      try { desde = await bus.cursorSeguro({ sala, yo, desde }); } catch { /* si falla, vale el suyo */ }
    }

    enviar({ tipo: 'hola', sala, yo, desde, instancia: INSTANCIA, v: VERSION });

    if (desde) {
      // El atraso se entrega como «mensaje»: es lo que el cliente no ha visto.
      ultimoEnviado = desde;
      for (;;) {
        const atraso = await bus.historial({ sala, desde: ultimoEnviado, tope: 200 });
        for (const m of atraso) entregar(m);
        if (atraso.length < 200 || cerrada) break;
      }
    } else {
      // Sin cursor, el cliente es nuevo: se le da lo último para que entre con
      // contexto en vez de con la pantalla en blanco. No despierta a nadie.
      const previos = await bus.historial({ sala, n: 40 });
      for (const m of previos) enviar({ tipo: 'previo', ...m });
      ultimoEnviado = previos.length ? previos[previos.length - 1].id : base;
    }
    alDia = true;
    for (const m of cola) entregar(m);
    cola.length = 0;
    if (v >= 2) enviar({ tipo: 'al-dia', ultimo: ultimoEnviado });
  } catch (e) {
    enviar({ tipo: 'error', error: e.message });
    try { ws.close(1011, 'error del bus'); } catch { /* ya cerrada */ }
    return;
  }

  if (v >= 2) pulso = setInterval(() => enviar({ tipo: 'pulso', ts: Date.now() }), PULSO_MS);

  // Cierre ordenado antes de que Vercel mate la función. El código 1012
  // ("service restart") es exactamente lo que está pasando: no es un error, y el
  // cliente lo trata como lo que es — vuelve a engancharse donde se quedó.
  corte = setTimeout(() => {
    try { ws.close(1012, 'fin de la funcion, reengancha'); } catch { /* ya cerrada */ }
  }, CORTE_MS);
  if (cerrada) { clearTimeout(corte); clearInterval(pulso); clearInterval(latido); }
});

// Vercel toma el servidor exportado y le sirve el tráfico. En local, se levanta
// solo — el mismo fichero vale para las dos cosas, así que lo que se prueba
// aquí es literalmente lo que corre allí.
if (process.env.WALKIE_LOCAL) {
  const puerto = Number(process.env.PORT) || 8790;
  server.listen(puerto, () => console.log(`walkie escuchando en http://localhost:${puerto}`));
}

export default server;
