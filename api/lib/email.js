// Point d'envoi unique pour tous les e-mails UNEEK (via Resend).
//
// REGLE ABSOLUE DE CE FICHIER : un e-mail ne doit JAMAIS faire echouer
// l'action metier qui l'a declenche. Si Resend est mal configure, en panne,
// ou si le domaine n'est pas encore verifie, on ecrit dans les logs et on
// continue. Une commande passee reste une commande passee.
//
// Aucune fonction exportee ici ne peut lever d'exception.

const RESEND_URL = "https://api.resend.com/emails";

// Ces trois valeurs sont surchargeables par variable d'environnement Vercel,
// pour pouvoir changer d'adresse sans redeployer de code.
const FROM = process.env.EMAIL_FROM || "UNEEK <contact@uneek.store>";
const REPLY_TO = process.env.EMAIL_REPLY_TO || "contact@uneek.store";
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "contact@uneek.store";
const SITE = process.env.SITE_URL || "https://uneek.store";

// Copie cachee (5 decembre 2026, demande d'Axel) : chaque e-mail envoye a un
// createur part aussi, en copie cachee, a contact@uneek.store — les e-mails
// de Resend n'apparaissent pas dans les « Envoyes » de la boite.
// Le createur ne voit pas cette copie. Exception volontaire : le code de
// changement de mot de passe, qui ne doit exister que chez son destinataire.
// Variable Vercel EMAIL_COPIE_CREATEURS pour changer d'adresse ; "-" coupe.
export function copieCreateurs() {
  const v = String(process.env.EMAIL_COPIE_CREATEURS || "").trim();
  if (v === "-") return undefined;
  return v || ADMIN_EMAIL;
}

// --- outils ---------------------------------------------------------------

// Toute donnee venant d'un client ou d'un createur passe par la.
// Un nom contenant < ou & casserait le HTML de l'e-mail sans ca.
import { choisirLangue, locale, normaliser, t } from "./email-langues.js";

