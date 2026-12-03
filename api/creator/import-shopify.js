// Importer le catalogue d'une boutique Shopify — 2 decembre 2026.
//
// Pourquoi : une marque qui arrive avec 20 ou 25 produits devait tous les
// saisir a la main. La plupart des boutiques Shopify publient leur catalogue
// a l'adresse https://<boutique>/products.json : on le lit, on le traduit au
// format UNEEK, et le panneau createur en fait des BROUILLONS pre-remplis.
//
// Ce fichier N'ECRIT RIEN en base. Chaque brouillon est ensuite complete par
// le createur dans le formulaire habituel, puis soumis par le chemin habituel
// (/api/creator/products) : composition obligatoire, minimum de stock, photos
// par couleur et validation par UNEEK s'appliquent exactement comme pour une
// saisie a la main.
//
// Ce que products.json ne donne PAS : les quantites en stock (seulement
// « disponible / pas disponible »), la devise et la composition. Le createur
// saisit son stock ; la composition est devinee dans la description quand
// elle y figure, et toujours a confirmer.
//
// Deux actions, en POST :
//   { action: "lire",   url: "maboutique.com" }  -> { boutique, produits }
//   { action: "photos", urls: [...] }            -> { urls }  (copie chez UNEEK)
//
// Securite : le serveur va chercher une adresse donnee par un utilisateur.
// On n'accepte donc que du https vers un vrai nom de domaine public (pas
// d'adresse IP, pas de localhost), on suit les redirections a la main en
// verifiant chaque etape, on coupe au bout de quelques secondes et on borne
// la taille de ce qu'on lit. Les photos ne sont copiees que depuis
// cdn.shopify.com.

import { supabaseAdmin } from "../lib/supabase.js";
import { controlerAcces } from "../lib/session.js";
import { limiter } from "../lib/limite.js";
import crypto from "crypto";

const MAX_PRODUITS = 500;
const PAR_PAGE = 250;
const MAX_PHOTOS = 9;            // comme MAX_IMAGES dans creator-v2.html
const DELAI_MS = 10000;
const POIDS_CATALOGUE_MAX = 15_000_000;
const SEAU = "product-images";
const TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const POIDS_PHOTO_MAX = 1_500_000; // meme plafond que api/creator/photo.js

// --- Adresse de la boutique ------------------------------------------------

