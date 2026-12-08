// LA LISTE DES COULEURS, ECRITE UNE FOIS.
//
// Avant le 2 octobre 2026, chaque createur tapait ses couleurs a la main.
// Resultat dans la base : red/black/navy pour un produit, gris/noir pour un
// autre, Rouge/blanc/rose pour un troisieme. Trois langues, trois casses, et
// aucune traduction pour le client neerlandais qui lisait "Rouge".
//
// Pire : sizes_stock est range PAR COULEUR ({ noir: { S: 3 } }). Deux
// orthographes de la meme couleur, et le stock se dedouble en silence.
//
// Depuis, le createur choisit dans cette liste. Le code stocke est stable et
// sans accent ; le libelle francais est ce qui s'affiche, et i18n.js le
// traduit comme n'importe quel autre texte du site.

// ===== COULEURS UNEEK — copie de api/lib/couleurs.js =====
// Le garde-fou compare ce bloc, au caractere pres, dans index.html,
// creator-v2.html, admin.html et api/lib/couleurs.js. Ne le modifier qu'ici,
// puis le recopier partout.
var COULEURS_UNEEK = [
  { code: 'noir',        fr: 'Noir',          en: 'Black',         hex: '#121212' },
  { code: 'blanc',       fr: 'Blanc',         en: 'White',         hex: '#FFFFFF' },
  { code: 'ecru',        fr: 'Écru',          en: 'Ecru',          hex: '#F1EADA' },
  { code: 'beige',       fr: 'Beige',         en: 'Beige',         hex: '#D8C6A8' },
  { code: 'gris',        fr: 'Gris',          en: 'Grey',          hex: '#9B9B9B' },
  { code: 'gris-chine',  fr: 'Gris chiné',    en: 'Heather Grey',  hex: '#BDBDBD' },
  { code: 'marron',      fr: 'Marron',        en: 'Brown',         hex: '#6B4A2F' },
  { code: 'rouge',       fr: 'Rouge',         en: 'Red',           hex: '#C8102E' },
  { code: 'bordeaux',    fr: 'Bordeaux',      en: 'Burgundy',      hex: '#6E1A2B' },
  { code: 'rose',        fr: 'Rose',          en: 'Pink',          hex: '#E8A0BF' },
  { code: 'orange',      fr: 'Orange',        en: 'Orange',        hex: '#E8632A' },
  { code: 'jaune',       fr: 'Jaune',         en: 'Yellow',        hex: '#F2C300' },
  { code: 'vert',        fr: 'Vert',          en: 'Green',         hex: '#2E7D4F' },
  { code: 'kaki',        fr: 'Kaki',          en: 'Khaki',         hex: '#6E7245' },
  { code: 'bleu-clair',  fr: 'Bleu clair',    en: 'Light Blue',    hex: '#8FBCE6' },
  { code: 'bleu',        fr: 'Bleu',          en: 'Blue',          hex: '#1F5FA9' },
  { code: 'marine',      fr: 'Bleu marine',   en: 'Navy',          hex: '#1B2A4A' },
  { code: 'violet',      fr: 'Violet',        en: 'Purple',        hex: '#6A4C93' },
  { code: 'argente',     fr: 'Argenté',       en: 'Silver',        hex: '#C2C2C2' },
  { code: 'dore',        fr: 'Doré',          en: 'Gold',          hex: '#C9A227' },
  { code: 'multicolore', fr: 'Multicolore',   en: 'Multicolour',   hex: null }
];

// Ce que les createurs ont deja tape a la main, avant que la liste existe.
// Sans cette table, un produit enregistre en "black" perdrait sa pastille et
// son nom traduit le jour ou on passe a la liste fixe.
var ALIAS_COULEURS = {
  black: 'noir', white: 'blanc', grey: 'gris', gray: 'gris', navy: 'marine',
  red: 'rouge', pink: 'rose', green: 'vert', blue: 'bleu', yellow: 'jaune',
  brown: 'marron', purple: 'violet', silver: 'argente', gold: 'dore',
  beige: 'beige', khaki: 'kaki', burgundy: 'bordeaux', cream: 'ecru',
  zwart: 'noir', wit: 'blanc', grijs: 'gris', rood: 'rouge', groen: 'vert',
  blauw: 'bleu', schwarz: 'noir', weiss: 'blanc', grau: 'gris', rot: 'rouge',
  negro: 'noir', blanco: 'blanc', rojo: 'rouge', verde: 'vert', azul: 'bleu',
  'bleu-marine': 'marine', 'gris-chine': 'gris-chine', creme: 'ecru'
};

