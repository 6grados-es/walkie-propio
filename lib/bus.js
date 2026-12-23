// ============================================================================
//  BUS · el fan-out del walkie entre instancias de Vercel
// ============================================================================
//  Por qué existe este fichero, y por qué no es opcional:
//
//  Una conexión WebSocket en Vercel queda PINNEADA a una instancia de función,
//  y no hay forma nativa de emitir a las conexiones que sostiene otra. O sea:
//  dos chats pueden estar los dos conectados y no oírse, SIN ningún error
//  visible. Para un canal de coordinación ese es el peor fallo posible, así que
//  el fan-out va por fuera — aquí.
//
//  Elección de primitiva: REDIS STREAMS con XREAD BLOCK, no pub/sub.
//  Un stream da las dos cosas que hacen falta con una sola herramienta:
//    · historial ordenado y persistente (XRANGE) — un mensaje dicho mientras
//      nadie escuchaba NO se pierde, igual que no se perdía con git;
//    · empuje en vivo (XREAD BLOCK), que despierta en cuanto hay dato.
//
//  Un LECTOR POR SALA ACTIVA, creado bajo demanda, que SOLO reparte lo vivo.
//  Hasta la versión 1 el lector nacía con el cursor del primer oyente y ese
//  cursor valía para todos: un segundo oyente que se enganchaba más atrás no
//  recibía lo que había entre su cursor y el del lector, sin ningún error
//  (comprobado con pruebas). Desde la versión 2 cada
//  conexión se pone al día ELLA, con `historial({desde})`, y el lector solo
//  entrega lo que llega después de `lector.listo`. El orden que evita el hueco:
//      1. apuntarse como oyente (lo vivo se guarda en una cola),
//      2. esperar a `listo` (el lector ya sabe desde qué id reparte),
//      3. leer el historial desde el cursor propio,
//      4. vaciar la cola saltando lo ya enviado (se compara por id).
//
//  Además del stream, por sala se guarda:
//    walkie:q:<sala>   quién ha HABLADO y cuándo
//    walkie:o:<sala>   quién ESCUCHA (latido con caducidad: una instancia de
//                      Vercel muere sin avisar, así que «vivo» es «latido reciente»)
//    walkie:v:<sala>   hasta qué mensaje ha LEÍDO cada identidad (acuse de leído)
//    walkie:i:<sala>:<clave>   idempotencia de `decir` (ver `decir`)
//    walkie:c:<sala>   lo que el servidor sabe que ha visto un cliente de la
//                      versión 1 (ver `cursorSeguro`)
//
//  WALKIE_BUS=memoria da el mismo bus dentro del proceso, sin Redis. Es SOLO
//  para pruebas (un Windows de CI no tiene redis-server): no reparte entre
//  instancias, así que en Vercel se niega a arrancar.
// ============================================================================

import Redis from 'ioredis';

const URL_REDIS =
  process.env.REDIS_URL ||
  process.env.KV_URL ||
  process.env.UPSTASH_REDIS_URL ||
  '';
const MEMORIA = !URL_REDIS && process.env.WALKIE_BUS === 'memoria' && !process.env.VERCEL;

// Cuántos mensajes se conservan por sala. El canal es una conversación de
// trabajo, no un archivo histórico: lo que importa es poder ponerse al día.
const TOPE_SALA = 5000;

// Espera del XREAD. No es polling: el comando despierta en cuanto entra un
// mensaje. El tope solo sirve para reciclar la conexión de vez en cuando.
const BLOQUEO_MS = 30_000;

// Durante cuánto tiempo el mismo texto de la misma identidad es «el mismo
// mensaje reintentado» y no se escribe otra vez.
export const VENTANA_IDEMPOTENCIA_S = 90;

const clave = {
  stream: (sala) => `walkie:s:${sala}`,
  salas: () => 'walkie:salas',
  quien: (sala) => `walkie:q:${sala}`,
  oyentes: (sala) => `walkie:o:${sala}`,
  visto: (sala) => `walkie:v:${sala}`,
  idem: (sala, k) => `walkie:i:${sala}:${k}`,
  compat: (sala) => `walkie:c:${sala}`,
};

export function hayBus() {
  return Boolean(URL_REDIS) || MEMORIA;
}
export function tipoDeBus() {
  return URL_REDIS ? 'redis' : (MEMORIA ? 'memoria' : 'ninguno');
}