export function esc(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function prix(n) {
  const v = parseFloat(n);
  if (isNaN(v)) return "—";
  return v.toFixed(2).replace(".", ",") + " €";
}

// ATTENTION : les serveurs Vercel tournent en UTC. Sans forcer le fuseau,
// une commande passee a 20h42 a Bruxelles s'afficherait "18h42" dans l'e-mail.
// On formate donc explicitement en heure belge (gere aussi l'heure d'ete).
export function dateFr(d, lang) {
  try {
    const dt = d ? new Date(d) : new Date();
    if (isNaN(dt.getTime())) return "";
    const lg = lang || "fr";
    const parts = new Intl.DateTimeFormat(locale(lg), {
      timeZone: "Europe/Brussels",
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(dt).reduce((o, p) => (o[p.type] = p.value, o), {});
    if (!parts.day) return "";
    return parts.day + "/" + parts.month + "/" + parts.year
      + t("date_a", lg) + parts.hour + t("date_h", lg) + parts.minute;
  } catch {
    // Si Intl ou le fuseau manquent, on ne bloque pas l'e-mail pour autant.
    return "";
  }
}

// Decrit une ligne de commande : "T-shirt — Rose, M × 2"
export function ligneArticle(item, lang) {
  const bouts = [];
  if (item.color) bouts.push(esc(item.color));
  if (item.size) bouts.push(esc(item.size));
  const detail = bouts.length ? " — " + bouts.join(", ") : "";
  const qte = parseInt(item.quantity) || 1;
  return esc(item.product_name || item.name || t("article", lang || "fr")) + detail
    + (qte > 1 ? " × " + qte : "");
}

// --- gabarit commun -------------------------------------------------------

export function gabarit(titre, corpsHtml, piedHtml, lang) {
  const lg = lang || "fr";
  return '<!doctype html><html lang="' + lg + '"><body style="margin:0;padding:0;background:#f4f4f4">'
    + '<div style="max-width:560px;margin:0 auto;padding:32px 20px;'
    + 'font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Helvetica,Arial,sans-serif;'
    + 'color:#111;line-height:1.55">'
    + '<div style="background:#000;color:#fff;padding:20px 24px;border-radius:8px 8px 0 0">'
    + '<div style="font-size:22px;font-weight:700;letter-spacing:4px">UNEEK</div>'
    + '</div>'
    + '<div style="background:#fff;padding:28px 24px;border-radius:0 0 8px 8px">'
    + '<h1 style="font-size:19px;margin:0 0 18px;font-weight:600">' + titre + '</h1>'
    + corpsHtml
    + '</div>'
    + '<div style="text-align:center;color:#999;font-size:12px;padding:20px 8px 0">'
    + (piedHtml || '')
    + '<p style="margin:10px 0 0">' + t("pied", lg) + '<br>'
    + '<a href="' + SITE + '" style="color:#999">uneek.store</a></p>'
    + '</div></div></body></html>';
}

// Un tableau d'articles reutilise par l'e-mail client et l'e-mail createur.
export function tableauArticles(items, avecPrix, lang) {
  let html = '<table style="width:100%;border-collapse:collapse;margin:8px 0 16px">';
  for (const item of items || []) {
    const qte = parseInt(item.quantity) || 1;
    const total = (parseFloat(item.product_price) || 0) * qte;
    html += '<tr>'
      + '<td style="padding:10px 0;border-bottom:1px solid #eee;font-size:14px">'
      + ligneArticle(item, lang)
      + (item.brand_name
          ? '<div style="font-size:11px;color:#999;margin-top:4px;'
            + 'text-transform:uppercase;letter-spacing:1.5px">'
            + esc(item.brand_name) + '</div>'
          : '')
      + '</td>';
    if (avecPrix) {
      html += '<td style="padding:10px 0;border-bottom:1px solid #eee;font-size:14px;'
        + 'text-align:right;white-space:nowrap">' + prix(total) + '</td>';
    }
    html += '</tr>';
  }
  return html + '</table>';
}

export function bloqueInfo(titre, lignes) {
  let html = '<div style="background:#fafafa;border-radius:6px;padding:14px 16px;margin:16px 0">'
    + '<div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;'
    + 'color:#888;margin-bottom:6px">' + titre + '</div>';
  for (const l of lignes.filter(Boolean)) {
    html += '<div style="font-size:14px">' + l + '</div>';
  }
  return html + '</div>';
}

// --- adresses a ne jamais contacter --------------------------------------
//
// TOUT LE MONDE recoit ses e-mails : clients, createurs, admin. Seule
// exception, la courte liste ci-dessous.
//
// Ces adresses ont ete inventees pour creer des marques de test. Elles ont
// l'air fausses mais peuvent tres bien appartenir a de vraies personnes :
// lors du premier envoi reel, une notification de commande est partie chez
// un inconnu. On ne leur ecrit plus.
//
// A vider le jour ou ces marques fictives seront supprimees. Modifiable sans
// toucher au code via la variable d'environnement EMAIL_BLOCKLIST (adresses
// separees par des virgules ; la mettre a "-" pour ne bloquer personne).
//
// Ne sont PAS dans la liste, car ce sont de vraies adresses : celle du compte
// createur de la marque "testify" (qui sert a tester l'e-mail createur) et
// celle de la marque "David", retiree a la demande d'Axel. Elles ne sont pas
// recopiees ici : ce depot est public, et une adresse ecrite en clair dans du
// code publie finit ramassee par les robots a spam.

const ADRESSES_FICTIVES = [
  "michelboss@gmail.com",
  "louisborne@gmail.com",
];

export function listeBloquee() {
  const brut = String(process.env.EMAIL_BLOCKLIST || "").trim();
  if (brut === "-") return [];
  if (!brut) return ADRESSES_FICTIVES.map((a) => a.toLowerCase());
  return brut.split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
}

export function destinataireAutorise(adresse) {
  const a = String(adresse || "").trim().toLowerCase();
  if (!a) return false;
  return !listeBloquee().includes(a);
}

// --- envoi ----------------------------------------------------------------

// Ne leve jamais. Renvoie toujours un objet decrivant ce qui s'est passe.
// "attachments" : liste de { filename, content } ou content est le fichier
// encode en base64. Utilise par la sauvegarde quotidienne. Absent partout
// ailleurs : les e-mails existants ne changent pas d'un octet.
// "scheduledAt" (3 decembre 2026) : envoi differe par Resend, au format
// "in 1 min" ou date ISO. Absent partout ailleurs : envoi immediat.
export async function envoyer({ to, subject, html, replyTo, attachments, scheduledAt, bcc }) {
  if (!to) {
    console.warn("[email] destinataire manquant — e-mail non envoyé :", subject);
    return { sent: false, reason: "no_recipient" };
  }

  // Ce filtre est place AVANT toute autre verification : ne jamais ecrire a
  // une adresse fictive ne doit dependre d'aucune configuration.
  // Tout autre destinataire passe normalement.
  const demandes = Array.isArray(to) ? to : [to];
  const permis = demandes.filter(destinataireAutorise);
  const refuses = demandes.filter((a) => !destinataireAutorise(a));
  if (refuses.length) {
    console.warn("[email] adresse fictive ignorée, e-mail non envoyé à "
      + refuses.join(", ") + " (sujet : " + subject + ")");
  }
  if (!permis.length) {
    return { sent: false, reason: "adresse_fictive", refuses };
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn("[email] RESEND_API_KEY absente — e-mail non envoyé :", subject);
    return { sent: false, reason: "no_api_key" };
  }

  try {
    const reponse = await fetch(RESEND_URL, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: FROM,
        to: permis,
        subject,
        html,
        reply_to: replyTo || REPLY_TO,
        // La cle n'apparait dans la requete que s'il y a vraiment un fichier.
        ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
        ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
        // Pas de copie a soi-meme : si le destinataire est deja l'adresse de
        // copie, on n'ajoute rien (sinon l'e-mail arriverait en double).
        ...(bcc && !permis.map((a) => String(a).toLowerCase()).includes(String(bcc).toLowerCase())
          ? { bcc: [bcc] } : {}),
      }),
    });

    const data = await reponse.json().catch(() => ({}));

    if (!reponse.ok) {
      // Cas le plus probable au demarrage : domaine pas encore verifie.
      console.error("[email] refus Resend (" + reponse.status + ") pour \""
        + subject + "\" :", JSON.stringify(data));
      return { sent: false, reason: "resend_error", status: reponse.status, data };
    }

    console.log("[email] envoyé :", subject, "->", Array.isArray(to) ? to.join(", ") : to);
    return { sent: true, id: data.id };
  } catch (err) {
    console.error("[email] échec réseau pour \"" + subject + "\" :", err && err.message);
    return { sent: false, reason: "network", error: err && err.message };
  }
}

