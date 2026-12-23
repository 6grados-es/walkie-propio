#!/usr/bin/env node
// ¿Ha cambiado el walkie del que salió este paquete? Uso:  node scripts/comprobar-origen.mjs <carpeta del repositorio de origen>
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RAIZ } from './comun.mjs';

const clon = process.argv[2];
if (!clon) { console.error('Uso: node scripts/comprobar-origen.mjs <carpeta del repositorio de origen>'); process.exit(2); }
let cambios = 0;
for (const o of JSON.parse(readFileSync(join(RAIZ, 'ORIGEN.json'), 'utf8')).origen) {
  const lista = execFileSync('git', ['-C', clon, 'diff', '--name-only', o.commit, o.rama, '--', ...o.archivos], { encoding: 'utf8' }).trim();
  if (lista) { cambios++; console.log(`Han cambiado desde ${o.commit}:\n${lista}`); }
}
console.log(cambios ? 'Hay que revisar el paquete.' : '✓ El origen no ha cambiado.');
process.exit(cambios ? 1 : 0);
