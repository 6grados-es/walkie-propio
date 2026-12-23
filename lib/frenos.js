//==FRENOS:INICIO==
// Lo que no viaja por el walkie. Este bloque está igual en cli/walkie.mjs (un solo fichero, se baja sin nada más) y en
// lib/frenos.js (el servidor); `npm test` comprueba que las dos copias no se separen. Reconoce formas conocidas, no todo.
// Claves por su forma: walkie, Vercel, Supabase, JWT, OpenAI y parecidas, GitHub, Stripe, Google, AWS y Groq.
const RE_CLAVE = new RegExp([
  /vcp_[A-Za-z0-9]{20,}/, /sala\.[a-z0-9._-]+\.[A-Za-z0-9_-]{30,}/, /sb_secret_[A-Za-z0-9_-]{10,}/, /sbp_[A-Za-z0-9]{20,}/,
  /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/, /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/, /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/, /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/, /whsec_[A-Za-z0-9]{20,}/,
  /AIza[A-Za-z0-9_-]{30,}/, /GOCSPX-[A-Za-z0-9_-]{20,}/, /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/,
  /(?<![A-Za-z0-9])gsk_[A-Za-z0-9]{20,}/,
].map((r) => r.source).join('|'));
// IBAN, tarjeta (16 cifras en grupos de 4, o 15 en 4-6-5) y DNI/NIE: tampoco viajan.
const RE_BANCO = /\b[A-Z]{2}\d{2}(?:[ -]?\d{4}){4,7}\b|\b(?:\d{4}[ -]){3}\d{4}\b|\b3[47]\d{2}[ -]\d{6}[ -]\d{5}\b|\b\d{8}[- ]?[A-HJ-NP-TV-Z]\b|\b[XYZ]\d{7}[- ]?[A-Z]\b/;
// Tarjeta sin espacios: empieza como una de verdad (Visa, Mastercard, Amex, Diners, Discover, JCB, Maestro), tiene su
// largo y cumple Luhn. Así no se frena cualquier número largo (un pedido, una fecha en milisegundos).
const RE_CIFRAS = /(?<![A-Za-z0-9_])(?<!\d[.,])\d{14,19}(?![A-Za-z0-9_]|[.,]\d)/g;
const RE_EMISOR = /^(?:4\d{15}(?:\d{3})?|(?:5[1-5]\d\d|222[1-9]|22[3-9]\d|2[3-6]\d\d|27[01]\d|2720)\d{12}|3[47]\d{13}|3(?:0[0-5]|[68]\d)\d{11}|(?:6011|65\d\d|64[4-9]\d|35\d\d)\d{12}(?:\d{3})?|(?:50|5[6-9]|6\d)\d{14,17})$/;
function cumpleLuhn(n) {
  let suma = 0;
  for (let i = 0; i < n.length; i++) {
    const d = Number(n[n.length - 1 - i]) * (i % 2 ? 2 : 1);
    suma += d > 9 ? d - 9 : d;
  }
  return suma % 10 === 0;
}
// Cadena larga al azar (la llave maestra, un token sin forma conocida): 32 o más seguidos, con mayúsculas y minúsculas,
// y cambiando de una a otra o a cifra cada muy pocas letras. Un nombre de variable o de archivo va por palabras; un hash
// de git o un UUID no mezcla mayúsculas y minúsculas.
function pareceAzar(t) {
  if (!/[a-z]/.test(t) || !/[A-Z]/.test(t)) return false;
  const trozos = t.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g);
  return trozos.join('').length / trozos.length < 2.6;
}
// De un enlace solo se mira lo que va en un parámetro de llave: las rutas llevan identificadores largos que no son claves.
// (Las formas conocidas y las llaves de este walkie sí se buscan en el enlace entero.)
const sinEnlaces = (texto) => texto.replace(/https?:\/\/[^\s<>"'`]+/gi, (url) => ' ' +
  [...url.matchAll(/[?&#](?:token|key|apikey|api_key|access_token|secret|password)=([^&#\s]+)/gi)].map((m) => m[1]).join(' ') + ' ');
// Devuelve por qué no puede salir el texto, o '' si puede. `llaves` son las ya configuradas: se comparan por valor exacto.
function motivoDeFreno(texto, llaves = []) {
  const suelto = sinEnlaces(texto);
  if (llaves.some((l) => typeof l === 'string' && l.length >= 8 && texto.includes(l)) || RE_CLAVE.test(texto) ||
      (suelto.match(/[A-Za-z0-9_-]{32,}/g) || []).some(pareceAzar)) {
    return 'el mensaje lleva una clave. Por el walkie no se mandan claves: quítala y, si hace falta, que la pase una persona por otra vía.';
  }
  if (RE_BANCO.test(texto) || (suelto.match(RE_CIFRAS) || []).some((n) => RE_EMISOR.test(n) && cumpleLuhn(n))) {
    return 'el mensaje lleva un número de cuenta, de tarjeta o un documento de identidad. Por el walkie no viajan: quítalo y di solo que lo tienes.';
  }
  return '';
}
//==FRENOS:FIN==

export { motivoDeFreno };
