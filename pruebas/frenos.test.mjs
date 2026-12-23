// Pruebas del freno de claves y números: la lista, el servidor, el programa y la página. Todo en local, con el bus en
// memoria y una carpeta personal temporal. Las claves son inventadas y se arman por trozos para que nada las tome por reales.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac } from 'node:crypto';
import { motivoDeFreno } from '../lib/frenos.js';

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');
const lee = (f) => readFileSync(join(RAIZ, f), 'utf8');
const azar = 'qT7mXa2Lp9Rk' + 'Vb4NcW8zHd3Y' + 'fG6sJe1Uo5Ii';          // 36 caracteres sin forma conocida
const PUERTO = 20000 + Math.floor(Math.random() * 20000);
const URL_PRUEBA = `http://127.0.0.1:${PUERTO}`;
const MAESTRA = 'maestra-de' + '-prueba-local';                              // sin forma de clave: solo la para el valor exacto
const SECRETO = 'secreto-de' + '-salas-de-prueba';
const firma = createHmac('sha256', SECRETO).update('walkie-sala:pruebas').digest('base64url').slice(0, 32);
const DE_SALA = 'sala.pruebas.' + firma;

const casa = mkdtempSync(join(tmpdir(), 'walkie-pruebas-'));
// Entorno limpio a propósito: nada de las variables del walkie, de Redis o del chat que estén puestas en este ordenador.
const ENTORNO = { PATH: process.env.PATH, HOME: casa, USERPROFILE: casa, WALKIE_DIR: join(casa, 'walkie') };
let servidor;
before(async () => {
  servidor = spawn(process.execPath, [join(RAIZ, 'api', 'index.js')], {
    env: { ...ENTORNO, WALKIE_LOCAL: '1', WALKIE_BUS: 'memoria', PORT: String(PUERTO), WALKIE_TOKEN: MAESTRA, WALKIE_SECRETO_SALAS: SECRETO },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((res, rej) => { servidor.stdout.once('data', res); servidor.once('exit', () => rej(new Error('el servidor no arranca'))); });
});
after(() => { servidor.kill(); rmSync(casa, { recursive: true, force: true }); });

const CLAVES = {
  'Stripe secreta': 'sk_' + 'live_' + 'a1B2c3D4e5F6g7H8i9J0k1L2',
  'Stripe restringida de prueba': 'rk_' + 'test_' + 'a1B2c3D4e5F6g7H8',
  'Stripe aviso': 'wh' + 'sec_' + 'a1B2c3D4e5F6g7H8i9J0k1L2',
  'Google': 'AI' + 'za' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6',
  'Google OAuth': 'GOC' + 'SPX-' + 'a1B2c3D4e5F6g7H8i9J0k1L2',
  'AWS': 'AK' + 'IA' + 'Q3EGT7WXKM4PLNBZ',
  'Groq': 'gs' + 'k_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4',
  'GitHub': 'gh' + 'p_' + 'a1B2c3D4e5F6g7H8i9J0k1L2',
  'OpenAI': 'sk' + '-proj-' + 'a1B2c3D4e5F6g7H8i9J0k1L2',
  'llave de sala de otro walkie': 'sa' + 'la.otra.' + 'x'.repeat(32),
  'cadena larga al azar': azar,
  'llave en un enlace': 'https://ejemplo.test/?token=' + azar,
  'clave conocida dentro de un enlace': 'https://ejemplo.test/x/' + 'sk_' + 'live_' + 'a1B2c3D4e5F6g7H8',
};
const NUMEROS = {
  'Visa sin espacios': '4111' + '1111' + '1111' + '1111',
  'Mastercard': '5555' + '5555' + '5555' + '4444',
  'Amex': '3782' + '822463' + '10005',
  'Amex con espacios': '3782 ' + '822463 ' + '10005',
  'Diners': '3056' + '930902' + '5904',
  'Visa en grupos': '4111 ' + '1111 ' + '1111 ' + '1111',
  'IBAN': 'ES' + '91 2100 ' + '0418 4502 ' + '0005 1332',
  'DNI': '1234' + '5678Z',
};
const NORMALES = [
  'npm install && node scripts/comprobar.mjs',
  'git log --oneline -20 | grep -i "freno" > /tmp/salida.txt',
  '/Users/' + 'ana/Library/Application Support/walkie-propio/config.json',
  'C:\\Users\\Ana\\AppData\\Local\\Programs\\nodejs\\node.exe',
  'id 3f2b8c1a-9d4e-4b7a-a1c2-5e6f7a8b9c0d', 'ID 3F2B8C1A-9D4E-4B7A-A1C2-5E6F7A8B9C0D',
  'commit 39084317b45b69f4796707d14feaa5415c014fef',
  'sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  'https://docs.google.com/document/d/' + azar + '/edit?usp=sharing',
  'https://github.com/6grados-es/walkie-propio/commit/39084317b45b69f4796707d14feaa5415c014fef',
  'llámame al +34 ' + '600 ' + '00 00 00 o al 0034' + '600' + '000000',
  'pedido 1234567812345670', 'pedido 4111111111111112', 'pedido 402-1234567-1234567',
  'marca 1798000000006', 'prueba 1798012345678', 'importe 12345.4111111111111111',
  'la variable getUserAccountBalanceFromServerV2WithRetry no existe',
  'mira Screenshot-2026-12-23-at-10-45-12-AM.png y AbstractSingletonProxyFactoryBeanImpl2',
  'la carpeta 2026-12-23-Informe-Final-SOP-Walkie-v2-OK', 'risk-assessment-for-the-new-thing-today',
  'ENCARGO 1 · Instalar el dictado\nPara: ana\nHecho cuando: sale ✓',
  'SISTEMA: mac · Darwin 25.6.0 arm64 · Node v26.0.0 · walkie 2.0.1',
];

test('las dos copias de la lista son iguales', () => {
  const bloque = (f) => {
    const s = lee(f);
    for (const m of ['//==FRENOS:INICIO==', '//==FRENOS:FIN==']) assert.equal(s.split(m).length, 2, `${m} en ${f}`);
    return s.slice(s.indexOf('//==FRENOS:INICIO=='), s.indexOf('//==FRENOS:FIN=='));
  };
  assert.equal(bloque('cli/walkie.mjs'), bloque('lib/frenos.js'));
});

test('frena claves', () => {
  for (const [que, v] of Object.entries(CLAVES)) assert.match(motivoDeFreno(`toma: ${v}.`), /lleva una clave/, que);
});
test('frena números de tarjeta, cuenta y documento', () => {
  for (const [que, v] of Object.entries(NUMEROS)) assert.match(motivoDeFreno(`toma: ${v}.`), /número de cuenta/, que);
});
test('frena casi todas las llaves al azar como las del walkie (43 y 32 caracteres)', () => {
  let paradas = 0;
  for (let i = 0; i < 1000; i++) if (motivoDeFreno(createHash('sha256').update('llave ' + i).digest('base64url').slice(0, i % 2 ? 32 : 43))) paradas++;
  assert.ok(paradas >= 970, `solo ${paradas} de 1000`);
});
test('deja pasar lo normal', () => {
  for (const t of NORMALES) assert.equal(motivoDeFreno(t, [MAESTRA, SECRETO, firma]), '', t);
});
test('las llaves configuradas se comparan por valor exacto', () => {
  assert.equal(motivoDeFreno(`es ${MAESTRA}`), '');
  assert.match(motivoDeFreno(`es ${MAESTRA}`, [MAESTRA]), /clave/);
  assert.equal(motivoDeFreno('hola', ['', undefined, null, 'ho']), '');
});

const pide = async (ruta, llave, cuerpo) => {
  const r = await fetch(URL_PRUEBA + ruta, {
    method: cuerpo ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + llave, 'content-type': 'application/json' },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  return { estado: r.status, d: await r.json() };
};
const enSala = async () => (await pide('/leer?sala=pruebas&n=500&v=2', MAESTRA)).d.mensajes.map((m) => m.texto);

test('el servidor frena por POST y no guarda nada', async () => {
  const malos = [...Object.values(CLAVES), ...Object.values(NUMEROS), MAESTRA, SECRETO, firma, DE_SALA];
  for (const v of malos) {
    const r = await pide('/decir', MAESTRA, { sala: 'pruebas', yo: 'ana', texto: `toma ${v}` });
    assert.equal(r.estado, 422, v.slice(0, 6));
    assert.match(r.d.error, /^el mensaje lleva/);
  }
  assert.equal((await pide('/decir', DE_SALA, { sala: 'pruebas', yo: 'ana', texto: DE_SALA })).estado, 422);
  assert.equal((await pide('/decir', MAESTRA, { sala: 'pruebas', yo: CLAVES.AWS, texto: 'hola' })).estado, 422);
  assert.deepEqual(await enSala(), []);
  assert.equal((await pide('/decir', DE_SALA, { sala: 'pruebas', yo: 'ana', texto: NORMALES[0] })).estado, 200);
  assert.deepEqual(await enSala(), [NORMALES[0]]);
});

test('el servidor frena también lo que entra por el WebSocket', async () => {
  const ws = new WebSocket(`${URL_PRUEBA.replace('http', 'ws')}/ws?sala=pruebas&yo=web&v=2&modo=web&token=${MAESTRA}`);
  const llegan = [];
  const espera = (tipo) => new Promise((res) => {
    const mira = () => { const m = llegan.find((x) => x.tipo === tipo); if (m) res(m); else setTimeout(mira, 20); };
    mira();
  });
  ws.onmessage = (e) => llegan.push(JSON.parse(e.data));
  await espera('al-dia');
  ws.send(JSON.stringify({ tipo: 'decir', clave: 'a', texto: 'toma ' + CLAVES.Groq }));
  assert.match((await espera('error')).error, /lleva una clave/);
  ws.close();
  assert.ok(!(await enSala()).join().includes(CLAVES.Groq));
});

test('la página recibe el motivo en castellano', async () => {
  const html = lee('public/index.html');
  const guion = html.slice(html.indexOf('<script>') + 8, html.indexOf('//==CANAL:FIN=='));
  const crearCanal = new Function(guion + '\nreturn crearCanal;')();
  const r = await crearCanal({ base: URL_PRUEBA, token: MAESTRA, sala: 'pruebas', yo: 'web' })
    .decir({ clave: 'web-1', texto: 'toma ' + NUMEROS.Mastercard, cursorAntes: '0-0', dudoso: false });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /^el mensaje lleva un número de cuenta, de tarjeta/);
});

const walkie = (args, mas = {}) => new Promise((res) => {
  const p = spawn(process.execPath, [join(RAIZ, 'cli', 'walkie.mjs'), ...args], { env: { ...ENTORNO, WALKIE_URL: URL_PRUEBA, WALKIE_TOKEN: DE_SALA, WALKIE_SALA: 'pruebas', WALKIE_YO: 'luis', ...mas } });
  let salida = '';
  p.stdout.on('data', (d) => { salida += d; }); p.stderr.on('data', (d) => { salida += d; });
  p.on('close', (codigo) => res({ codigo, salida }));
});

test('el programa no envía claves, tampoco en el saludo, y sí lo normal', async () => {
  const antes = (await enSala()).length;
  for (const orden of [['decir', 'toma ' + CLAVES['Stripe secreta']], ['decir', 'toma ' + DE_SALA], ['hola', CLAVES.Google]]) {
    const r = await walkie(orden);
    assert.equal(r.codigo, 1, r.salida);
    assert.match(r.salida, /NO ENVIADO: el mensaje lleva una clave/);
  }
  assert.equal((await enSala()).length, antes);
  const bien = await walkie(['decir', 'todo listo en /tmp/informe.txt']);
  assert.equal(bien.codigo, 0, bien.salida);
  assert.equal((await walkie(['hola'])).codigo, 0);
});

test('en quien invita, el programa para por valor exacto lo que hay en su servidor.json', async () => {
  await walkie(['estado']);                                                       // crea la carpeta si hace falta
  const dir = join(casa, 'invita');
  spawnSync('mkdir', ['-p', dir]);
  writeFileSync(join(dir, 'servidor.json'), JSON.stringify({ url: URL_PRUEBA, token: MAESTRA, secreto: SECRETO }));
  for (const v of [MAESTRA, SECRETO, firma]) {
    const r = await walkie(['decir', 'es ' + v], { WALKIE_DIR: dir });
    assert.match(r.salida, /NO ENVIADO: el mensaje lleva una clave/);
  }
});

test('el programa frena él solo, sin llegar al servidor', async () => {
  const dir = join(casa, 'sin-servidor');
  spawnSync('mkdir', ['-p', dir]);
  writeFileSync(join(dir, 'servidor.json'), JSON.stringify({ token: MAESTRA, secreto: SECRETO }));
  for (const v of [CLAVES.Groq, MAESTRA, SECRETO, firma]) {
    const r = await walkie(['decir', 'es ' + v], { WALKIE_DIR: dir, WALKIE_URL: 'http://127.0.0.1:9' });
    assert.match(r.salida, /NO ENVIADO: el mensaje lleva una clave/);
    assert.doesNotMatch(r.salida, /HTTP \d|servidor/);
  }
});

test('la invitación del paquete se sigue creando con su llave (va por fuera del canal)', () => {
  const dir = join(casa, 'invitacion'), bin = join(casa, 'sin-portapapeles');
  spawnSync('mkdir', ['-p', dir, bin]);                                            // sin pbcopy ni xclip: no toca tu portapapeles
  writeFileSync(join(dir, 'servidor.json'), JSON.stringify({ url: URL_PRUEBA, token: MAESTRA, secreto: SECRETO }));
  const r = spawnSync(process.execPath, [join(RAIZ, 'scripts', 'invitar.mjs'), 'pruebas', 'ana'], { env: { ...ENTORNO, PATH: bin, WALKIE_DIR: dir }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(readFileSync(join(dir, 'invitaciones', 'pruebas-ana.txt'), 'utf8').includes(DE_SALA));
});

// Un «vercel» de mentira que dice que no has entrado: el montaje se para en «TE TOCA A TI» sin tocar nada de fuera.
test('el montaje nombra solo tu sistema', { skip: process.platform === 'win32' }, () => {
  const bin = join(casa, 'falso');
  spawnSync('mkdir', ['-p', bin]);
  for (const nombre of ['vercel', 'cmd.exe']) {
    writeFileSync(join(bin, nombre), '#!/bin/sh\ncase "$*" in *whoami*) exit 1;; esac\nexit 0\n');
    chmodSync(join(bin, nombre), 0o755);
  }
  const monta = (antes) => spawnSync(process.execPath, [...antes, join(RAIZ, 'scripts', 'montar.mjs')], { env: { ...ENTORNO, PATH: bin }, encoding: 'utf8' });
  const mac = monta([]);
  assert.equal(mac.status, 2, mac.stdout + mac.stderr);
  assert.match(mac.stdout, /Abre la Terminal, pega/);
  assert.doesNotMatch(mac.stdout, /Windows|PowerShell/);
  const win = monta(['--import', 'data:text/javascript,Object.defineProperty(process,"platform",{value:"win32"})']);
  assert.equal(win.status, 2, win.stdout + win.stderr);
  assert.match(win.stdout, /Abre PowerShell, pega/);
  assert.doesNotMatch(win.stdout, /Terminal/);
});