// Lance plusieurs envois sans jamais propager d'erreur.
export async function envoyerTous(taches) {
  try {
    const r = await Promise.allSettled(taches);
    return r.map((x) => (x.status === "fulfilled" ? x.value : { sent: false, reason: "rejected" }));
  } catch {
    return [];
  }
}

// --- les 4 e-mails --------------------------------------------------------

// 1. Le client vient de commander.
// « Vendu par » : une ligne par marque de la commande, avec son pays
// d'expedition (brand_country, ajoute par api/orders.js), puis la phrase
// sur le role d'intermediaire d'UNEEK. Rien si aucune marque n'est connue.
export function vendeurs(items, lg) {
  const vus = new Map();
  for (const i of items || []) {
    if (i && i.brand_name && !vus.has(i.brand_name)) vus.set(i.brand_name, i.brand_country || null);
  }
  if (!vus.size) return "";
  const lignes = [...vus.entries()].map(([nom, pays]) => {
    const p = pays ? t("pays_" + String(pays).toUpperCase(), lg) : "";
    return '<strong>' + esc(nom) + '</strong>' + (p ? ' — ' + esc(p) : "");
  });
  return bloqueInfo(t("c_vendu_par", lg), lignes)
    + '<p style="margin:0 0 18px;font-size:13px;color:#666;line-height:1.6">' + t("c_intermediaire", lg) + '</p>';
}