// 'Blanc', 'BLANC', 'blanc ', 'white' donnent tous 'blanc'. Une valeur
// inconnue est renvoyee telle quelle : un vieux produit garde son texte
// plutot que de disparaitre.
function codeCouleur(v) {
  if (v == null) return null;
  var s = String(v).trim();
  if (!s) return null;
  var k = s.toLowerCase()
    .replace(/[àâä]/g, 'a').replace(/[éèêë]/g, 'e')
    .replace(/[îï]/g, 'i').replace(/[ôö]/g, 'o')
    .replace(/[ùûü]/g, 'u').replace(/ç/g, 'c')
    .replace(/[\s_]+/g, '-');
  for (var i = 0; i < COULEURS_UNEEK.length; i++) {
    if (COULEURS_UNEEK[i].code === k) return k;
  }
  if (Object.prototype.hasOwnProperty.call(ALIAS_COULEURS, k)) return ALIAS_COULEURS[k];
  return s;
}

// Le libelle est TOUJOURS en francais : c'est i18n.js qui le traduit a
// l'affichage, comme tout le reste du site. Rien a maintenir en double.
function libelleCouleur(v) {
  var c = codeCouleur(v);
  for (var i = 0; i < COULEURS_UNEEK.length; i++) {
    if (COULEURS_UNEEK[i].code === c) return COULEURS_UNEEK[i].en;
  }
  // Une couleur inconnue : on la rend telle quelle, mais avec une majuscule,
  // pour qu'un vieux 'navy' reste lisible a cote de 'Navy' et 'Black'.
  if (c == null) return '';
  c = String(c);
  return c.charAt(0).toUpperCase() + c.slice(1);
}

