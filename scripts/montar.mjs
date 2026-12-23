#!/usr/bin/env node
// Monta TU servidor del walkie en TU cuenta de Vercel. Se puede repetir: sigue donde se quedó.
//   node scripts/montar.mjs                  montar (o volver a publicar)
//   node scripts/montar.mjs --cambiar-llaves  llaves nuevas: las invitaciones antiguas dejan de abrir
//   --nombre walkie-xxxx   --scope tu-equipo   --url https://…   (solo si hacen falta)
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { RAIZ, SERVIDOR, CONFIG, leer, guardar, parar } from './comun.mjs';

const args = process.argv.slice(2);
const opc = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : ''; };
const WIN = process.platform === 'win32';
const scope = opc('--scope');

function vercel(orden, { entrada, callado = true } = {}) {
  const todo = scope ? [...orden, '--scope', scope] : orden;
  const r = spawnSync('vercel', todo, { cwd: RAIZ, encoding: 'utf8', input: entrada, shell: WIN, stdio: callado ? 'pipe' : 'inherit' });
  return { bien: r.status === 0, salida: `${r.stdout || ''}\n${r.stderr || ''}`, stdout: r.stdout || '', falta: r.error?.code === 'ENOENT' };
}
function tuTurno(titulo, orden) {
  console.log(`\nTE TOCA A TI · ${titulo}\n\n  Abre ${WIN ? 'PowerShell' : 'la Terminal'}, pega esto línea a línea y contesta lo que pregunte:\n`);
  console.log(`cd "${RAIZ}"`);
  console.log(`${orden}${scope ? ' --scope ' + scope : ''}`);
  console.log('\nCuando acabe, dile a tu Claude: «ya está». Él vuelve a lanzar el montaje y sigue desde aquí.');
  process.exit(2);
}

// 1 · lo que hace falta
if (Number(process.versions.node.split('.')[0]) < 22) parar(`Tienes Node ${process.version} y hace falta el 22 o más: instálalo desde https://nodejs.org`);
const v = vercel(['--version']);
if (v.falta || !v.bien) parar(`Falta la herramienta de Vercel. Instálala con:  ${WIN ? 'npm install -g vercel' : 'curl -fsSL https://vercel.com/setup.sh | bash'}     , abre un chat nuevo y repite.`);
console.log('✓ Node y la herramienta de Vercel');
if (!vercel(['whoami']).bien) tuTurno('entrar en tu cuenta de Vercel', 'vercel login');
console.log('✓ Dentro de tu cuenta de Vercel');

const antes = leer(SERVIDOR);

// 2 · el proyecto
if (!existsSync(join(RAIZ, '.vercel', 'project.json'))) {
  const nombre = opc('--nombre') || antes.proyecto || 'walkie-' + randomBytes(3).toString('hex');
  vercel(['project', 'add', nombre]);                                  // si ya existe, da igual
  const l = vercel(['link', '--yes', '--project', nombre]);
  if (!l.bien) tuTurno('enlazar la carpeta con un proyecto', `vercel link --yes --project ${nombre}`);
}
const enlazado = JSON.parse(readFileSync(join(RAIZ, '.vercel', 'project.json'), 'utf8'));
const proyecto = enlazado.projectName || opc('--nombre') || antes.proyecto;
console.log(`✓ Proyecto ${proyecto || ''}`);

// 3 · la base de datos (Redis): las condiciones las acepta la persona, no un guion
const variables = () => vercel(['env', 'ls', 'production']).salida;
if (!/\bREDIS_URL\b|\bKV_URL\b|\bUPSTASH_REDIS_URL\b/.test(variables())) {
  tuTurno('crear la base de datos (plan gratis de Upstash) y aceptar sus condiciones', 'vercel integration add upstash/upstash-kv');
}
console.log('✓ Base de datos conectada');

// 4 · las dos llaves de tu servidor (se crean aquí, no se enseñan)
const cambiar = args.includes('--cambiar-llaves');
const token = !cambiar && antes.token ? antes.token : randomBytes(24).toString('base64url');
const secreto = !cambiar && antes.secreto ? antes.secreto : randomBytes(32).toString('base64url');
guardar(SERVIDOR, { ...antes, proyecto, token, secreto });
for (const [nombre, valor] of [['WALKIE_TOKEN', token], ['WALKIE_SECRETO_SALAS', secreto]]) {
  const r = vercel(['env', 'add', nombre, 'production', '--force', '--yes'], { entrada: valor });
  if (!r.bien) parar(`No he podido guardar ${nombre} en Vercel. Lo que ha dicho:\n${r.salida.trim().split('\n').slice(-6).join('\n')}`);
}
console.log('✓ Llaves puestas en tu proyecto (copia en ' + SERVIDOR + ', que no sale de aquí)');

// 5 · publicar
console.log('… publicando (suele tardar un minuto)');
const d = vercel(['--prod', '--yes']);
if (!d.bien) parar(`La publicación ha fallado:\n${d.salida.trim().split('\n').slice(-12).join('\n')}`);
const despliegue = (d.stdout.match(/https:\/\/[a-z0-9.-]+\.vercel\.app/gi) || []).pop();

// 6 · la dirección pública: la del proyecto, no la de este despliegue (esa pide iniciar sesión)
const candidatas = [opc('--url'), antes.url, proyecto && `https://${proyecto}.vercel.app`];
if (despliegue) candidatas.push(...(vercel(['inspect', despliegue]).salida.match(/https:\/\/[a-z0-9.-]+\.vercel\.app/gi) || []).sort((a, b) => a.length - b.length));
let url = '';
for (const c of [...new Set(candidatas.filter(Boolean))]) {
  try {
    const r = await fetch(c.replace(/\/+$/, '') + '/salud', { signal: AbortSignal.timeout(20_000) });
    const s = await r.json();
    if (s && 'bus' in s) { url = c.replace(/\/+$/, ''); break; }
  } catch { /* la siguiente */ }
}
if (!url) parar('Publicado, pero no encuentro la dirección pública. Mírala en vercel.com (tu proyecto › Domains) y repite:  node scripts/montar.mjs --url https://…');

guardar(SERVIDOR, { proyecto, url, token, secreto });
guardar(CONFIG, { ...leer(CONFIG), url, token });
console.log(`✓ Tu walkie está en ${url}`);
if (cambiar) console.log('  Llaves nuevas: las invitaciones que mandaste antes ya no abren.');
console.log('\nAhora compruébalo:  node scripts/comprobar.mjs');