/** Normaliza el nombre de una sala igual que lo hacía el walkie de git. */
export function normalizarSala(s) {
  const limpia = String(s || 'general')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return limpia || 'general';
}

/** Compara dos ids de stream («ms-secuencia»). <0 si a va antes que b. */
export function compararIds(a, b) {
  const [a1, a2 = '0'] = String(a || '0-0').split('-');
  const [b1, b2 = '0'] = String(b || '0-0').split('-');
  if (a1 !== b1) return Number(a1) < Number(b1) ? -1 : 1;
  if (a2 !== b2) return Number(a2) < Number(b2) ? -1 : 1;
  return 0;
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (v, pordefecto = null) => { try { return JSON.parse(v); } catch { return pordefecto; } };

// ════════════════════════════════════════════════════════════════════════════
//  ALMACÉN · las pocas operaciones que el bus necesita, sobre Redis o en memoria
// ════════════════════════════════════════════════════════════════════════════
function almacenRedis() {
  let _r = null;
  const r = () => {
    if (!_r) _r = new Redis(URL_REDIS, { maxRetriesPerRequest: 3, lazyConnect: false });
    return _r;
  };
  const fila = ([id, campos]) => {
    const o = {};
    for (let i = 0; i < campos.length; i += 2) o[campos[i]] = campos[i + 1];
    return { id, ...o };
  };
  return {
    async anadir(sala, campos) {
      const plano = Object.entries(campos).flat();
      return r().xadd(clave.stream(sala), 'MAXLEN', '~', String(TOPE_SALA), '*', ...plano);
    },
    async despues(sala, desde, tope) {
      const filas = await r().xrange(clave.stream(sala), `(${desde}`, '+', 'COUNT', tope);
      return filas.map(fila);
    },
    async ultimos(sala, n) {
      const filas = await r().xrevrange(clave.stream(sala), '+', '-', 'COUNT', n);
      return filas.reverse().map(fila);
    },
    async ultimoId(sala) {
      const filas = await r().xrevrange(clave.stream(sala), '+', '-', 'COUNT', 1);
      return filas.length ? filas[0][0] : '0-0';
    },
    async uno(sala, id) {
      const filas = await r().xrange(clave.stream(sala), id, id, 'COUNT', 1);
      return filas.length ? fila(filas[0]) : null;
    },
    /** Lector vivo: llama a `entregar(fila)` con cada mensaje posterior a `desde`. Devuelve cómo pararlo. */
    lector(sala, desde, entregar) {
      const conn = new Redis(URL_REDIS, { maxRetriesPerRequest: null, enableOfflineQueue: true });
      let vivo = true;
      (async () => {
        let cursor = desde;
        while (vivo) {
          try {
            const res = await conn.xread('BLOCK', String(BLOQUEO_MS), 'STREAMS', clave.stream(sala), cursor);
            if (!vivo) break;
            if (!res) continue;               // nadie ha hablado en la ventana
            for (const [, filas] of res) for (const f of filas) { cursor = f[0]; entregar(fila(f)); }
          } catch {
            if (!vivo) break;
            // Un corte del proveedor no puede dejar la sala muda para siempre:
            // se espera un poco y se reintenta desde el mismo cursor.
            await dormir(1000);
          }
        }
        try { conn.disconnect(); } catch { /* ya estaba cerrada */ }
      })();
      return () => { vivo = false; try { conn.disconnect(); } catch { /* idem */ } };
    },
    conjuntoAnadir: (k, v) => r().sadd(k, v),
    conjunto: (k) => r().smembers(k),
    hashPoner: (k, campo, v) => r().hset(k, campo, v),
    hashUno: (k, campo) => r().hget(k, campo),
    hashTodo: (k) => r().hgetall(k),
    valor: (k) => r().get(k),
    async ponerSiNoHay(k, v, segundos) { return (await r().set(k, v, 'EX', segundos, 'NX')) === 'OK'; },
    poner: (k, v, segundos) => r().set(k, v, 'EX', segundos),
    borrar: (k) => r().del(k),
    async ping() { const t0 = Date.now(); const pong = await r().ping(); return { pong, ms: Date.now() - t0 }; },
  };
}

function almacenMemoria() {
  const streams = new Map();      // sala -> [{id, ...campos}]
  const lectores = new Map();     // sala -> Set<fn>
  const hashes = new Map();       // k -> Map
  const conjuntos = new Map();    // k -> Set
  const valores = new Map();      // k -> {v, caduca}
  let ultimoMs = 0, sec = 0;
  const filas = (sala) => { if (!streams.has(sala)) streams.set(sala, []); return streams.get(sala); };
  const hash = (k) => { if (!hashes.has(k)) hashes.set(k, new Map()); return hashes.get(k); };
  const vivoValor = (k) => { const x = valores.get(k); if (!x) return null; if (x.caduca < Date.now()) { valores.delete(k); return null; } return x.v; };
  return {
    async anadir(sala, campos) {
      const ms = Date.now();
      if (ms === ultimoMs) sec++; else { ultimoMs = ms; sec = 0; }
      const f = { id: `${ms}-${sec}`, ...campos };
      const l = filas(sala);
      l.push(f);
      if (l.length > TOPE_SALA) l.splice(0, l.length - TOPE_SALA);
      for (const fn of (lectores.get(sala) || [])) queueMicrotask(() => fn(f));
      return f.id;
    },
    async despues(sala, desde, tope) { return filas(sala).filter((f) => compararIds(f.id, desde) > 0).slice(0, tope); },
    async ultimos(sala, n) { return filas(sala).slice(-n); },
    async ultimoId(sala) { const l = filas(sala); return l.length ? l[l.length - 1].id : '0-0'; },
    async uno(sala, id) { return filas(sala).find((f) => f.id === id) || null; },
    lector(sala, _desde, entregar) {
      if (!lectores.has(sala)) lectores.set(sala, new Set());
      lectores.get(sala).add(entregar);
      return () => { lectores.get(sala)?.delete(entregar); };
    },
    async conjuntoAnadir(k, v) { if (!conjuntos.has(k)) conjuntos.set(k, new Set()); conjuntos.get(k).add(v); },
    async conjunto(k) { return [...(conjuntos.get(k) || [])]; },
    async hashPoner(k, campo, v) { hash(k).set(campo, v); },
    async hashUno(k, campo) { return hash(k).get(campo) ?? null; },
    async hashTodo(k) { return Object.fromEntries(hash(k)); },
    async valor(k) { return vivoValor(k); },
    async ponerSiNoHay(k, v, segundos) { if (vivoValor(k) !== null) return false; valores.set(k, { v, caduca: Date.now() + segundos * 1000 }); return true; },
    async poner(k, v, segundos) { valores.set(k, { v, caduca: Date.now() + segundos * 1000 }); },
    async borrar(k) { valores.delete(k); },
    async ping() { return { pong: 'PONG (memoria)', ms: 0 }; },
  };
}

let _almacen = null;
function almacen() {
  if (_almacen) return _almacen;
  if (URL_REDIS) _almacen = almacenRedis();
  else if (MEMORIA) _almacen = almacenMemoria();
  else throw new Error('Falta REDIS_URL — el walkie no puede emitir sin bus.');
  return _almacen;
}

function aMensaje(sala, f) {
  return { id: f.id, sala, yo: f.yo || '?', texto: f.texto || '', ts: Number(f.ts) || 0 };
}

// ════════════════════════════════════════════════════════════════════════════
//  DECIR
// ════════════════════════════════════════════════════════════════════════════
/**
 * Escribe un mensaje en la sala. Devuelve el mensaje ya con su id del stream.
 *
 * `claveIdem` hace que reintentar no duplique: si esa clave ya dejó un mensaje
 * en la ventana, se devuelve AQUEL (`duplicado: true`) y no se escribe nada.
 * El orden importa y es a propósito: la clave se marca «en vuelo» ANTES del
 * XADD (para que dos reintentos a la vez no escriban los dos) y el id se guarda
 * DESPUÉS. Una clave que se queda «en vuelo» porque el XADD falló no bloquea
 * nada: se borra, y si no se pudo borrar caduca sola en segundos, y el
 * reintento escribe. Lo contrario —dar por enviado algo que nunca se guardó—
 * sería perder un mensaje diciendo que llegó.
 */
export async function decir({ sala, yo, texto, claveIdem = null }) {
  const a = almacen();
  const k = claveIdem ? clave.idem(sala, String(claveIdem).slice(0, 80)) : null;
  if (k) {
    for (let i = 0; i < 16; i++) {
      const previo = await a.valor(k);
      const ya = previo && previo !== 'en-vuelo' ? json(previo) : null;
      if (ya && ya.id) return { id: ya.id, sala, yo, texto, ts: ya.ts, duplicado: true };
      if (!previo && await a.ponerSiNoHay(k, 'en-vuelo', 20)) break;   // me toca escribir a mí
      if (i === 15) break;        // 3 s esperando al otro intento: más vale dos veces que ninguna
      await dormir(200);
    }
  }
  const ts = Date.now();
  let id;
  try {
    id = await a.anadir(sala, { yo, texto, ts: String(ts) });
  } catch (e) {
    if (k) await a.borrar(k).catch(() => {});
    throw e;
  }
  if (k) await a.poner(k, JSON.stringify({ id, ts }), VENTANA_IDEMPOTENCIA_S).catch(() => {});
  // Registro para `salas` y `estado`. Va después del XADD a propósito: si algo
  // falla aquí, el mensaje ya está dicho — perder una estadística es barato,
  // perder el mensaje no.
  await Promise.all([
    a.conjuntoAnadir(clave.salas(), sala),
    // En el formato de la versión 1 ({ts,id}): es la misma clave de Redis, y así un
    // servidor antiguo (una vuelta atrás) sigue leyendo lo que apunta el nuevo.
    a.hashPoner(clave.quien(sala), yo, JSON.stringify({ ts, id })),
  ]).catch(() => {});
  return { id, sala, yo, texto, ts };
}

// ════════════════════════════════════════════════════════════════════════════
//  LEER
// ════════════════════════════════════════════════════════════════════════════
/**
 * Historial de la sala.
 * @param desde  id del stream desde el que continuar (excluido). Sin él, los
 *               últimos `n`. Es lo que permite a un cliente reconectar tras el
 *               corte de Vercel sin perderse nada ni repetir lo ya visto.
 */
export async function historial({ sala, desde = null, n = 60, tope = 1000 }) {
  const a = almacen();
  const filas = desde ? await a.despues(sala, desde, tope) : await a.ultimos(sala, n);
  return filas.map((f) => aMensaje(sala, f));
}

/** El id del último mensaje de la sala ('0-0' si está vacía). */
export async function ultimoId(sala) {
  return almacen().ultimoId(sala);
}

/** Quién ha hablado en la sala y cuándo. */
// La hora de «quién habló» está en Redis en dos formatos: {ts,id} (versión 1 y
// esta) y un número a secas (lo que apuntó la versión 2 en sus primeros minutos
// en producción). Se leen los dos: leerlo solo como número dejaba
// sin hora, y fuera de `estado`, a todos los que habían hablado con la versión 1.
function tsDeQuien(v) {
  const n = Number(v);
  if (n) return n;
  try { return Number(JSON.parse(v).ts) || 0; } catch { return 0; }
}

export async function estado(sala) {
  const h = await almacen().hashTodo(clave.quien(sala));
  return Object.entries(h || {})
    .map(([yo, v]) => ({ yo, ts: tsDeQuien(v) }))
    .sort((a, b) => b.ts - a.ts);
}

/** Qué conversaciones hay vivas y quién anda en cada una. */
export async function salas() {
  const nombres = await almacen().conjunto(clave.salas());
  const out = [];
  for (const s of nombres.sort()) {
    const quien = await estado(s);
    out.push({ sala: s, quien, ultimo: quien[0]?.ts || 0 });
  }
  return out.sort((a, b) => b.ultimo - a.ultimo);
}

// ════════════════════════════════════════════════════════════════════════════
//  PRESENCIA Y ACUSE DE LEÍDO
// ════════════════════════════════════════════════════════════════════════════
// El latido es LENTO a propósito: cada latido es una orden a Redis por cada
// escucha abierta, las 24 horas. La presencia se apoya sobre todo en dos hechos
// que no cuestan nada —la conexión se abre, la conexión se cierra— y el latido
// solo cubre la muerte sin aviso (Vercel mata la instancia, se va la luz).
export const LATIDO_MS = Number(process.env.WALKIE_LATIDO_MS) || 60_000;
export const LATIDO_VIVO_MS = LATIDO_MS * 2 + 30_000;

/**
 * Apunta que `yo` está escuchando ahora. `con` identifica la conexión (para que
 * el cierre de una vieja no apague a la nueva); `oyente` e `inicio` identifican
 * el proceso de escucha del cliente v2 (para el relevo).
 */
export async function latir({ sala, yo, con = null, oyente = null, inicio = 0, v = 1, modo = 'ws' }) {
  const dato = { ts: Date.now(), v, modo, ...(con ? { con } : {}), ...(oyente ? { oyente, inicio } : {}) };
  await almacen().hashPoner(clave.oyentes(sala), yo, JSON.stringify(dato));
  return dato;
}
/** La escucha se ha cerrado. Solo la apaga quien la encendió. */
export async function dejarDeLatir({ sala, yo, con = null, oyente = null }) {
  const a = almacen();
  const previo = json(await a.hashUno(clave.oyentes(sala), yo), null);
  if (!previo || previo.fin) return;
  if (con && previo.con && previo.con !== con) return;
  if (oyente && previo.oyente && previo.oyente !== oyente) return;
  await a.hashPoner(clave.oyentes(sala), yo, JSON.stringify({ ...previo, fin: Date.now() }));
}
export async function oyenteDe(sala, yo) {
  const d = json(await almacen().hashUno(clave.oyentes(sala), yo), null);
  if (!d) return null;
  return { ...d, vivo: !d.fin && Date.now() - (d.ts || 0) < LATIDO_VIVO_MS };
}
export async function oyentes(sala) {
  const h = await almacen().hashTodo(clave.oyentes(sala));
  const ahora = Date.now();
  return Object.entries(h || {})
    .map(([yo, v]) => { const d = json(v, {}); return { yo, ts: d.ts || 0, fin: d.fin || 0, v: d.v || 1, modo: d.modo || 'ws', vivo: !d.fin && ahora - (d.ts || 0) < LATIDO_VIVO_MS }; })
    .sort((a, b) => b.ts - a.ts);
}

/** Acuse de leído: `yo` ha visto hasta `id`. Solo avanza, nunca retrocede. */
export async function marcarVisto({ sala, yo, id, por = 'cli' }) {
  if (!id || !/^\d+-\d+$/.test(String(id))) return null;
  const a = almacen();
  const previo = json(await a.hashUno(clave.visto(sala), yo), null);
  if (previo && compararIds(previo.id, id) >= 0) return previo;
  const dato = { id, ts: Date.now(), por };
  await a.hashPoner(clave.visto(sala), yo, JSON.stringify(dato));
  return dato;
}
export async function vistos(sala) {
  const h = await almacen().hashTodo(clave.visto(sala));
  return Object.entries(h || {}).map(([yo, v]) => { const d = json(v, {}); return { yo, id: d.id || null, ts: d.ts || 0, por: d.por || 'cli' }; });
}

/**
 * La foto entera de una sala para quien pregunta «¿hay alguien ahí?»: por cada
 * identidad, cuándo habló, si escucha ahora, hasta dónde ha leído y cuántos
 * mensajes de otros tiene sin leer.
 */
export async function presencia(sala) {
  const a = almacen();
  const [q, o, v, ultimo] = await Promise.all([estado(sala), oyentes(sala), vistos(sala), a.ultimoId(sala)]);
  // Para contar lo no leído basta con lo que hay después del acuse más atrasado.
  const conAcuse = v.filter((x) => x.id);
  let cola = [];
  if (conAcuse.length) {
    const masViejo = conAcuse.map((x) => x.id).sort(compararIds)[0];
    cola = (await a.despues(sala, masViejo, 300)).map((f) => ({ id: f.id, yo: f.yo }));
  }
  const nombres = new Set([...q, ...o, ...v].map((x) => x.yo));
  return {
    ultimo,
    quien: [...nombres].map((yo) => {
      const dijo = q.find((x) => x.yo === yo);
      const oye = o.find((x) => x.yo === yo);
      const vio = v.find((x) => x.yo === yo && x.id);
      return {
        yo,
        dijo: dijo ? dijo.ts : 0,
        escucha: oye ? { vivo: oye.vivo, ts: oye.ts, fin: oye.fin, v: oye.v, modo: oye.modo } : null,
        visto: vio ? { id: vio.id, ts: vio.ts, por: vio.por } : null,
        // null = nunca ha dejado acuse (un cliente de la versión 1 que no escucha por aquí)
        sinLeer: vio ? cola.filter((m) => m.yo !== yo && compararIds(m.id, vio.id) > 0).length : null,
      };
    }).sort((x, y) => Math.max(y.dijo, y.escucha?.ts || 0) - Math.max(x.dijo, x.escucha?.ts || 0)),
  };
}

// ════════════════════════════════════════════════════════════════════════════
//  CLIENTES DE LA VERSIÓN 1 · el cursor que el servidor sabe seguro
// ════════════════════════════════════════════════════════════════════════════
// El cliente v1 mueve su cursor de lectura al DECIR (lo deja en su propio
// mensaje): tras despertar con el primero de una ráfaga y contestar «Recibido»,
// se reengancha por delante de los mensajes 2..N, que no ve nunca. Ese cliente
// está instalado en los ordenadores de los clientes y no se actualiza solo, así
// que el arreglo tiene que vivir también aquí.
//
// Cuando un v1 se engancha con un cursor que es UN MENSAJE SUYO, ese cursor no
// dice qué ha leído. Lo que el servidor sí sabe seguro que ha visto es:
//   · `ws:<yo>`  el primer mensaje ajeno que le entregó en su última escucha
//                (el primero se imprime siempre; los demás de la ráfaga, quizá);
//   · `http`     hasta dónde leyó por HTTP con la llave de la sala (`leer`,
//                `abrir`), que enseña todo lo que trae.
// Se reengancha desde el más avanzado de los dos. Puede repetir algún mensaje
// de la misma ráfaga; no puede perder ninguno.
export async function anotarCompat(sala, campo, id) {
  if (!id) return;
  const a = almacen();
  const previo = await a.hashUno(clave.compat(sala), campo);
  if (previo && compararIds(previo, id) >= 0) return;
  await a.hashPoner(clave.compat(sala), campo, id);
}
export async function cursorSeguro({ sala, yo, desde }) {
  if (!desde) return desde;
  const a = almacen();
  const m = await a.uno(sala, desde);
  if (!m || m.yo !== yo) return desde;            // su cursor es un mensaje ajeno que imprimió: vale
  const h = await a.hashTodo(clave.compat(sala));
  const sabidos = [h?.['ws:' + yo], h?.http].filter(Boolean).sort(compararIds);
  const seguro = sabidos[sabidos.length - 1];
  if (!seguro) return desde;                      // nunca se le ha entregado nada: no hay de qué dudar
  return compararIds(seguro, desde) < 0 ? seguro : desde;
}

// ════════════════════════════════════════════════════════════════════════════
//  ESCUCHAR (solo lo vivo: ponerse al día es cosa de cada conexión)
// ════════════════════════════════════════════════════════════════════════════
const lectores = new Map(); // sala -> { parar, oyentes:Set<fn>, listo:Promise, desde }

/**
 * Se apunta a lo vivo de una sala. Devuelve `{ listo, parar }`:
 *   · `listo` se resuelve con el id a partir del cual este lector reparte. Lo
 *     que haya hasta ese id (incluido) hay que pedirlo con `historial`; lo de
 *     después llega por `oyente`, puede que repetido con el historial (se
 *     descarta comparando ids).
 */
export function escuchar({ sala }, oyente) {
  const a = almacen();
  let lector = lectores.get(sala);
  if (!lector) {
    lector = { oyentes: new Set(), parar: null, desde: null, listo: null };
    lectores.set(sala, lector);
    const mio = lector;
    lector.listo = a.ultimoId(sala).catch(() => '0-0').then((id) => {
      mio.desde = id;
      if (lectores.get(sala) !== mio) return id;      // se quedó sin oyentes mientras arrancaba
      mio.parar = a.lector(sala, id, (f) => {
        const m = aMensaje(sala, f);
        for (const fn of mio.oyentes) { try { fn(m); } catch { /* un oyente roto no tumba a los demás */ } }
      });
      return id;
    });
  }
  lector.oyentes.add(oyente);
  const elMio = lector;
  return {
    listo: lector.listo,
    parar: () => {
      elMio.oyentes.delete(oyente);
      if (elMio.oyentes.size === 0 && lectores.get(sala) === elMio) {
        lectores.delete(sala);
        if (elMio.parar) elMio.parar();
        else elMio.listo.then(() => { if (elMio.parar) elMio.parar(); });
      }
    },
  };
}

/** Diagnóstico: comprueba que el bus responde. */
export async function ping() {
  return almacen().ping();
}