// Une couleur hors liste (8 decembre 2026) : un import Shopify amene des noms
// comme "Navy Blue", "Blue Grey", "Lake Blue", "Dark Green", "Wash Black".
// Avant, leur pastille etait multicolore. On devine la teinte a partir des
// mots du nom ; le NOM affiche ne change pas. Rien trouve : null, et la
// pastille reste multicolore comme avant (ex. "Starry").
var TEINTES_COMPOSEES = [
  ['navy', '#1B2A4A'], ['marine', '#1B2A4A'],
  ['blue grey', '#6B7B8C'], ['blue gray', '#6B7B8C'], ['grey blue', '#6B7B8C'],
  ['gray blue', '#6B7B8C'], ['bleu gris', '#6B7B8C'], ['slate', '#6B7B8C'],
  ['lake', '#3B6E9E'], ['ocean', '#2B5F8A'], ['petrol', '#1F5560'],
  ['sky', '#8FBCE6'], ['light blue', '#8FBCE6'], ['baby blue', '#8FBCE6'], ['bleu clair', '#8FBCE6'],
  ['dark green', '#1F4D33'], ['forest', '#1F4D33'], ['bottle', '#1F4D33'], ['vert fonce', '#1F4D33'],
  ['olive', '#6E7245'], ['sage', '#9CAF88'], ['mint', '#A8DCC4'],
  ['wash black', '#3A3A3A'], ['washed black', '#3A3A3A'], ['faded black', '#3A3A3A'],
  ['vintage black', '#3A3A3A'], ['charcoal', '#3A3A3A'], ['anthracite', '#3A3A3A'],
  ['off white', '#F1EADA'], ['cream', '#F1EADA'], ['ivory', '#F1EADA'],
  ['sand', '#C2B29A'], ['taupe', '#A39382'], ['camel', '#B5835A'], ['chocolate', '#4A2E1F'],
  ['wine', '#6E1A2B'], ['maroon', '#6E1A2B'], ['lilac', '#B9A3D6'], ['lavender', '#B9A3D6']
];
var TEINTES_SIMPLES = {
  black: 'noir', noir: 'noir', white: 'blanc', blanc: 'blanc',
  grey: 'gris', gray: 'gris', gris: 'gris', blue: 'bleu', bleu: 'bleu',
  green: 'vert', vert: 'vert', red: 'rouge', rouge: 'rouge', pink: 'rose', rose: 'rose',
  brown: 'marron', marron: 'marron', yellow: 'jaune', jaune: 'jaune', orange: 'orange',
  purple: 'violet', violet: 'violet', beige: 'beige', khaki: 'kaki', kaki: 'kaki',
  burgundy: 'bordeaux', bordeaux: 'bordeaux', silver: 'argente', gold: 'dore'
};
// Les mots qui nuancent : "Wash Green" est un vert passe, pas un vert vif.
function melangerHex(hex, avec, part) {
  var r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  var m = function (v, w) { var x = Math.round(v * (1 - part) + w * part).toString(16); return x.length < 2 ? '0' + x : x; };
  return '#' + m(r, avec[0]) + m(g, avec[1]) + m(b, avec[2]);
}
function nuancerTeinte(hex, mots) {
  var a = function (liste) { for (var i = 0; i < liste.length; i++) { if (mots.indexOf(liste[i]) !== -1) return true; } return false; };
  if (a(['wash', 'washed', 'faded', 'vintage', 'stone', 'acid', 'dusty', 'muted', 'delave'])) hex = melangerHex(hex, [140, 140, 135], 0.45);
  if (a(['dark', 'deep', 'fonce', 'night'])) hex = melangerHex(hex, [10, 10, 10], 0.35);
  if (a(['light', 'pale', 'ice', 'soft', 'clair', 'pastel'])) hex = melangerHex(hex, [255, 255, 255], 0.45);
  return hex;
}
function teinteDevinee(v) {
  if (v == null) return null;
  var n = ' ' + String(v).toLowerCase()
    .replace(/[àâä]/g, 'a').replace(/[éèêë]/g, 'e')
    .replace(/[^a-z]+/g, ' ').trim() + ' ';
  for (var i = 0; i < TEINTES_COMPOSEES.length; i++) {
    if (n.indexOf(' ' + TEINTES_COMPOSEES[i][0] + ' ') !== -1) return TEINTES_COMPOSEES[i][1];
  }
  // Sinon le DERNIER mot de couleur connu : "Ice Blue" donne bleu.
  var mots = n.trim().split(' ');
  for (var j = mots.length - 1; j >= 0; j--) {
    var code = TEINTES_SIMPLES[mots[j]];
    if (code) {
      for (var k = 0; k < COULEURS_UNEEK.length; k++) {
        if (COULEURS_UNEEK[k].code === code) return nuancerTeinte(COULEURS_UNEEK[k].hex, mots);
      }
    }
  }
  return null;
}

function hexCouleur(v) {
  var c = codeCouleur(v);
  for (var i = 0; i < COULEURS_UNEEK.length; i++) {
    if (COULEURS_UNEEK[i].code === c) return COULEURS_UNEEK[i].hex;
  }
  if (c === 'multicolore') return null;
  return teinteDevinee(c);
}

// La pastille. Le blanc et l'ecru ont besoin d'un contour pour exister sur
// fond blanc ; le multicolore n'a pas de couleur, il a un degrade.
function pastilleCouleur(v, taille) {
  var t = taille || 16;
  var h = hexCouleur(v);
  var fond = h ? ('background:' + h)
    : 'background:conic-gradient(#C8102E,#F2C300,#2E7D4F,#1F5FA9,#6A4C93,#C8102E)';
  return '<span aria-hidden="true" style="display:inline-block;width:' + t + 'px;height:' + t
    + 'px;border-radius:50%;' + fond + ';border:1px solid rgba(0,0,0,0.18);flex:none"></span>';
}
// ===== fin du bloc COULEURS UNEEK =====

export { COULEURS_UNEEK, ALIAS_COULEURS, codeCouleur, libelleCouleur, hexCouleur, pastilleCouleur };