export async function confirmationCommande(order, items) {
  const lg = choisirLangue(order);
  const marques = [...new Set((items || []).map((i) => i.brand_name).filter(Boolean))];
  const plusieurs = marques.length > 1;
  const prenom = esc((order.customer_name || "").split(" ")[0]);
  const surnom = order.customer_nickname ? esc(order.customer_nickname) : "";

  const corps =
    '<p style="margin:0 0 14px;font-size:16px">' + t("c_bonjour", lg, { prenom: prenom }) + '</p>'
    + '<p style="margin:0 0 10px">' + t("c_merci", lg) + '</p>'
    + '<p style="margin:0 0 16px;font-size:17px;font-weight:600">'
    + t("c_confirmee", lg) + '</p>'
    + '<p style="margin:0 0 18px">'
    + t(plusieurs ? "c_soutien_plusieurs" : "c_soutien_une", lg) + '</p>'
    + bloqueInfo(t("bloc_commande", lg), [
        '<strong>' + esc(order.order_number) + '</strong>',
        t("c_passee_le", lg, { date: dateFr(order.created_at, lg) }),
      ])
    + '<div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;'
    + 'color:#888;margin:20px 0 4px">' + t("c_choisi", lg) + '</div>'
    + tableauArticles(items, true, lg)
    + '<table style="width:100%;border-collapse:collapse">'
    // Frais de port (30 septembre 2026) : detailles avant le total, pour que
    // le client retrouve exactement ce qu'il a paye.
    + (parseFloat(order.shipping_fee) > 0
      ? '<tr><td style="font-size:14px;color:#555;padding:2px 0">' + t("c_frais_livraison", lg) + '</td>'
        + '<td style="font-size:14px;color:#555;padding:2px 0;text-align:right">' + prix(order.shipping_fee) + '</td></tr>'
      : '')
    + (parseFloat(order.service_fee) > 0
      ? '<tr><td style="font-size:14px;color:#555;padding:2px 0">' + t("c_frais_service", lg) + '</td>'
        + '<td style="font-size:14px;color:#555;padding:2px 0;text-align:right">' + prix(order.service_fee) + '</td></tr>'
      : '')
    + '<tr><td style="font-size:15px;font-weight:600;padding-top:4px">' + t("total", lg) + '</td>' 
    + '<td style="font-size:15px;font-weight:600;padding-top:4px;text-align:right">'
    + prix(order.total_amount) + '</td></tr></table>'
    // QUI VEND (26 octobre 2026) : UNEEK est un intermediaire. Le client voit
    // chaque marque qui lui vend, avec son pays d'expedition, et une phrase
    // qui le dit clairement (contrat createur v3, articles 2.4 a 2.6).
    + vendeurs(items, lg)
    + bloqueInfo(t("bloc_livraison", lg), [
        esc(order.customer_name),
        esc(order.shipping_address),
        // "Ton colis sera marque {surnom}, ecrit a la main" retire le 30/09 a
        // la demande d'Axel, comme dans l'avis d'expedition.
      ])
    + '<div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;'
    + 'color:#888;margin:22px 0 6px">' + t("c_la_suite", lg) + '</div>'
    + '<ul style="margin:0 0 20px;padding-left:18px;font-size:14px;color:#333;line-height:1.7">'
    + '<li>' + t(plusieurs ? "c_prepare_plusieurs" : "c_prepare_une", lg) + '</li>'
    + '<li>' + t(plusieurs ? "c_depart_plusieurs" : "c_depart_une", lg) + '</li>'
    + (plusieurs ? '<li>' + t("c_plusieurs_colis", lg) + '</li>' : '')
    + '</ul>'
    + '<p style="margin:0 0 18px;font-size:14px">' + t("c_question", lg) + '</p>'
    + '<p style="margin:0"><a href="' + SITE + '/shop" '
    + 'style="display:inline-block;background:#000;color:#fff;text-decoration:none;'
    + 'padding:12px 22px;border-radius:6px;font-size:14px">' + t("c_bouton", lg) + '</a></p>';

  return envoyer({
    to: order.customer_email,
    subject: t("c_sujet", lg, { numero: order.order_number || "" }),
    html: gabarit(t("c_titre", lg), corps, null, lg),
  });
}

// 2. Le createur a une commande a preparer.
export async function nouvelleCommandeCreateur(destinataire, nomCreateur, order, items, langue) {
  // La langue du createur, retenue sur son compte. Rien a voir avec celle
  // du client : le meme achat produit deux e-mails dans deux langues.
  const lg = normaliser(langue) || "fr";
  const corps =
    '<p style="margin:0 0 14px">' + t("c_bonjour", lg, { prenom: esc((nomCreateur || "").split(" ")[0]) }) + '</p>'
    + '<p style="margin:0 0 18px">' + t("n_intro", lg) + '</p>'
    + bloqueInfo(t("bloc_commande", lg), [
        '<strong>' + esc(order.order_number) + '</strong>',
        t("c_passee_le", lg, { date: dateFr(order.created_at, lg) }),
      ])
    + '<div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;'
    + 'color:#888;margin:20px 0 4px">' + t("n_a_preparer", lg) + '</div>'
    + tableauArticles(items, false, lg)
    + bloqueInfo(t("n_adresse", lg), [
        esc(order.customer_name),
        esc(order.shipping_address),
        order.customer_phone ? esc(order.customer_phone) : null,
      ])
    + '<p style="margin:20px 0 0"><a href="' + SITE + '/creator" '
    + 'style="display:inline-block;background:#000;color:#fff;text-decoration:none;'
    + 'padding:12px 22px;border-radius:6px;font-size:14px">' + t("n_panneau", lg) + '</a></p>';

  return envoyer({
    to: destinataire,
    subject: t("n_sujet", lg, { numero: order.order_number || "" }),
    html: gabarit(t("n_titre", lg), corps, null, lg),
    bcc: copieCreateurs(),
  });
}