// "notna.fr", "https://www.notna.fr/collections/all", "x.myshopify.com" :
// on n'en garde que le nom de domaine. null si l'adresse n'est pas acceptable.
export function domaineBoutique(entree) {
  let brut = String(entree == null ? "" : entree).trim();
  if (!brut || brut.length > 300) return null;
  if (!/^[a-z]+:\/\//i.test(brut)) brut = "https://" + brut;
  let u;
  try { u = new URL(brut); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || u.port) return null;
  const hote = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!hote || hote.length > 253) return null;
  if (!/^[a-z0-9.-]+$/.test(hote)) return null;          // pas d'IPv6 ni d'unicode brut
  if (!hote.includes(".")) return null;                   // localhost, noms internes
  if (/^\d+(\.\d+){3}$/.test(hote)) return null;          // adresse IP
  if (/(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(hote)) return null;
  if (hote.split(".").some((p) => !p || p.startsWith("-") || p.endsWith("-"))) return null;
  return hote;
}

// --- Lecture du catalogue ---------------------------------------------------

async function lireJson(url, redirections = 3) {
  let adresse = url;
  for (let i = 0; i <= redirections; i++) {
    const ctrl = new AbortController();
    const minuterie = setTimeout(() => ctrl.abort(), DELAI_MS);
    let rep;
    try {
      rep = await fetch(adresse, {
        redirect: "manual",
        signal: ctrl.signal,
        headers: { accept: "application/json", "user-agent": "UNEEK-import/1.0 (+https://uneek.store)" },
      });
    } finally {
      clearTimeout(minuterie);
    }
    if ([301, 302, 303, 307, 308].includes(rep.status)) {
      const vers = rep.headers && rep.headers.get ? rep.headers.get("location") : null;
      if (!vers) return { statut: rep.status };
      const suivante = new URL(vers, adresse);
      if (suivante.protocol !== "https:" || !domaineBoutique(suivante.hostname)) {
        return { statut: 400 };
      }
      adresse = suivante.toString();
      continue;
    }
    if (!rep.ok) return { statut: rep.status };
    const texte = await rep.text();
    if (texte.length > POIDS_CATALOGUE_MAX) return { statut: 413 };
    try {
      return { statut: 200, json: JSON.parse(texte), adresse };
    } catch {
      return { statut: 415 };
    }
  }
  return { statut: 310 };
}

// Le nom de domaine final (apres redirection vers www., par exemple) est
// celui de la boutique : c'est lui qui sert aux pages suivantes.
async function lireCatalogue(domaine) {
  const tous = [];
  let base = "https://" + domaine;
  for (let page = 1; tous.length < MAX_PRODUITS; page++) {
    const r = await lireJson(base + "/products.json?limit=" + PAR_PAGE + "&page=" + page);
    if (r.statut !== 200) {
      if (page === 1) return { erreur: r.statut };
      break;
    }
    if (!r.json || !Array.isArray(r.json.products)) {
      if (page === 1) return { erreur: 415 };
      break;
    }
    if (page === 1 && r.adresse) base = new URL(r.adresse).origin;
    tous.push(...r.json.products);
    if (r.json.products.length < PAR_PAGE) break;
  }
  return { base, produits: tous.slice(0, MAX_PRODUITS) };
}

// --- Traduction au format UNEEK --------------------------------------------

const NOMS_TAILLE = /^(size|sizes|taille|tailles|talla|taglia|gr(ö|oe)(ß|ss)e|maat|tamaño|tamanho|größe)$/i;
const NOMS_COULEUR = /^(colou?r|colou?rs|couleur|couleurs|farbe|kleur|colore|cor)$/i;

const TAILLES = {
  xs: "XS", "x-small": "XS", "extra small": "XS",
  s: "S", small: "S", petit: "S",
  m: "M", medium: "M", moyen: "M",
  l: "L", large: "L", grand: "L",
  xl: "XL", "x-large": "XL", "extra large": "XL",
  xxl: "XXL", "2xl": "XXL", "xx-large": "XXL", "2x": "XXL",
};
const UNIQUE = /^(one ?size|os|o\/s|tu|t\.u\.?|taille unique|unique|default title|onesize|u|einheitsgr(ö|oe)(ß|ss)e|talla única|taglia unica)$/i;

export function tailleUneek(v) {
  const t = String(v == null ? "" : v).trim();
  if (UNIQUE.test(t)) return "Unique";
  return TAILLES[t.toLowerCase()] || null;
}

const ENTITES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", ecirc: "ê", ocirc: "ô", ucirc: "û", icirc: "î", acirc: "â", euml: "ë", iuml: "ï", deg: "°" };

// Description HTML de Shopify -> texte simple, paragraphes conserves.
export function texteDeHtml(html) {
  return String(html || "")
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, " ")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|li|h[1-6]|tr)\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "- ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&#(\d+);/g, (m, n) => { const c = Number(n); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : " "; })
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => { const c = parseInt(n, 16); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : " "; })
    .replace(/&([a-z]+);/gi, (m, n) => (ENTITES[n.toLowerCase()] !== undefined ? ENTITES[n.toLowerCase()] : m))
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 2000);
}

// "100% coton biologique", "80 % cotton, 20 % polyester" : on reprend les
// morceaux "nombre % matiere", et SEULEMENT si la matiere est un vrai textile.
// Sans cette liste, « Fabriqué à 100 % au Portugal » (vu chez une marque de
// la shortlist) devenait une composition. Rien de trouve -> chaine vide.
const MATIERES = "coton|cotton|algod[oó]n|baumwolle|polyester|poly|[ée]lasthanne|elastane|spandex|lycra|lin|linen|laine|wool|m[ée]rinos|merino|viscose|nylon|polyamide|acrylique|acrylic|cachemire|cashmere|soie|silk|modal|lyocell|tencel|chanvre|hemp|cuir|leather|bambou|bamboo|alpaga|alpaca|mohair|[ée]lastom[eè]re|polyur[ée]thane|polyurethane";
const QUALIFS = "bio|biologique|organique|organic|org[aá]nic[oa]|recycl[ée]e?|recycled|peign[ée]|combed|ring-spun|bross[ée]|brushed|pima|supima|vierge|virgin|d'agneau";
const MOTIF_COMPO = new RegExp(
  "\\b(\\d{1,3}(?:[.,]\\d)?)\\s?%\\s?(?:de\\s+|d['’]\\s?|of\\s+)?((?:" + MATIERES + ")(?:\\s+(?:" + QUALIFS + ")){0,2})(?![A-Za-zÀ-ÿ])",
  "gi");

export function devinerComposition(texte) {
  const t = String(texte || "");
  const vus = [];
  let m;
  MOTIF_COMPO.lastIndex = 0;
  while ((m = MOTIF_COMPO.exec(t)) !== null) {
    const morceau = m[1] + " % " + m[2].replace(/\s+/g, " ").trim();
    if (!vus.includes(morceau)) vus.push(morceau);
    if (vus.length >= 4) break;
  }
  return vus.join(", ").slice(0, 200);
}

