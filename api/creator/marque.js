// API : /api/creator/marque
// GET  → ce que le createur peut modifier sur SA page publique
// POST → il modifie sa banniere et/ou son texte de presentation
//
// POURQUOI CE FICHIER EXISTE
// Jusqu'ici un createur ne pouvait toucher qu'a ses produits. Sa page de
// marque — la banniere et le texte qui la presentent — n'etait modifiable
// que par Axel, a la main, dans la base. Chaque marque doit pouvoir se
// raconter elle-meme.
//
// CE QU'IL PEUT CHANGER, ET RIEN D'AUTRE
//   image_url       : la banniere
//   banner_position : quelle partie de la photo reste visible
//
// Le texte de presentation a existe du 2 septembre au 2 septembre : Axel l'a
// retire. La colonne "story" reste en base avec ce qui y avait ete ecrit —
// on retire une fonctionnalite, on ne detruit pas de donnee.
// Ni le nom, ni le slug (l'adresse de sa page changerait et tous les liens
// existants casseraient), ni l'e-mail, ni is_active. Le champ est nomme
// explicitement dans la mise a jour : impossible d'en glisser un autre en
// ajoutant une cle dans la requete.
//
// PUBLICATION IMMEDIATE, MAIS JAMAIS SILENCIEUSE
// Le createur publie sans attendre de validation — c'est le choix d'Axel,
// pour que ca reste fluide. En contrepartie, chaque changement declenche un
// e-mail a l'administrateur, avec ce qui a bouge et le lien vers la page.

import { supabaseAdmin } from "../lib/supabase.js";
import { controlerAcces } from "../lib/session.js";
import { limiter } from "../lib/limite.js";
import { paysValide, PAYS_LIVRES, paysExpeditionValide, nomPays } from "../lib/livraison.js";
import { alerteAdmin, esc } from "../lib/email.js";

// VIDEO DE BANNIERE (23 novembre 2026) — facultative, en plus de la photo.
// Trop lourde pour passer par le serveur (Vercel refuse au-dela de 4,5 Mo) :
// le serveur donne au navigateur une adresse d'envoi a usage unique, et la
// video part directement dans le stockage, dossier videos/<marque>/. Le
// serveur verifie ensuite sa taille reelle avant de l'enregistrer.
// 15 secondes (controle dans le panneau) et 15 Mo au plus.
const SEAU = "product-images";
const VIDEO_MAX_OCTETS = 15 * 1024 * 1024;
const VIDEO_TYPES = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };
let videoDisponible = null;   // la colonne banner_video_url existe-t-elle ?

async function lireVideo(brandId) {
  if (videoDisponible === false) return { disponible: false, url: null };
  const r = await supabaseAdmin.from("brands").select("banner_video_url").eq("id", brandId).single();
  if (r.error) {
    if (/banner_video_url|column/i.test(String(r.error.message || ""))) {
      videoDisponible = false;
      return { disponible: false, url: null };
    }
    return { disponible: true, url: null, erreur: r.error };
  }
  videoDisponible = true;
  return { disponible: true, url: (r.data && r.data.banner_video_url) || null };
}

// Adresse publique du dossier video de CETTE marque : rien d'autre n'est
// accepte comme video de banniere.
function prefixeVideo(brandId) {
  const { data } = supabaseAdmin.storage.from(SEAU).getPublicUrl("videos/" + brandId + "/");
  return (data && data.publicUrl) || "";
}

// Une banniere pese lourd : elle est stockee en texte dans la base. Le
// panneau la redimensionne deja avant l'envoi ; ce plafond est le garde-fou
// cote serveur, celui qui ne depend pas du navigateur du createur.
const IMAGE_MAX_OCTETS = 700 * 1024;

const SITE = process.env.SITE_URL || "https://www.uneek.store";

// Les champs qui existent depuis toujours. banner_position est traitee a
// part : elle a ete ajoutee plus tard, et le code doit fonctionner meme si la
// commande SQL n'a pas encore ete passee.
// ship_country (30 septembre 2026) : pays d'ou la marque expedie ses colis.
// Il decide du forfait colis (meme pays que le client ou non).
const CHAMPS = "id, name, slug, tagline, city, year, image_url, ship_country";

// null = on ne sait pas encore, true/false = constate en interrogeant la base.
// Cette memoire ne vit que le temps d'une instance Vercel : si la colonne est
// ajoutee plus tard, une nouvelle instance la trouvera.
let cadrageDisponible = null;

// 0 = on garde le haut de la photo, 50 = le centre, 100 = le bas.
function cadrageValide(v) {
  const n = parseInt(v, 10);
  if (isNaN(n)) return null;
  return Math.max(0, Math.min(100, n));
}

// Distingue "cette colonne n'existe pas" de "cette marque n'existe pas".
// Sans ca, une marque introuvable ferait croire que la colonne manque.
function colonneManquante(error) {
  const m = String((error && error.message) || "").toLowerCase();
  return m.includes("banner_position") || m.includes("column");
}