// 3. La marque rejoint UNEEK (candidature acceptee ou ajout manuel par l'admin).
//    Le nom de la fonction est conserve pour ne rien casser cote appelants,
//    mais le contenu est desormais un e-mail de bienvenue.
export async function candidatureAcceptee(destinataire, contactName, brandName, inviteCode) {
  const corps =
    '<p style="margin:0 0 14px;font-size:16px">Bonjour '
    + esc((contactName || "").split(" ")[0]) + ',</p>'
    + '<p style="margin:0 0 14px"><strong>' + esc(brandName) + '</strong> rejoint UNEEK. '
    + 'On est vraiment content de t\'avoir avec nous.</p>'
    + '<p style="margin:0 0 20px">Bienvenue dans le collectif. UNEEK réunit des marques '
    + 'indépendantes qui ont chacune leur univers — et le tien nous a plu.</p>'
    + '<div style="background:#000;color:#fff;border-radius:8px;padding:24px;'
    + 'text-align:center;margin:0 0 24px">'
    + '<div style="font-size:11px;text-transform:uppercase;letter-spacing:2px;'
    + 'color:#aaa;margin-bottom:10px">Ton code d\'accès</div>'
    + '<div style="font-size:28px;font-weight:700;letter-spacing:4px">'
    + esc(inviteCode) + '</div></div>'
    + '<div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;'
    + 'color:#888;margin:0 0 8px">Pour commencer</div>'
    // Le lien pointe sur ?inscription=1 : le formulaire de creation de compte
    // s'ouvre directement. Avant, /creator affichait l'ecran de connexion et
    // il fallait repérer « Créer un compte avec mon code » en petit, en bas.
    + '<ol style="margin:0 0 22px;padding-left:20px;font-size:14px;color:#333;line-height:1.8">'
    + '<li><a href="' + SITE + '/creator?inscription=1" '
    + 'style="color:#000;font-weight:600">Ouvre le formulaire de création de compte</a>'
    + ' (le lien t\'y emmène directement)</li>'
    + '<li>Recopie le code ci-dessus, mets ton adresse e-mail et choisis ton mot de passe</li>'
    + '<li>Connecte-toi, puis ajoute tes premières pièces : photos, tailles, stock et prix</li>'
    + '</ol>'
    + '<p style="margin:0 0 18px"><a href="' + SITE + '/creator?inscription=1" '
    + 'style="display:inline-block;background:#000;color:#fff;text-decoration:none;'
    + 'padding:13px 26px;border-radius:6px;font-size:15px">Créer mon compte</a></p>'
    + '<p style="margin:0;font-size:13px;color:#666">Ce code est personnel et ne fonctionne '
    + 'qu\'une seule fois. Une question ? Réponds directement à cet e-mail.</p>';

  return envoyer({
    to: destinataire,
    subject: "Bienvenue chez UNEEK — ton code d\'accès",
    html: gabarit("Bienvenue chez UNEEK", corps),
    bcc: copieCreateurs(),
  });
}