export function devinerFabrication(texte) {
  const m = String(texte || "").match(/(?:made in|fabriqu[ée]e?s?\s+(?:à\s*100\s*%\s*)?(?:en|au|aux|à)|hecho en|prodotto in|hergestellt in)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\- ]{1,25})/i);
  if (!m) return "";
  return m[1].split(/[.,;\n]/)[0].trim().replace(/\s+(and|et|with|avec|chaque|each)\b.*$/i, "").slice(0, 60);
}

const CATEGORIES = [
  ["Outerwear", /(jacket|veste|coat|manteau|parka|puffer|doudoune|windbreaker|coupe-vent|blouson|bomber|gilet)/i],
  ["Bottoms", /(pant|pantalon|jean|short|jogger|jogging|trouser|cargo|skirt|jupe|legging|bas\b)/i],
  ["Accessories", /(cap|casquette|hat|chapeau|bonnet|beanie|bag|sac|tote|sock|chaussette|accessor|keychain|porte-cl|belt|ceinture|scarf|écharpe|bijou|jewel|ring|bague|necklace|collier|sticker|poster)/i],
  ["Tops", /(t-?shirt|tee|shirt|chemise|top|hoodie|sweat|crewneck|pull|jumper|sweater|polo|tank|débardeur|maillot|jersey|longsleeve|long sleeve|zip)/i],
];

export function devinerCategorie(p) {
  const sources = [p.product_type, (Array.isArray(p.tags) ? p.tags.join(" ") : p.tags), p.title];
  for (const s of sources) {
    const t = String(s || "");
    if (!t) continue;
    for (const [cat, motif] of CATEGORIES) if (motif.test(t)) return cat;
  }
  return "Tops";
}

// Un produit Shopify -> un brouillon UNEEK. Rien ici n'est enregistre.
export function brouillonDepuisShopify(p, base) {
  const options = Array.isArray(p.options) ? p.options : [];
  const variantes = Array.isArray(p.variants) ? p.variants : [];
  const position = (motif) => {
    const o = options.find((x) => motif.test(String(x && x.name || "").trim()));
    return o ? "option" + (o.position || options.indexOf(o) + 1) : null;
  };
  const cleTaille = position(NOMS_TAILLE);
  const cleCouleur = position(NOMS_COULEUR);
  const autres = options
    .filter((o) => !NOMS_TAILLE.test(String(o.name || "").trim()) && !NOMS_COULEUR.test(String(o.name || "").trim()))
    .filter((o) => !(o.name === "Title" && (o.values || []).length === 1))
    .map((o) => String(o.name || "").slice(0, 40));

  const couleurs = [];
  const tailles = [];
  const inconnues = [];
  const disponibles = {};
  variantes.forEach((v) => {
    const couleur = cleCouleur ? String(v[cleCouleur] || "").trim().slice(0, 40) : "";
    const brute = cleTaille ? v[cleTaille] : (variantes.length === 1 ? "Unique" : null);
    const taille = brute == null ? null : tailleUneek(brute);
    if (couleur && !couleurs.includes(couleur)) couleurs.push(couleur);
    if (taille) {
      if (!tailles.includes(taille)) tailles.push(taille);
    } else if (brute != null && !inconnues.includes(String(brute))) {
      inconnues.push(String(brute).slice(0, 20));
    }
    if (taille && v.available !== false) disponibles[(couleur || "") + "|" + taille] = true;
  });

  // Une taille unique ne se melange pas avec S/M/L.
  const tailleUnique = tailles.length > 0 && tailles.every((t) => t === "Unique");
  const taillesFinales = tailleUnique ? ["Unique"] : tailles.filter((t) => t !== "Unique");

  const prix = variantes
    .map((v) => parseFloat(v.price))
    .filter((n) => isFinite(n) && n > 0);

  // Une photo rattachee aux variantes d'une seule couleur porte cette couleur.
  const couleurDeVariante = {};
  variantes.forEach((v) => { if (cleCouleur) couleurDeVariante[v.id] = String(v[cleCouleur] || "").trim(); });
  const photos = (Array.isArray(p.images) ? p.images : [])
    .filter((im) => im && typeof im.src === "string" && /^https:\/\//.test(im.src))
    .slice(0, MAX_PHOTOS)
    .map((im) => {
      const liees = (im.variant_ids || []).map((id) => couleurDeVariante[id]).filter(Boolean);
      const uniques = [...new Set(liees)];
      return { url: im.src, couleur: uniques.length === 1 ? uniques[0] : null };
    });

  const description = texteDeHtml(p.body_html);
  return {
    cle: String(p.id),
    nom: String(p.title || "").trim().slice(0, 120),
    prix: prix.length ? Math.min(...prix) : null,
    categorie: devinerCategorie(p),
    description,
    composition: devinerComposition(description),
    fabrique: devinerFabrication(description),
    couleurs,
    tailles: taillesFinales,
    tailleUnique,
    taillesInconnues: inconnues,
    autresOptions: autres,
    disponibles,
    photos,
    lien: p.handle ? base + "/products/" + encodeURIComponent(p.handle) : base,
  };
}

// --- Copie des photos -------------------------------------------------------

export function photoAcceptee(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" && u.hostname === "cdn.shopify.com" && !u.port && !u.username;
  } catch { return false; }
}

