#!/usr/bin/env node
// Comprueba tu walkie publicado: que contesta, que su base funciona, que sin llave no se entra, que una llave de sala
// solo abre su sala y que un mensaje va y vuelve (usa la sala «prueba-montaje»).
import { necesitaServidor, llaveDeSala } from './comun.mjs';

const s = necesitaServidor();
let mal = 0;
const mira = (bien, texto) => { console.log(`  ${bien ? '✓' : '✗'} ${texto}`); if (!bien) mal++; };
const pide = async (ruta, llave, cuerpo) => {
  const r = await fetch(s.url + ruta, {
    method: cuerpo ? 'POST' : 'GET',
    headers: { ...(llave ? { authorization: 'Bearer ' + llave } : {}), ...(cuerpo ? { 'content-type': 'application/json' } : {}) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined, signal: AbortSignal.timeout(20_000),
  });
  let d = {}; try { d = await r.json(); } catch { /* no es JSON */ }
  return { estado: r.status, d };
};
try {
  const salud = await pide('/salud');
  mira(Boolean(salud.d.ok), 'el servidor contesta y su base de datos funciona');
  mira((await pide('/leer?sala=prueba-montaje&n=1&v=2')).estado === 401, 'sin llave no se puede leer');
  const marca = 'prueba ' + Date.now();
  const sala = llaveDeSala('prueba-montaje', s.secreto);
  mira((await pide('/decir', sala, { sala: 'prueba-montaje', yo: 'comprobador', texto: marca, clave: marca })).estado === 200, 'con la llave de la sala se puede escribir');
  const leido = await pide('/leer?sala=prueba-montaje&n=5&v=2', s.token);
  mira(JSON.stringify(leido.d).includes(marca), 'el mensaje llega al otro lado');
  mira((await pide('/leer?sala=otra-sala&n=1&v=2', sala)).estado === 403, 'esa llave no abre ninguna otra sala');
} catch (e) { mira(false, 'no llego a ' + s.url + ': ' + e.message); }
console.log(mal ? `\n✗ ${mal} comprobación(es) en rojo` : '\n✓ Tu walkie está listo');
process.exit(mal ? 1 : 0);