// 3 bis. UNE MINUTE apres l'e-mail de bienvenue.
//    Guide pas a pas pour rendre la boutique prete a vendre. Envoye par
//    api/admin/applications.js juste apres candidatureAcceptee(), avec un
//    envoi differe chez Resend (scheduledAt) : aucune attente cote serveur.
//    Les libelles cites sont ceux de creator-v2.html : a tenir a jour si un
//    bouton change de nom.
// "immediat" (5 decembre 2026) : envoi sans la minute d'attente, utilise par
// le bouton « Envoyer le guide 3 etapes » de l'onglet Marques (api/admin/brands.js).
export async function bienDemarrer(destinataire, contactName, brandName, immediat) {
  const corps =
    '<p style="margin:0 0 14px;font-size:16px">Bonjour '
    + esc((contactName || "").split(" ")[0]) + ',</p>'
    + '<p style="margin:0 0 14px">Une fois ton compte cr\u00e9\u00e9, il reste trois r\u00e9glages dans ton '
    + 'panneau cr\u00e9ateur avant que <strong>' + esc(brandName) + '</strong> puisse vendre sur UNEEK.</p>'
    + '<p style="margin:0 0 8px">Ces trois \u00e9tapes sont <strong>obligatoires</strong> : tant qu\'elles '
    + 'ne sont pas faites, ta boutique ne peut pas recevoir de commandes.</p>'
    + '<table role="presentation" style="width:100%;border-collapse:collapse;margin:14px 0 0"><tr>'
    + '<td style="width:40px;vertical-align:top;padding:2px 0 0"><div style="width:28px;height:28px;'
    + 'border-radius:50%;background:#000;color:#fff;font-size:13px;font-weight:700;line-height:28px;'
    + 'text-align:center">1</div></td>'
    + '<td style="vertical-align:top;padding:0 0 18px;border-bottom:1px solid #eee">'
    + '<div style="font-size:15px;font-weight:600;margin:0 0 4px">Ajoute tes produits</div>'
    + '<div style="font-size:14px;color:#333">Dans <strong>Mes produits</strong>, deux options :</div>'
    + '<ul style="margin:8px 0 0;padding-left:18px;font-size:14px;color:#333;line-height:1.7">'
    + '<li><strong>Tu vends sur Shopify ?</strong> Clique sur <em>Importer depuis Shopify</em> et colle '
    + 'l\'adresse de ta boutique. Ton catalogue arrive en brouillons. Il te restera juste \u00e0 '
    + 'indiquer le stock.</li>'
    + '<li><strong>Sinon</strong>, clique sur <em>+ Ajouter un produit</em> : photos, tailles, stock et prix.</li>'
    + '</ul>'
    + '<div style="font-size:12px;color:#888;margin-top:8px">Chaque produit est relu par l\'\u00e9quipe '
    + 'UNEEK avant d\'\u00eatre mis en ligne.</div>'
    + '</td></tr></table>'
    + '<table role="presentation" style="width:100%;border-collapse:collapse;margin:14px 0 0"><tr>'
    + '<td style="width:40px;vertical-align:top;padding:2px 0 0"><div style="width:28px;height:28px;'
    + 'border-radius:50%;background:#000;color:#fff;font-size:13px;font-weight:700;line-height:28px;'
    + 'text-align:center">2</div></td>'
    + '<td style="vertical-align:top;padding:0 0 18px;border-bottom:1px solid #eee">'
    + '<div style="font-size:15px;font-weight:600;margin:0 0 4px">Relie ton compte bancaire</div>'
    + '<div style="font-size:14px;color:#333">Dans <strong>Param\u00e8tres</strong>, clique sur '
    + '<em>Relier mon compte bancaire</em>. Tu es redirig\u00e9\u00b7e vers Stripe, notre partenaire de '
    + 'paiement : identit\u00e9, puis IBAN. C\'est ce qui nous permet de te verser tes ventes.</div>'
    + '<div style="font-size:12px;color:#888;margin-top:8px">Au m\u00eame endroit, v\u00e9rifie ton '
    + '<strong>pays d\'exp\u00e9dition</strong> : il fixe les frais de port.</div>'
    + '</td></tr></table>'
    + '<table role="presentation" style="width:100%;border-collapse:collapse;margin:14px 0 0"><tr>'
    + '<td style="width:40px;vertical-align:top;padding:2px 0 0"><div style="width:28px;height:28px;'
    + 'border-radius:50%;background:#000;color:#fff;font-size:13px;font-weight:700;line-height:28px;'
    + 'text-align:center">3</div></td>'
    + '<td style="vertical-align:top;padding:0 0 18px">'
    + '<div style="font-size:15px;font-weight:600;margin:0 0 4px">Habille ta page</div>'
    + '<div style="font-size:14px;color:#333">Dans <strong>Ma page</strong>, ajoute une banni\u00e8re qui '
    + 'ressemble \u00e0 ta marque et r\u00e8gle le cadrage avec le curseur. L\'aper\u00e7u te montre '
    + 'exactement ce que verront les clients.</div>'
    + '</td></tr></table>'
    + '<div style="background:#000;color:#fff;border-radius:8px;padding:20px 22px;margin:22px 0 16px">'
    + '<div style="font-size:11px;text-transform:uppercase;letter-spacing:2px;color:#aaa;'
    + 'margin-bottom:8px">Et ensuite, c\'est parti</div>'
    + '<div style="font-size:14px;line-height:1.6">Chaque nouvelle commande t\'arrive <strong>par '
    + 'e-mail</strong> et dans l\'onglet <strong>Commandes</strong>. D\u00e8s que le colis part, marque-le '
    + 'comme exp\u00e9di\u00e9 : ton client est pr\u00e9venu automatiquement.</div></div>'
    + '<div style="background:#fafafa;border-radius:6px;padding:14px 16px;margin:0 0 24px">'
    + '<div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;color:#888;'
    + 'margin-bottom:6px">Pour te reconnecter</div>'
    + '<div style="font-size:14px">Les fois suivantes, tape simplement '
    + '<a href="' + SITE + '/creator" style="color:#000;font-weight:700">uneek.store/creator</a> '
    + 'dans la barre d\'adresse de ton navigateur, puis connecte-toi avec ton e-mail et ton mot de passe.</div>'
    + '</div>'
    + '<p style="margin:0 0 18px"><a href="' + SITE + '/creator" '
    + 'style="display:inline-block;background:#000;color:#fff;text-decoration:none;'
    + 'padding:13px 26px;border-radius:6px;font-size:15px">Ouvrir mon panneau</a></p>'
    + '<p style="margin:0;font-size:13px;color:#666">Un blocage, une question ? R\u00e9ponds '
    + 'directement \u00e0 cet e-mail, on est l\u00e0.</p>';

  return envoyer({
    to: destinataire,
    subject: "UNEEK \u2014 ta boutique pr\u00eate en 3 \u00e9tapes",
    html: gabarit("Ta boutique, pr\u00eate en 3 \u00e9tapes", corps),
    scheduledAt: immediat ? undefined : "in 1 min",
    bcc: copieCreateurs(),
  });
}