async function lireMarque(brandId) {
  if (cadrageDisponible !== false) {
    const r = await supabaseAdmin
      .from("brands").select(CHAMPS + ", banner_position").eq("id", brandId).single();
    if (!r.error) { cadrageDisponible = true; return { data: r.data, cadrage: true }; }
    if (!colonneManquante(r.error)) return { data: null, error: r.error, cadrage: true };
    console.warn("[page marque] colonne banner_position absente — cadrage desactive");
    cadrageDisponible = false;
  }
  const r2 = await supabaseAdmin.from("brands").select(CHAMPS).eq("id", brandId).single();
  return { data: r2.data, error: r2.error, cadrage: false };
}

// Accepte une image envoyee par le panneau (data:image/...) ou une adresse
// https deja en base. Tout le reste est refuse : une valeur "javascript:..."
// ou un data:text/html finirait dans un attribut src de la page publique.
function imageAcceptable(v) {
  const s = String(v || "");
  if (!s) return { ok: true, valeur: null };
  if (s.length > IMAGE_MAX_OCTETS) {
    return { ok: false, raison: "L'image est trop lourde. Choisis-en une plus légère." };
  }
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) {
    return { ok: true, valeur: s };
  }
  if (/^https:\/\/[^\s"'<>]+$/.test(s)) return { ok: true, valeur: s };
  return { ok: false, raison: "Format d'image non reconnu." };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();

  const acces = controlerAcces(req, { marque: true, nom: "/api/creator/marque" });
  if (!acces.ok) return res.status(401).json({ error: "Non autorisé" });

  // La marque vient du jeton signe, jamais de la requete. Meme si quelqu'un
  // glissait un autre brand_id dans le corps, il ecrirait sur la sienne.
  const session = acces.session || {};
  const brandId = session.brand_id
    || (session.admin ? (req.query.brand_id || (req.body && req.body.brand_id)) : null);

  if (!brandId) {
    return res.status(400).json({ error: "Aucune marque associée à ce compte" });
  }

  try {
    if (req.method === "GET") {
      const { data, error, cadrage } = await lireMarque(brandId);
      if (error || !data) return res.status(404).json({ error: "Marque non trouvée" });
      const video = await lireVideo(brandId);
      return res.status(200).json({
        ...data,
        banner_video_url: video.url,
        video_disponible: video.disponible,
        banner_position: cadrageValide(data.banner_position) === null ? 50 : cadrageValide(data.banner_position),
        cadrage_disponible: cadrage,
      });
    }

    if (req.method === "POST") {
      // Une banniere par envoi, et les envois sont lourds : on plafonne.
      if (limiter(req, res, {
        cle: "page-marque",
        max: 20,
        secondes: 600,
        message: "Trop de modifications d'affilée. Réessaie dans quelques minutes.",
      })) return;

      const corps = req.body || {};

      // 1) Le panneau demande ou envoyer une video : adresse a usage unique.
      if (corps.action === "preparer_video") {
        const v = await lireVideo(brandId);
        if (!v.disponible) return res.status(503).json({ error: "La vidéo de bannière n'est pas encore activée." });
        const type = String(corps.type || "").toLowerCase();
        const ext = VIDEO_TYPES[type];
        if (!ext) return res.status(400).json({ error: "Format non accepté : envoie une vidéo MP4 (ou MOV, WebM)." });
        const taille = Number(corps.taille) || 0;
        if (taille <= 0 || taille > VIDEO_MAX_OCTETS) {
          return res.status(400).json({ error: "La vidéo dépasse 15 Mo. Raccourcis-la ou compresse-la." });
        }
        const chemin = "videos/" + brandId + "/" + Date.now() + "-"
          + Math.random().toString(36).slice(2, 10) + "." + ext;
        const { data: envoi, error: errEnvoi } = await supabaseAdmin.storage.from(SEAU).createSignedUploadUrl(chemin);
        if (errEnvoi || !envoi || !envoi.signedUrl) {
          console.error("[page marque] adresse d'envoi video impossible :", errEnvoi && errEnvoi.message);
          return res.status(500).json({ error: "Envoi de la vidéo impossible pour le moment." });
        }
        const { data: pub } = supabaseAdmin.storage.from(SEAU).getPublicUrl(chemin);
        return res.status(200).json({ upload_url: envoi.signedUrl, url: pub && pub.publicUrl });
      }

      const { data: avant, error: errAvant, cadrage } = await lireMarque(brandId);
      if (errAvant || !avant) return res.status(404).json({ error: "Marque non trouvée" });

      const maj = {};
      let banniereChangee = false;
      let cadrageChange = false;

      if (Object.prototype.hasOwnProperty.call(corps, "image_url")) {
        const verdict = imageAcceptable(corps.image_url);
        if (!verdict.ok) return res.status(400).json({ error: verdict.raison });
        if (verdict.valeur !== (avant.image_url || null)) {
          maj.image_url = verdict.valeur;
          banniereChangee = true;
        }
      }

      // Le cadrage n'est enregistre que si la base sait le retenir.
      if (cadrage && Object.prototype.hasOwnProperty.call(corps, "banner_position")) {
        const valeur = cadrageValide(corps.banner_position);
        if (valeur !== null) {
          const actuel = cadrageValide(avant.banner_position);
          if (valeur !== (actuel === null ? 50 : actuel)) {
            maj.banner_position = valeur;
            cadrageChange = true;
          }
        }
      }

      // Pays d'expedition : choisi par le createur. Depuis le 9 decembre 2026,
      // n'importe quel pays du monde (paysExpeditionValide) ; avant, seulement
      // les pays livres. Il fixe le forfait colis verse avec chaque commande.
      let paysChange = false;
      if (Object.prototype.hasOwnProperty.call(corps, "ship_country")) {
        const code = paysExpeditionValide(corps.ship_country);
        if (!code) return res.status(400).json({ error: "Pays d'expédition inconnu" });
        if (code !== (avant.ship_country || null)) {
          maj.ship_country = code;
          paysChange = true;
        }
      }

      // 2) Video de banniere : l'adresse d'une video deja envoyee dans SON
      //    dossier, verifiee dans le stockage (existe, taille, type) ; ou
      //    null / "" pour la retirer.
      let videoChangee = false;
      let videoApres = null;
      if (Object.prototype.hasOwnProperty.call(corps, "banner_video_url")) {
        const v = await lireVideo(brandId);
        if (!v.disponible) return res.status(503).json({ error: "La vidéo de bannière n'est pas encore activée." });
        videoApres = v.url;
        const demandee = corps.banner_video_url ? String(corps.banner_video_url) : null;
        if (demandee) {
          const prefixe = prefixeVideo(brandId);
          const nom = prefixe && demandee.indexOf(prefixe) === 0 ? demandee.slice(prefixe.length) : "";
          if (!nom || !/^[0-9]+-[a-z0-9]+\.(mp4|mov|webm)$/.test(nom)) {
            return res.status(400).json({ error: "Adresse de vidéo refusée." });
          }
          const { data: liste, error: errListe } = await supabaseAdmin.storage
            .from(SEAU).list("videos/" + brandId, { search: nom, limit: 5 });
          const fichier = (liste || []).find((f) => f.name === nom);
          if (errListe || !fichier) return res.status(400).json({ error: "Vidéo introuvable : renvoie-la." });
          const octets = Number(fichier.metadata && fichier.metadata.size) || 0;
          const mime = String((fichier.metadata && fichier.metadata.mimetype) || "");
          if (octets > VIDEO_MAX_OCTETS || (mime && mime.indexOf("video/") !== 0)) {
            return res.status(400).json({ error: "Cette vidéo dépasse 15 Mo ou n'est pas une vidéo." });
          }
          if (demandee !== v.url) { maj.banner_video_url = demandee; videoChangee = true; videoApres = demandee; }
        } else if (v.url) {
          maj.banner_video_url = null; videoChangee = true; videoApres = null;
        }
      }

      if (!banniereChangee && !cadrageChange && !paysChange && !videoChangee) {
        const videoActuelle = await lireVideo(brandId);
        return res.status(200).json({
          success: true, inchange: true, ...avant, cadrage_disponible: cadrage,
          banner_video_url: videoActuelle.url, video_disponible: videoActuelle.disponible,
        });
      }

      const champsRendus = CHAMPS + (cadrage ? ", banner_position" : "");
      const { data: apres, error } = await supabaseAdmin
        .from("brands")
        .update(maj)
        .eq("id", brandId)
        .select(champsRendus)
        .single();

      if (error) {
        console.error("Erreur mise a jour page marque :", error.message);
        return res.status(500).json({ error: "Erreur serveur" });
      }

      // L'e-mail ne doit jamais faire echouer la modification : elle est deja
      // enregistree a ce stade, et le createur voit sa page changer.
      try {
        const quoi = [];
        if (banniereChangee) quoi.push(maj.image_url ? "nouvelle bannière" : "bannière retirée");
        if (cadrageChange) quoi.push("cadrage de la bannière ajusté");
        if (paysChange) quoi.push("pays d'expédition : " + nomPays(maj.ship_country));
        if (videoChangee) quoi.push(maj.banner_video_url ? "nouvelle vidéo de bannière" : "vidéo de bannière retirée");

        const lignes = [
          "<strong>" + esc(apres.name) + "</strong>",
          "Modification : " + esc(quoi.join(" · ")),
        ];
        lignes.push('<a href="' + SITE + "/marque/" + encodeURIComponent(apres.slug || "")
          + '">Voir la page</a>');

        await alerteAdmin("Une marque a modifié sa page", lignes, "Ouvrir le panneau admin");
      } catch (err) {
        console.error("[email] alerte page marque ignoree :", err && err.message);
      }

      return res.status(200).json({
        success: true,
        ...apres,
        banner_position: cadrageValide(apres.banner_position) === null ? 50 : cadrageValide(apres.banner_position),
        cadrage_disponible: cadrage,
        banner_video_url: videoApres !== null || videoChangee ? videoApres : (await lireVideo(brandId)).url,
        video_disponible: videoDisponible !== false,
      });
    }

    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    console.error("Creator marque API error:", err);
    return res.status(500).json({ error: "Erreur serveur" });
  }
}
