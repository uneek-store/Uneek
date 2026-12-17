// API : /api/admin/versements
// GET → l'argent des ventes, mois par mois : ce qui rentre, ce qui revient
//       aux createurs, ce qui te reste une fois Stripe paye.
//
// POURQUOI CE FICHIER EXISTE
// Stripe montre le total encaisse, jamais le partage : la part des createurs
// est melee a celle d'UNEEK dans un seul solde. La question "combien est
// vraiment a moi" n'avait de reponse nulle part.
//
// AUCUN POURCENTAGE N'EST FIXE ICI
// Chaque ligne de commande porte son propre taux (products.commission_percent
// au moment de la vente). On additionne des montants deja calcules, jamais un
// pourcentage applique au total : deux mois de meme chiffre d'affaires peuvent
// donner deux partages differents selon les produits vendus. taux_min et
// taux_max disent quels taux ont reellement joue dans le mois.
//
// LE CHIFFRE QUI COMPTE VRAIMENT EST L'ECART
// On compare deux choses qui devraient etre egales :
//   - ce qui est DU    : la somme des parts createur sur les commandes payees
//   - ce qui est SUIVI : les lignes de pending_transfers de ces commandes
// L'ecart est de l'argent du a un createur qui ne partira jamais tout seul —
// typiquement une vente conclue avant qu'il ne relie son compte bancaire.
// Il est renvoye a part (a_la_main) plutot que d'etre silencieusement absent.
//
// TOUT EST EN CENTIMES
// order_items est en euros, pending_transfers en centimes. On ramene tout en
// centimes ici pour ne jamais additionner deux unites ; l'affichage divise
// par 100 une seule fois.

import Stripe from "stripe";
import { supabaseAdmin } from "../lib/supabase.js";
import { controlerAcces } from "../lib/session.js";
import { JOURS_APRES_EXPEDITION, dateDeLiberation, rangerParColis } from "../lib/virement.js";

// Meme regle que le robot des virements (/api/cron/stripe-transfers) :
// 21 jours apres l'expedition du colis. Voir api/lib/virement.js.
const JOURS_AVANT_VIREMENT = JOURS_APRES_EXPEDITION;
// Combien de mois on renvoie au maximum, meme si la boutique est plus vieille.
const MOIS_MAX = 24;

const NOMS_MOIS = ["janvier", "février", "mars", "avril", "mai", "juin",
  "juillet", "août", "septembre", "octobre", "novembre", "décembre"];

// Les mois sont ceux du calendrier belge, pas ceux d'UTC : une commande du
// 1er a 01 h 30 a Bruxelles est enregistree le 31 a 23 h 30 en UTC, et
// tomberait dans le mois precedent.
const FUSEAU = new Intl.DateTimeFormat("fr-BE", {
  timeZone: "Europe/Brussels", year: "numeric", month: "2-digit",
});

function cleDuMois(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const p = FUSEAU.formatToParts(d);
  const an = p.find((x) => x.type === "year");
  const mo = p.find((x) => x.type === "month");
  return an && mo ? an.value + "-" + mo.value : null;
}

function nomDuMois(cle) {
  const [an, mo] = cle.split("-");
  return NOMS_MOIS[parseInt(mo, 10) - 1] + " " + an;
}

// Toutes les cles de mois entre deux bornes, sans trou : un mois sans vente
// doit apparaitre a zero, sinon le graphique ment sur le rythme des ventes.
function moisEntre(debut, fin) {
  const liste = [];
  let [a, m] = debut.split("-").map(Number);
  const [af, mf] = fin.split("-").map(Number);
  while (a < af || (a === af && m <= mf)) {
    liste.push(a + "-" + String(m).padStart(2, "0"));
    m += 1;
    if (m > 12) { m = 1; a += 1; }
  }
  return liste;
}

function cents(euros) {
  return Math.round((parseFloat(euros) || 0) * 100);
}