// 5. La marque a expedie : on previent le client.
// suivi (30 septembre 2026) : { numero, transporteur, lien } — donne par le
// createur au moment de l'expedition. Absent pour un ancien envoi : le bloc
// n'apparait simplement pas.
export async function commandeExpediee(order, articles, nomMarque, suivi) {
  // Meme langue que la confirmation : elle a ete enregistree sur la commande
  // au moment de l'achat, precisement pour ce message-ci.
  const lg = choisirLangue(order);
  const prenom = esc((order.customer_name || "").split(" ")[0]);
  const surnom = order.customer_nickname ? esc(order.customer_nickname) : "";
  const qui = nomMarque ? esc(nomMarque) : t("e_marque_defaut", lg);

  const corps =
    '<p style="margin:0 0 14px;font-size:16px">' + t("c_bonjour", lg, { prenom: prenom }) + '</p>'
    + '<p style="margin:0 0 18px">' + t("e_poste", lg, { marque: qui }) + '</p>'
    + bloqueInfo(t("bloc_commande", lg), [
        '<strong>' + esc(order.order_number) + '</strong>',
        t("e_expediee_le", lg, { date: dateFr(new Date(), lg) }),
      ])
    + '<div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;'
    + 'color:#888;margin:20px 0 4px">' + t("e_ce_qui_arrive", lg) + '</div>'
    + tableauArticles(articles, false, lg)
    + (suivi && suivi.numero
      ? bloqueInfo(t("e_suivi", lg), [
          suivi.transporteur ? t("e_transporteur", lg) + (lg === "fr" ? " : " : ": ") + esc(suivi.transporteur) : null,
          '<strong>' + esc(suivi.numero) + '</strong>',
          suivi.lien
            ? '<a href="' + esc(suivi.lien) + '" style="display:inline-block;margin-top:8px;background:#000;'
              + 'color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-size:14px">'
              + t("e_suivre", lg) + '</a>'
            : null,
          // L'adresse en clair sous le bouton : si le bouton ne s'ouvre pas
          // dans une messagerie, le client peut la copier.
          suivi.lien
            ? '<span style="font-size:12px;color:#888;word-break:break-all">' + esc(suivi.lien) + '</span>'
            : null,
        ])
      // Pas de numero (17 decembre 2026) : on le dit simplement, sans
      // inquieter le client.
      : bloqueInfo(t("e_suivi", lg), [t("e_sans_suivi", lg)]))
    + bloqueInfo(t("bloc_livraison", lg), [
        esc(order.customer_name),
        esc(order.shipping_address),
        // "Cherche {surnom} ecrit a la main sur le colis" retire le 30/09 a la
        // demande d'Axel : la phrase n'apparait plus dans l'avis d'expedition.
      ])
    + '<p style="margin:20px 0 18px;font-size:14px">' + t("e_merci", lg) + '</p>'
    + '<p style="margin:0;font-size:13px;color:#666">' + t("e_souci", lg) + '</p>';

  return envoyer({
    to: order.customer_email,
    subject: t("e_sujet", lg, { numero: order.order_number || "" }),
    html: gabarit(t("e_titre", lg), corps, null, lg),
  });
}

