// Lo que comparten los guiones. Nunca imprimen una llave.
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';

export const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DIR = process.env.WALKIE_DIR || join(homedir(), '.config', 'walkie-propio');
export const SERVIDOR = join(DIR, 'servidor.json');   // llave maestra y secreto: NO salen de este ordenador
export const CONFIG = join(DIR, 'config.json');       // lo que lee el walkie

export const leer = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; } };
export function guardar(f, dato) {
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, typeof dato === 'string' ? dato : JSON.stringify(dato, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(f, 0o600); } catch { /* Windows */ }
}
export function normalizarSala(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}
export const llaveDeSala = (sala, secreto) =>
  `sala.${sala}.` + createHmac('sha256', secreto).update('walkie-sala:' + sala).digest('base64url').slice(0, 32);
export function parar(msg) { console.error('✗ ' + msg); process.exit(1); }
export function necesitaServidor() {
  if (!existsSync(SERVIDOR)) parar('Aún no has montado tu servidor. Primero:  node scripts/montar.mjs');
  const s = leer(SERVIDOR);
  if (!s.url || !s.token || !s.secreto) parar('El montaje quedó a medias. Repite:  node scripts/montar.mjs');
  return s;
}