async function copierPhoto(url, marque) {
  if (!photoAcceptee(url)) return null;
  // Le CDN de Shopify redimensionne a la demande : 1600 px, comme le panneau.
  for (const largeur of [1600, 1200]) {
    const u = new URL(url);
    u.searchParams.set("width", String(largeur));
    const ctrl = new AbortController();
    const minuterie = setTimeout(() => ctrl.abort(), DELAI_MS);
    let rep;
    try {
      rep = await fetch(u.toString(), {
        redirect: "error",
        signal: ctrl.signal,
        headers: { accept: "image/jpeg,image/png,image/webp" },
      });
    } catch {
      return null;
    } finally {
      clearTimeout(minuterie);
    }
    if (!rep.ok) return null;
    const type = String(rep.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!TYPES[type]) return null;
    const binaire = Buffer.from(await rep.arrayBuffer());
    if (!binaire.length) return null;
    if (binaire.length > POIDS_PHOTO_MAX) continue;   // on retente plus petit

    const nom = marque + "/" + Date.now() + "-" + crypto.randomBytes(6).toString("hex") + "." + TYPES[type];
    const { error } = await supabaseAdmin.storage
      .from(SEAU)
      .upload(nom, binaire, { contentType: type, upsert: false, cacheControl: "31536000" });
    if (error) {
      console.error("[import-shopify] depot refuse :", error.message);
      return null;
    }
    const { data } = supabaseAdmin.storage.from(SEAU).getPublicUrl(nom);
    return (data && data.publicUrl) || null;
  }
  return null;
}

// --- Point d'entree -----------------------------------------------------------

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Méthode non autorisée" });
  }

  const acces = controlerAcces(req, { marque: true, nom: "/api/creator/import-shopify" });
  if (!acces.ok) return res.status(401).json({ error: "Non autorisé" });

  // La marque vient du jeton signe, jamais de la requete.
  const marque = (acces.session && acces.session.brand_id)
    || (acces.session && acces.session.admin ? "admin" : null);
  if (!marque) return res.status(403).json({ error: "Aucune marque liée à ce compte" });

  const action = req.body && req.body.action;

  try {
    if (action === "lire") {
      if (limiter(req, res, {
        cle: "import-lire", max: 20, secondes: 600,
        message: "Trop de lectures de catalogue. Réessaie dans quelques minutes.",
      })) return;

      const domaine = domaineBoutique(req.body.url);
      if (!domaine) {
        return res.status(400).json({ error: "Adresse de boutique invalide. Exemple : maboutique.com" });
      }
      let lu;
      try {
        lu = await lireCatalogue(domaine);
      } catch (err) {
        console.warn("[import-shopify] lecture impossible :", domaine, err && err.message);
        return res.status(502).json({ error: "La boutique ne répond pas. Vérifie l'adresse et réessaie." });
      }
      if (lu.erreur) {
        return res.status(422).json({
          error: "Impossible de lire le catalogue de cette boutique. Ce n'est peut-être pas une boutique Shopify, ou son catalogue n'est pas public.",
        });
      }
      const produits = lu.produits.map((p) => brouillonDepuisShopify(p, lu.base)).filter((b) => b.nom);
      return res.status(200).json({ boutique: new URL(lu.base).hostname, produits });
    }

    if (action === "photos") {
      const urls = Array.isArray(req.body.urls) ? req.body.urls.slice(0, MAX_PHOTOS) : [];
      if (!urls.length) return res.status(400).json({ error: "Aucune photo à copier" });
      if (limiter(req, res, {
        cle: "import-photos", max: 40, secondes: 600,
        message: "Trop de photos copiées d'un coup. Réessaie dans quelques minutes.",
      })) return;
      const copies = [];
      for (const url of urls) copies.push(await copierPhoto(url, marque).catch(() => null));
      return res.status(200).json({ urls: copies });
    }

    return res.status(400).json({ error: "Action inconnue" });
  } catch (err) {
    console.error("[import-shopify] erreur :", err && err.message);
    return res.status(500).json({ error: "Erreur pendant l'import" });
  }
}