// 6. L'admin a valide ou refuse : on previent le createur.
export async function reponseValidation(destinataire, nomCreateur, info, langue) {
  const lg = normaliser(langue) || "fr";
  const approuve = !!(info && info.approuve);
  const nomProduit = (info && info.nomProduit) || t("v_produit_defaut", lg);
  const estNouveau = !!(info && info.estNouveau);
  const note = (info && info.note) || "";

  let corps = '<p style="margin:0 0 14px">'
    + t("c_bonjour", lg, { prenom: esc((nomCreateur || "").split(" ")[0]) }) + '</p>';

  if (approuve) {
    corps += '<p style="margin:0 0 18px">'
      + t(estNouveau ? "v_ok_nouveau" : "v_ok_modif", lg, { nom: esc(nomProduit) }) + '</p>';
  } else {
    corps += '<p style="margin:0 0 18px">'
      + t("v_refus", lg, { nom: esc(nomProduit) }) + '</p>';
  }

  if (note) {
    corps += bloqueInfo(t("v_message", lg), [esc(note)]);
  }

  corps += '<p style="margin:20px 0 0"><a href="' + SITE + '/creator" '
    + 'style="display:inline-block;background:#000;color:#fff;text-decoration:none;'
    + 'padding:12px 22px;border-radius:6px;font-size:14px">' + t("n_panneau", lg) + '</a></p>';

  return envoyer({
    to: destinataire,
    subject: approuve
      ? t(estNouveau ? "v_sujet_produit" : "v_sujet_modif", lg, { nom: nomProduit })
      : t("v_sujet_refus", lg, { nom: nomProduit }),
    html: gabarit(approuve ? t("v_titre_ok", lg) : t("v_titre_non", lg), corps, null, lg),
    bcc: copieCreateurs(),
  });
}

// 4. Alerte interne (uniquement pour l'admin UNEEK).
// Le code de reinitialisation de mot de passe.
//
// Volontairement sobre et sans aucun lien cliquable vers un formulaire : un
// e-mail de mot de passe avec un gros bouton est exactement ce a quoi
// ressemble un hameconnage, et on ne veut pas habituer les createurs a
// cliquer dessus. Le code se recopie a la main, dans l'onglet deja ouvert.
export async function codeReinitialisation(destinataire, prenom, code) {
  const corps =
    '<p style="margin:0 0 14px;font-size:16px">Bonjour '
    + esc((prenom || "").split(" ")[0]) + ',</p>'
    + '<p style="margin:0 0 20px">Tu as demand\u00e9 \u00e0 changer le mot de passe de ton '
    + 'espace cr\u00e9ateur UNEEK. Voici ton code :</p>'
    + '<div style="background:#000;color:#fff;border-radius:8px;padding:24px;'
    + 'text-align:center;margin:0 0 24px">'
    + '<div style="font-size:11px;text-transform:uppercase;letter-spacing:2px;'
    + 'color:#aaa;margin-bottom:10px">Ton code</div>'
    + '<div style="font-size:32px;font-weight:700;letter-spacing:8px">'
    + esc(code) + '</div></div>'
    + '<p style="margin:0 0 18px;font-size:14px">Recopie-le dans l\'onglet o\u00f9 tu as '
    + 'fait la demande, puis choisis ton nouveau mot de passe. '
    + '<strong>Ce code est valable 15 minutes.</strong></p>'
    + '<p style="margin:0;font-size:13px;color:#666">Tu n\'as rien demand\u00e9 ? '
    + 'Ignore cet e-mail : sans ce code, personne ne peut changer ton mot de '
    + 'passe, et le tien continue de fonctionner.</p>';

  return envoyer({
    to: destinataire,
    subject: "UNEEK \u2014 ton code pour changer de mot de passe",
    html: gabarit("Changer ton mot de passe", corps),
  });
}

export async function alerteAdmin(titre, lignes, lienTexte) {
  const corps =
    bloqueInfo(titre, lignes)
    + '<p style="margin:18px 0 0"><a href="' + SITE + '/admin" '
    + 'style="display:inline-block;background:#000;color:#fff;text-decoration:none;'
    + 'padding:11px 20px;border-radius:6px;font-size:14px">'
    + esc(lienTexte || "Ouvrir le panneau admin") + '</a></p>';

  return envoyer({
    to: ADMIN_EMAIL,
    subject: "UNEEK — " + titre,
    html: gabarit(titre, corps),
  });
}