// Les frais reels preleves par Stripe, charge par charge. On les demande a
// Stripe plutot que de les estimer : le tarif depend de la carte du client.
// Si une seule charge du mois manque a l'appel, ce mois renvoie null au lieu
// d'un total partiel presente comme complet.
async function fraisParEmpreinte(empreintes) {
  const frais = new Map();
  if (!process.env.STRIPE_SECRET_KEY || empreintes.size === 0) return frais;
  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    let curseur;
    for (let page = 0; page < 5; page++) {
      const lot = await stripe.balanceTransactions.list(
        Object.assign({ type: "charge", limit: 100 }, curseur ? { starting_after: curseur } : {})
      );
      for (const t of lot.data || []) {
        const source = typeof t.source === "string" ? t.source : (t.source && t.source.id);
        if (source && empreintes.has(source)) frais.set(source, t.fee || 0);
      }
      if (!lot.has_more || !lot.data.length) break;
      if (frais.size === empreintes.size) break;
      curseur = lot.data[lot.data.length - 1].id;
    }
  } catch (err) {
    console.warn("[versements] frais Stripe indisponibles :", err && err.message);
  }
  return frais;
}

// CE QUE TU PEUX RETIRER (17 decembre 2026)
// Le solde Stripe melange ton argent et celui des createurs. On part du
// solde REEL (disponible + en attente chez Stripe, frais et remboursements
// deja deduits par Stripe) et on retire tout ce qui revient encore aux
// createurs :
//   1. les versements programmes (pending_transfers « pending ») ;
//   2. les parts pas encore programmees, parce que le createur n'a pas
//      encore relie Stripe : part sur les articles + forfait colis.
// Une commande remboursee en entier ne doit plus rien a personne. Une
// commande remboursee en partie (non reglee) est gardee de cote en entier,
// par prudence, et signalee.
// Ce qui reste est a toi. Tu peux en retirer tout de suite la partie deja
// disponible chez Stripe. Un retrait fait baisser le solde Stripe : le
// chiffre se met a jour tout seul.
async function calculerRetrait() {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const solde = await stripe.balance.retrieve();
  const somme = (liste) => (liste || []).filter((x) => x.currency === "eur")
    .reduce((s, x) => s + (x.amount || 0), 0);
  const disponible = somme(solde.available);
  const enAttente = somme(solde.pending);

  const [{ data: commandes, error: e1 }, { data: parts, error: e2 }, { data: comptes, error: e3 }] = await Promise.all([
    supabaseAdmin.from("orders").select("id, status, payment_status")
      .in("payment_status", ["paid", "partially_refunded"]),
    supabaseAdmin.from("pending_transfers").select("order_id, creator_id, amount, status"),
    supabaseAdmin.from("creator_accounts").select("id, brand_id"),
  ]);
  if (e1 || e2 || e3) throw new Error("retrait : " + (e1 || e2 || e3).message);
  const actives = (commandes || []).filter((c) => c.status !== "cancelled");
  const etat = new Map(actives.map((c) => [c.id, c.payment_status]));
  const ids = actives.map((c) => c.id);

  let lignes = [];
  if (ids.length) {
    const { data, error } = await supabaseAdmin.from("order_items")
      .select("order_id, brand_id, creator_payout, shipping_payout").in("order_id", ids);
    if (error) throw new Error("retrait, lignes : " + error.message);
    lignes = data || [];
  }
  const marqueDu = new Map((comptes || []).map((c) => [c.id, c.brand_id]));

  // 1. Versements programmes, pas encore partis (commandes encore dues).
  let programmes = 0;
  const suivis = new Set();
  for (const t of parts || []) {
    suivis.add(t.order_id + "|" + marqueDu.get(t.creator_id));
    if (t.status === "pending" && etat.has(t.order_id)) programmes += Math.max(0, t.amount || 0);
  }

  // 2. Parts dues mais pas encore programmees (createur pas relie a Stripe).
  let nonRelies = 0;
  for (const l of lignes) {
    if (!l.brand_id || suivis.has(l.order_id + "|" + l.brand_id)) continue;
    nonRelies += cents(l.creator_payout) + cents(l.shipping_payout);
  }

  const aGarder = programmes + nonRelies;
  const aToi = disponible + enAttente - aGarder;
  return {
    stripe_disponible_cents: disponible,
    stripe_en_attente_cents: enAttente,
    createurs_programmes_cents: programmes,
    createurs_non_relies_cents: nonRelies,
    a_toi_cents: aToi,
    retirable_cents: Math.max(0, Math.min(disponible, aToi)),
    remboursees_en_partie: actives.filter((c) => c.payment_status === "partially_refunded").length,
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const acces = controlerAcces(req, { admin: true, nom: "/api/admin/versements" });
  if (!acces.ok) return res.status(401).json({ error: "Non autorisé" });

  try {
    // 1. Les commandes reellement encaissees. Une commande non payee ne doit
    //    rien a personne : l'inclure gonflerait la dette envers les createurs.
    const { data: commandes, error: erreurCommandes } = await supabaseAdmin
      .from("orders")
      // shipping_fee / service_fee : frais de port payes par le client (3 octobre 2026).
      .select("id, created_at, stripe_charge_id, shipping_fee, service_fee")
      .eq("payment_status", "paid");
    if (erreurCommandes) throw new Error("commandes : " + erreurCommandes.message);

    const payees = commandes || [];
    const moisDeLaCommande = new Map();
    for (const c of payees) moisDeLaCommande.set(c.id, cleDuMois(c.created_at));

    // 2. Le detail des commandes : c'est la que vit le partage.
    let lignes = [];
    if (payees.length) {
      const { data, error } = await supabaseAdmin
        .from("order_items")
        .select("order_id, brand_id, product_price, quantity, creator_payout, shipping_payout, commission_amount, commission_percent, fulfillment_status, shipped_at")
        .in("order_id", payees.map((c) => c.id));
      if (error) throw new Error("lignes de commande : " + error.message);
      lignes = data || [];
    }

    // 3. Ce qui est suivi cote virements, et qui est relie a Stripe.
    const [{ data: virements, error: erreurVirements },
           { data: comptes, error: erreurComptes },
           { data: marques, error: erreurMarques }] = await Promise.all([
      supabaseAdmin.from("pending_transfers").select("order_id, creator_id, amount, status, created_at"),
      supabaseAdmin.from("creator_accounts").select("id, email, full_name, brand_id, stripe_account_id"),
      supabaseAdmin.from("brands").select("id, name"),
    ]);
    if (erreurVirements) throw new Error("virements : " + erreurVirements.message);
    if (erreurComptes) throw new Error("comptes createurs : " + erreurComptes.message);
    if (erreurMarques) throw new Error("marques : " + erreurMarques.message);

    const nomDeLaMarque = new Map((marques || []).map((m) => [m.id, m.name]));
    const marqueDuCreateur = new Map((comptes || []).map((c) => [c.id, c.brand_id]));

    // Une marque peut porter deux comptes createurs (un compte d'origine et
    // celui qui tient la boutique). On retient celui qui a relie Stripe :
    // c'est lui qui recevra l'argent (meme regle que dans api/orders.js).
    const compteDeLaMarque = new Map();
    for (const c of comptes || []) {
      if (!c.brand_id) continue;
      const deja = compteDeLaMarque.get(c.brand_id);
      if (!deja || (!deja.stripe_account_id && c.stripe_account_id)) {
        compteDeLaMarque.set(c.brand_id, c);
      }
    }

    // 4. Frais Stripe reels, ranges par mois via la commande qui les a payes.
    const empreintes = new Set(payees.map((c) => c.stripe_charge_id).filter(Boolean));
    const fraisDe = await fraisParEmpreinte(empreintes);

    // 5. Agregation par mois, puis par marque dans chaque mois.
    const parMois = new Map();
    function mois(cle) {
      if (!parMois.has(cle)) {
        parMois.set(cle, {
          cle,
          nom: nomDuMois(cle),
          commandes: new Set(),
          ventes_cents: 0,
          createurs_cents: 0,
          toi_cents: 0,
          // Livraison : ce que les clients ont paye (livraison + frais de
          // service) et les forfaits colis dus aux createurs. La difference
          // est pour UNEEK — elle peut etre negative (paniers multi-marques).
          port_cents: 0,
          forfaits_cents: 0,
          frais_cents: 0,
          frais_complets: true, // faux des qu'une charge du mois manque
          taux_min: null,
          taux_max: null,
          marques: new Map(),
        });
      }
      return parMois.get(cle);
    }
    function marqueDuMois(m, brandId) {
      if (!m.marques.has(brandId)) {
        const compte = compteDeLaMarque.get(brandId);
        m.marques.set(brandId, {
          brand_id: brandId,
          nom: nomDeLaMarque.get(brandId) || "(marque introuvable)",
          createur: (compte && (compte.full_name || compte.email)) || null,
          compte_relie: !!(compte && compte.stripe_account_id),
          ventes_cents: 0,
          createurs_cents: 0,
          forfaits_cents: 0,
          toi_cents: 0,
          suivi_cents: 0,
          taux_min: null,
          taux_max: null,
        });
      }
      return m.marques.get(brandId);
    }

    for (const l of lignes) {
      const cle = moisDeLaCommande.get(l.order_id);
      if (!cle || !l.brand_id) continue;
      const m = mois(cle);
      const b = marqueDuMois(m, l.brand_id);
      const vente = cents(l.product_price) * (l.quantity || 1);
      // La part du createur sur l'article reste seule ici, pour que
      // ventes = createurs + toi continue de tomber juste. Le forfait colis
      // est compte a part : il s'ajoute a ce qui part au virement.
      const part = cents(l.creator_payout);
      const forfait = cents(l.shipping_payout);
      m.forfaits_cents += forfait;
      b.forfaits_cents += forfait;
      const commission = cents(l.commission_amount);

      m.commandes.add(l.order_id);
      m.ventes_cents += vente;
      m.createurs_cents += part;
      m.toi_cents += commission;
      b.ventes_cents += vente;
      b.createurs_cents += part;
      b.toi_cents += commission;

      const taux = parseFloat(l.commission_percent);
      if (!isNaN(taux)) {
        for (const cible of [m, b]) {
          cible.taux_min = cible.taux_min === null ? taux : Math.min(cible.taux_min, taux);
          cible.taux_max = cible.taux_max === null ? taux : Math.max(cible.taux_max, taux);
        }
      }
    }

    for (const c of payees) {
      const cle = moisDeLaCommande.get(c.id);
      if (!cle || !parMois.has(cle)) continue;
      const m = parMois.get(cle);
      m.port_cents += cents(c.shipping_fee) + cents(c.service_fee);
      if (!c.stripe_charge_id) { m.frais_complets = false; continue; }
      const f = fraisDe.get(c.stripe_charge_id);
      if (f === undefined) m.frais_complets = false;
      else m.frais_cents += f;
    }

    // Ce qui est deja pris en charge par le robot des virements, range dans
    // le mois de la commande d'origine — pas celui du virement.
    let exigible_cents = 0;
    let prochaineLiberation = null;
    const parColis = rangerParColis(lignes);
    const aLInstant = Date.now();

    for (const v of virements || []) {
      const montant = parseInt(v.amount, 10) || 0;
      const brandId = marqueDuCreateur.get(v.creator_id);
      const cle = moisDeLaCommande.get(v.order_id);
      if (cle && brandId && parMois.has(cle)) {
        marqueDuMois(parMois.get(cle), brandId).suivi_cents += montant;
      }
      if (v.status === "pending") {
        // Colis pas encore (entierement) expedie : liberation === null, rien
        // n'est exigible et aucune date ne peut etre annoncee.
        const liberation = dateDeLiberation(parColis.get(v.order_id + "|" + brandId), v.created_at);
        if (liberation === null) continue;
        if (liberation <= aLInstant) {
          exigible_cents += montant;
        } else if (prochaineLiberation === null || liberation < prochaineLiberation) {
          prochaineLiberation = liberation;
        }
      }
    }

    // 5 bis. LA CAGNOTTE LIVRAISON, depuis le debut (12 octobre 2026).
    // Ce que les clients ont paye pour la livraison et les frais de service,
    // moins les forfaits colis dus aux createurs, sur TOUTES les commandes
    // payees. Les 1,50 EUR gagnes sur un panier d'une seule marque servent de
    // coussin aux paniers de plusieurs marques, qui coutent plus qu'ils ne
    // rapportent. Separe en deux pour voir qui alimente et qui consomme.
    const forfaitsDeLaCommande = new Map();
    const marquesDeLaCommande = new Map();
    for (const l of lignes) {
      forfaitsDeLaCommande.set(l.order_id, (forfaitsDeLaCommande.get(l.order_id) || 0) + cents(l.shipping_payout));
      if (!marquesDeLaCommande.has(l.order_id)) marquesDeLaCommande.set(l.order_id, new Set());
      if (l.brand_id) marquesDeLaCommande.get(l.order_id).add(l.brand_id);
    }
    const cagnotte = {
      solde_cents: 0,
      une_marque: { commandes: 0, solde_cents: 0 },
      plusieurs_marques: { commandes: 0, solde_cents: 0 },
    };
    for (const c of payees) {
      // Commandes d'avant les frais de port (30 septembre) : rien a compter.
      if (!marquesDeLaCommande.has(c.id)) continue;
      const solde = cents(c.shipping_fee) + cents(c.service_fee) - (forfaitsDeLaCommande.get(c.id) || 0);
      if (solde === 0 && !(cents(c.shipping_fee) + cents(c.service_fee))) continue;
      const groupe = marquesDeLaCommande.get(c.id).size > 1 ? cagnotte.plusieurs_marques : cagnotte.une_marque;
      groupe.commandes += 1;
      groupe.solde_cents += solde;
      cagnotte.solde_cents += solde;
    }

    // 6. Mise en forme : une entree par mois, sans trou, du plus ancien au
    //    plus recent, et jamais moins de six pour que le graphique tienne.
    const maintenant = cleDuMois(new Date().toISOString());
    const cles = [...parMois.keys()].sort();
    let debut = cles.length ? cles[0] : maintenant;
    const cinqAvant = (() => {
      let [a, m] = maintenant.split("-").map(Number);
      m -= 5;
      while (m < 1) { m += 12; a -= 1; }
      return a + "-" + String(m).padStart(2, "0");
    })();
    if (debut > cinqAvant) debut = cinqAvant;

    let serie = moisEntre(debut, maintenant).slice(-MOIS_MAX).map((cle) => {
      const m = parMois.get(cle);
      if (!m) {
        return {
          cle, nom: nomDuMois(cle), commandes: 0, ventes_cents: 0,
          createurs_cents: 0, toi_cents: 0, frais_cents: null,
          port_cents: 0, forfaits_cents: 0, port_solde_cents: 0,
          a_la_main_cents: 0, taux_min: null, taux_max: null, marques: [],
        };
      }
      const marquesTriees = [...m.marques.values()]
        .map((b) => {
          // Ce qui doit partir au virement : part sur les articles + forfaits.
          const restant = Math.max(0, b.createurs_cents + b.forfaits_cents - b.suivi_cents);
          return {
            brand_id: b.brand_id,
            nom: b.nom,
            createur: b.createur,
            compte_relie: b.compte_relie,
            ventes_cents: b.ventes_cents,
            createurs_cents: b.createurs_cents,
            forfaits_cents: b.forfaits_cents,
            toi_cents: b.toi_cents,
            a_la_main_cents: restant,
            taux_min: b.taux_min,
            taux_max: b.taux_max,
          };
        })
        .sort((a, b) => b.ventes_cents - a.ventes_cents);

      return {
        cle,
        nom: m.nom,
        commandes: m.commandes.size,
        ventes_cents: m.ventes_cents,
        createurs_cents: m.createurs_cents,
        toi_cents: m.toi_cents,
        port_cents: m.port_cents,
        forfaits_cents: m.forfaits_cents,
        port_solde_cents: m.port_cents - m.forfaits_cents,
        frais_cents: m.frais_complets ? m.frais_cents : null,
        a_la_main_cents: marquesTriees.reduce((s, b) => s + b.a_la_main_cents, 0),
        taux_min: m.taux_min,
        taux_max: m.taux_max,
        marques: marquesTriees,
      };
    });

    // Jamais bloquant : sans Stripe, le reste de l'onglet s'affiche quand meme.
    let retrait = null;
    try {
      retrait = await calculerRetrait();
    } catch (err) {
      console.warn("[versements] retrait indisponible :", err && err.message);
    }

    return res.status(200).json({
      retrait,
      mois: serie,
      total_commission_cents: serie.reduce((s, m) => s + m.toi_cents, 0),
      exigible_cents,
      prochaine_liberation: prochaineLiberation === null
        ? null
        : new Date(prochaineLiberation).toISOString(),
      delai_jours: JOURS_AVANT_VIREMENT,
      cagnotte_livraison: cagnotte,
    });
  } catch (err) {
    console.error("[versements]", err && err.message);
    return res.status(500).json({ error: "Erreur serveur" });
  }
}
