// API : /api/orders
// GET  → liste toutes les commandes (admin)
// POST → créer une nouvelle commande (checkout)

import Stripe from "stripe";
import { supabaseAdmin } from "./lib/supabase.js";
import { stockParCouleur, lireStock, ecrireStock, stockTotal } from "./lib/stock.js";
import { controlerAcces, lireJetonClient } from "./lib/session.js";
import { limiter } from "./lib/limite.js";
import { nomTransporteur, lienSuivi } from "./lib/suivi.js";
import { calculerFrais, paysValide, paysExpeditionValide, PAYS_LIVRES, PAYS_MARQUE_PAR_DEFAUT } from "./lib/livraison.js";
// Parts des createurs, notification des createurs, remboursement d'une
// commande refusee : partages avec le webhook Stripe (12 octobre 2026).
import { inscrireVirements, notifierCreateurs, rembourserPaiement } from "./lib/paiement.js";
import crypto from "crypto";
import {
  confirmationCommande,
  alerteAdmin,
  envoyerTous,
  ligneArticle,
  esc,
  prix,
} from "./lib/email.js";

// Demande a Stripe si ce paiement a bien abouti, et pour le bon montant.
// On ne croit jamais le navigateur sur parole : sans ce controle, il
// suffirait d'envoyer un identifiant de paiement au hasard pour obtenir une
// commande marquee payee.
// Renvoie null si Stripe est injoignable — dans ce cas la commande reste en
// attente et le webhook la corrigera : on ne perd jamais une commande deja
// payee a cause d'un incident reseau.
async function verifierPaiement(paymentIntentId, montantAttenduEnCents) {
  if (!paymentIntentId || !process.env.STRIPE_SECRET_KEY) return null;
  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
    if (pi.status !== "succeeded") {
      return { paye: false, motif: pi.status };
    }
    // Un paiement deja rembourse (meme en partie) reste « succeeded » chez
    // Stripe. Sans ce controle, un client rembourse pour une commande refusee
    // pouvait renvoyer le meme paiement avec un autre panier et obtenir une
    // commande payee gratuitement (relecture independante du 12 octobre).
    const ch = pi.latest_charge;
    if (ch && typeof ch === "object" && (ch.refunded || (ch.amount_refunded || 0) > 0)) {
      console.error("[paiement]", paymentIntentId, "deja rembourse — refuse comme paiement d'une commande");
      return { paye: false, motif: "deja_rembourse" };
    }
    // Tolerance d'un centime : les deux montants viennent du meme catalogue,
    // un ecart plus large signale une tentative de payer moins que le panier.
    if (Math.abs(pi.amount - montantAttenduEnCents) > 1) {
      console.error(
        "[paiement] montant incoherent :", pi.amount, "au lieu de",
        montantAttenduEnCents, "pour", paymentIntentId
      );
      return { paye: false, motif: "montant_incoherent" };
    }
    const charge = pi.latest_charge;
    return { paye: true, chargeId: (charge && (charge.id || charge)) || null };
  } catch (err) {
    console.error("[paiement] verification impossible :", err && err.message);
    return null;
  }
}

// inscrireVirements vit maintenant dans api/lib/paiement.js : le webhook
// Stripe en a besoin aussi, pour les paiements confirmes apres coup.

function generateOrderNumber() {
  const date = new Date();
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `UNEEK-${y}${m}${d}-${rand}`;
}

// Client connecte (11 novembre 2026) : le jeton client est signe
// ({cid, exp}.signature). L'ancienne lecture (base64 « id:... ») renvoyait
// un morceau de JSON au lieu de l'identifiant : la base refusait la
// commande d'un client CONNECTE, apres que sa carte a ete debitee.
// Jeton illisible = commande sans compte client, jamais un refus.
function parseToken(token) {
  try {
    const lu = lireJetonClient(token);
    const id = lu && lu.ok ? String(lu.customerId) : null;
    return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
  } catch {
    return null;
  }
}


// La regle de stock vit maintenant dans api/lib/stock.js — une seule fois
// pour tout le projet (constat 19). Elle etait recopiee ici a l'identique.
// stockTotal sert a tenir a jour la colonne "stock" (constat 16) : les
// panneaux la lisent quand le detail par taille est vide, et elle n'avait
// jamais bouge depuis la creation du produit. Releve du 7 septembre : le
// produit "hoodie poul" annoncait 18 alors que le detail totalisait 17.

// CONSTAT 03 — deux exemplaires du meme article passaient avec une piece
// en stock.
// Le panier du site ajoute UNE LIGNE par exemplaire : trois fois le meme
// tee-shirt en M, ce sont trois lignes de quantite 1. La verification se
// faisait ligne par ligne : chacune voyait "1 disponible >= 1 demande" et
// passait. Le decrement, lui, relisait a chaque tour le stock d'origine
// garde en memoire, et ecrivait donc trois fois la meme valeur : trois
// vendus, un seul decompte.
// On regroupe donc par article + taille + couleur AVANT de verifier et
// AVANT de decrementer. Les lignes de la commande, elles, restent telles
// que le client les a composees : rien ne change de ce qu'il voit.
function regrouperParVariante(items) {
  const par = new Map();
  for (const item of items || []) {
    const cle = [item.product_id, item.size || "", item.color || ""].join("\u0000");
    const q = Math.max(1, parseInt(item.quantity, 10) || 1);
    const deja = par.get(cle);
    if (deja) deja.quantity += q;
    else par.set(cle, {
      product_id: item.product_id,
      size: item.size || null,
      color: item.color || null,
      quantity: q,
    });
  }
  return Array.from(par.values());
}

// CONSTAT 02 — le stock partait avant le paiement et ne revenait jamais.
// La reservation est ce qui empeche de vendre deux fois la meme piece entre
// le panier et le paiement : on la garde. Ce qui manquait, c'est de pouvoir
// la DEFAIRE. reserverStock rend un journal de ce qu'il a change, valeur
// d'origine comprise ; restituerStock remet exactement ces valeurs.
//
// Le journal contient la valeur AVANT, pas un delta : remettre la valeur
// d'origine est juste meme si l'ecriture a echoue a mi-chemin, alors qu'un
// "+ 1" applique deux fois inventerait du stock.
async function reserverStock(lignes, produits) {
  const journal = [];
  for (const ligne of lignes) {
    const produit = produits.find((p) => p.id === ligne.product_id);
    if (!ligne.size || !produit || !produit.sizes_stock) continue;

    const avant = produit.sizes_stock;
    const disponible = lireStock(avant, ligne.size, ligne.color) || 0;
    const apres = ecrireStock(
      avant, ligne.size, ligne.color, Math.max(0, disponible - ligne.quantity));

    const { error } = await supabaseAdmin
      .from("products")
      .update({ sizes_stock: apres, stock: stockTotal(apres) })
      .eq("id", produit.id);

    if (error) {
      // On s'arrete au premier refus : le journal contient exactement ce
      // qui a ete ecrit jusque-la, et l'appelant peut tout remettre.
      console.error("[stock] reservation refusee pour", produit.id, ":", error.message);
      return { ok: false, journal, produit: produit.name || produit.id };
    }

    journal.push({ product_id: produit.id, sizes_stock_avant: avant });
    // La copie en memoire suit, sinon deux lignes du meme produit mais de
    // tailles differentes reliraient toutes les deux le stock d'origine.
    produit.sizes_stock = apres;
  }
  return { ok: true, journal };
}

async function restituerStock(journal) {
  for (const entree of (journal || []).slice().reverse()) {
    const { error } = await supabaseAdmin
      .from("products")
      .update({
        sizes_stock: entree.sizes_stock_avant,
        stock: stockTotal(entree.sizes_stock_avant),
      })
      .eq("id", entree.product_id);
    if (error) {
      // Rien d'autre a tenter ici : on le dit fort, pour que ca se voie
      // dans les journaux Vercel plutot que de disparaitre en silence.
      console.error("[stock] RESTITUTION IMPOSSIBLE pour", entree.product_id,
        ":", error.message, "— stock a corriger a la main");
    }
  }
}

// Telephone tel que saisi, nettoye. null si vide.
function telephonePropre(v) {
  const t = String(v == null ? "" : v).replace(/[^0-9+()\-.\/ ]/g, "").replace(/\s+/g, " ").trim().slice(0, 30);
  return t || null;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    // --- GET : liste toutes les commandes avec leurs items ---
    if (req.method === "GET") {
      // Cette liste contient les noms, adresses et e-mails des clients.
      // Elle n'a rien a faire en acces libre. Le POST juste en dessous
      // reste public : c'est le passage de commande.
      const acces = controlerAcces(req, { admin: true, nom: "/api/orders (GET)" });
      if (!acces.ok) return res.status(401).json({ error: "Non autorisé" });

      const { data: rawOrders, error } = await supabaseAdmin
        .from("orders")
        .select("*, order_items(*, products(name), brands(name))")
        .order("created_at", { ascending: false });

      if (error) {
        console.error("Error fetching orders:", error);
        return res.status(500).json({ error: "Erreur serveur" });
      }

      // Reformatter pour le frontend admin
      const orders = (rawOrders || []).map(order => {
        const items = (order.order_items || []).map(item => ({
          product_name: item.product_name || item.products?.name || "",
          brand_name: item.brands?.name || "",
          quantity: item.quantity,
          size: item.size,
          color: item.color || null,
          price: item.product_price,
          commission_amount: item.commission_amount || 0,
          creator_payout: item.creator_payout || 0,
          fulfillment_status: item.fulfillment_status || "pending",
          shipping_payout: item.shipping_payout || 0,
          // Numero de suivi saisi par le createur (30 septembre 2026).
          tracking_number: item.tracking_number || null,
          tracking_carrier_name: nomTransporteur(item.tracking_carrier) || null,
          tracking_url: item.tracking_number ? lienSuivi(item.tracking_number) : null,
          shipped_at: item.shipped_at || null,
        }));

        // Statut global d'expédition basé sur les items
        const statuses = items.map(i => i.fulfillment_status);
        let shipping_status = "pending";
        if (statuses.length > 0 && statuses.every(s => s === "shipped" || s === "delivered")) {
          shipping_status = "shipped";
        } else if (statuses.some(s => s === "returned")) {
          shipping_status = "returned";
        }

        return {
          id: order.id,
          order_number: order.order_number,
          customer_name: order.customer_name,
          customer_nickname: order.customer_nickname || null,
          customer_phone: order.customer_phone || null,
          customer_email: order.customer_email,
          shipping_address: order.shipping_address,
          total_amount: order.total_amount,
          uneek_commission: order.uneek_commission,
          status: order.status,
          // Sans ce champ, l'admin ne pouvait pas distinguer une vente d'un
          // panier abandonne au paiement : les deux s'affichaient a l'identique,
          // avec leur montant, dans la liste des commandes.
          payment_status: order.payment_status || "pending",
          // Frais de port payes par le client (30 septembre 2026).
          shipping_country: order.shipping_country || null,
          shipping_fee: order.shipping_fee || 0,
          service_fee: order.service_fee || 0,
          shipping_status,
          created_at: order.created_at,
          items,
        };
      });

      return res.status(200).json({ orders });
    }

    // --- POST : créer une nouvelle commande ---
    if (req.method === "POST") {
      // Passer commande est public, et c'est l'appel le plus couteux du site :
      // il ecrit trois tables, decremente les stocks et envoie trois e-mails.
      // En boucle, il noierait la base de fausses commandes et ferait grimper
      // la facture. Un client reel en passe une, pas quinze en cinq minutes.
      if (limiter(req, res, {
        cle: "commande",
        max: 15,
        secondes: 300,
        message: "Trop de commandes d'affilée. Attends quelques minutes, ou écris-nous à contact@uneek.store.",
      })) return;

      const { customer, items, payment_intent_id } = req.body;

      // UN PAIEMENT = UNE COMMANDE (12 octobre 2026).
      // Sans ce controle, renvoyer deux fois le meme identifiant de paiement
      // (rechargement, double clic, ou requete rejouee expres) creait une
      // deuxieme commande payee, une deuxieme part createur, un deuxieme
      // colis — pour un seul paiement. Mesure par tests-argent.mjs.
      // La commande deja enregistree est renvoyee telle quelle : le client
      // qui recharge la page voit sa confirmation, rien n'est cree.
      if (payment_intent_id) {
        const { data: deja, error: errDeja } = await supabaseAdmin
          .from("orders")
          .select("id, order_number, total_amount, uneek_commission, status")
          .eq("payment_id", payment_intent_id);
        if (errDeja) {
          console.error("[commande] verification du paiement deja utilise impossible :", errDeja.message);
          return res.status(500).json({ error: "Erreur serveur, réessaie dans un instant." });
        }
        if (deja && deja.length && deja[0].status === "cancelled") {
          return res.status(409).json({
            error: "Cette commande a été annulée. Si le remboursement n'apparaît pas sur ton compte d'ici quelques jours, écris-nous à contact@uneek.store.",
          });
        }
        if (deja && deja.length) {
          console.warn("[commande] paiement", payment_intent_id, "deja enregistre :",
            deja[0].order_number, "— aucune nouvelle commande");
          return res.status(200).json({
            success: true,
            deja_enregistree: true,
            order: {
              id: deja[0].id,
              order_number: deja[0].order_number,
              total: deja[0].total_amount,
              commission: deja[0].uneek_commission,
            },
          });
        }
      }

      // Refus APRES paiement (piece partie, produit retire) : le client a deja
      // paye, on le rembourse aussitot et on le lui dit.
      const refuser = async (code, message) => {
        let texte = String(message).replace(/[.\s]*$/, ".");
        if (payment_intent_id) {
          const rembourse = await rembourserPaiement(payment_intent_id, message);
          texte += rembourse
            ? " Ton paiement a été remboursé automatiquement."
            : " Écris-nous à contact@uneek.store, on te rembourse.";
          try {
            await alerteAdmin("Commande refusée après paiement", [
              esc(message),
              rembourse
                ? "Client remboursé automatiquement par Stripe."
                : "<strong>REMBOURSEMENT À VÉRIFIER</strong> dans Stripe (paiement " + esc(payment_intent_id) + ").",
              "Client : " + esc((customer && customer.email) || ""),
            ], "Voir les commandes");
          } catch (err) { /* un e-mail ne bloque jamais */ }
        }
        return res.status(code).json({ error: texte });
      };

      if (!customer?.email || !customer?.name || !customer?.address) {
        return res.status(400).json({ error: "Informations client manquantes" });
      }
      if (!items || items.length === 0) {
        return res.status(400).json({ error: "Panier vide" });
      }

      // Récupérer le customer_id si un token est fourni
      let customerId = null;
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith("Bearer ")) {
        customerId = parseToken(authHeader.split(" ")[1]);
      }

      // Récupérer les vrais prix depuis la base
      const productIds = items.map((i) => i.product_id);
      const { data: products, error: prodError } = await supabaseAdmin
        .from("products")
        .select("id, price, brand_id, name, commission_percent, sizes_stock")
        .in("id", productIds);

      if (prodError || !products) {
        return res.status(500).json({ error: "Erreur récupération produits" });
      }

      // Vérifier le stock AVANT de créer la commande.
      // Sur les TOTAUX par variante, pas ligne par ligne : voir le commentaire
      // de regrouperParVariante plus haut (constat 03).
      const demande = regrouperParVariante(items);

      for (const ligne of demande) {
        const product = products.find((p) => p.id === ligne.product_id);
        if (!product) {
          return refuser(400, `Produit introuvable`);
        }
        if (ligne.size && product.sizes_stock) {
          if (stockParCouleur(product.sizes_stock) && !ligne.color) {
            return refuser(400, `Couleur requise pour ${product.name}`);
          }
          const available = lireStock(product.sizes_stock, ligne.size, ligne.color);
          if (available === null) {
            return refuser(400, `Combinaison indisponible pour ${product.name} (${ligne.color || ""} ${ligne.size})`);
          }
          if (available < ligne.quantity) {
            const quoi = (ligne.color ? ligne.color + " " : "") + ligne.size;
            return refuser(400, `Stock insuffisant pour ${product.name} ${quoi} (${available} restant(s)`
                + `, ${ligne.quantity} demandé${ligne.quantity > 1 ? "s" : ""})`);
          }
        }
      }

      let totalAmount = 0;
      let totalCommission = 0;
      const orderItems = items.map((item) => {
        const product = products.find((p) => p.id === item.product_id);
        if (!product) throw new Error(`Produit ${item.product_id} non trouvé`);

        // Quantite entiere et positive, comme la regle du stock : une quantite
        // negative ou decimale baissait le total sans baisser le colis.
        const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
        const lineTotal = product.price * qty;
        // Taux de base : 15 % (decision d'Axel, 3 octobre 2026). Il ne sert que
        // si le produit n'a pas de taux negocie enregistre.
        const commissionPercent = product.commission_percent || 15;
        const commissionAmount = Math.round(lineTotal * commissionPercent) / 100;
        const creatorPayout = lineTotal - commissionAmount;

        totalAmount += lineTotal;
        totalCommission += commissionAmount;

        return {
          product_id: product.id,
          brand_id: product.brand_id,
          product_name: product.name,
          product_price: product.price,
          quantity: qty,
          size: item.size || null,
          color: item.color || null,
          commission_percent: commissionPercent,
          commission_amount: commissionAmount,
          creator_payout: creatorPayout,
          fulfillment_status: "pending",
        };
      });

      // FRAIS DE PORT (30 septembre 2026) — reference : api/lib/livraison.js.
      // Livraison une fois par commande + frais de service par marque, payes
      // par le client ; un forfait par marque verse au createur.
      // Jamais de refus ici : quand cette ligne s'execute, le client a deja
      // paye. Un pays manquant (ancien onglet) est lu dans l'adresse ; a
      // defaut, le calcul traite chaque colis comme partant a l'etranger, et
      // un montant qui ne colle pas est signale "non paye" plus bas, comme
      // avant — la commande existe quand meme.
      let paysClient = paysValide(customer.country);
      if (!paysClient) {
        const fin = String(customer.address || "").split(",").pop().trim().toLowerCase();
        paysClient = Object.keys(PAYS_LIVRES).find((k) => PAYS_LIVRES[k].toLowerCase() === fin) || null;
      }
      const marquesDuPanier = [...new Set(orderItems.map((l) => l.brand_id).filter(Boolean))];
      let paysDesMarques = [];
      if (marquesDuPanier.length) {
        const { data: lignesMarques, error: errMarques } = await supabaseAdmin
          .from("brands")
          .select("id, ship_country")
          .in("id", marquesDuPanier);
        if (errMarques) {
          console.error("[livraison] pays des marques illisible :", errMarques.message,
            "— marques traitees comme belges");
        }
        paysDesMarques = marquesDuPanier.map((id) => {
          const m = (lignesMarques || []).find((x) => String(x.id) === String(id));
          return { brand_id: id, pays: m ? m.ship_country : null };
        });
      }
      const frais = calculerFrais(paysClient, paysDesMarques);

      // Le forfait de chaque marque sur sa PREMIERE ligne : une marque, un
      // colis, un forfait — meme avec plusieurs pieces.
      const dejaPorte = new Set();
      for (const l of orderItems) {
        const id = l.brand_id ? String(l.brand_id) : null;
        if (id && !dejaPorte.has(id) && frais.forfaits[id] !== undefined) {
          l.shipping_payout = frais.forfaits[id] / 100;
          dejaPorte.add(id);
        } else {
          l.shipping_payout = 0;
        }
      }
      const totalArticles = totalAmount;
      totalAmount = Math.round(totalArticles * 100 + frais.total_frais) / 100;

      // Le montant vient d'etre calcule a partir des prix du catalogue et
      // des frais de port, pas de ce qu'annonce le navigateur : c'est lui qui
      // fait foi face a Stripe.
      const paiement = await verifierPaiement(
        payment_intent_id,
        Math.round(totalAmount * 100)
      );
      const paye = !!(paiement && paiement.paye);

      // Paiement deja rembourse : il a servi a une commande refusee. On
      // n'ecrit RIEN — sinon le webhook pourrait plus tard faire passer cette
      // commande « payee » (relecture independante du 12 octobre).
      if (paiement && paiement.motif === "deja_rembourse") {
        return res.status(409).json({
          error: "Ce paiement a déjà été remboursé. Recommence ta commande depuis ton panier.",
        });
      }

      // Créer la commande
      const ligneCommande = {
          order_number: generateOrderNumber(),
          customer_email: customer.email,
          customer_name: customer.name,
          customer_nickname: customer.nickname || null,
          // Telephone du client (18 novembre 2026). Nettoye : chiffres, espaces,
          // + ( ) - . / seulement, 30 caracteres au plus. Pas exige ici : un
          // onglet ouvert avant la mise a jour ne doit pas bloquer une commande
          // deja payee — c'est le formulaire qui l'exige.
          customer_phone: telephonePropre(customer.phone),
          customer_id: customerId,
          shipping_address: customer.address,
          // La langue lue par le client au moment de la commande. Elle sert a
          // ecrire la confirmation, ET l'e-mail « ton colis est parti » envoye
          // des jours plus tard, quand plus rien d'autre ne la connait.
          lang: customer.lang || null,
          // Ce que le client a paye : articles + livraison + frais de service.
          total_amount: totalAmount,
          uneek_commission: totalCommission,
          shipping_country: paysClient,
          shipping_fee: frais.livraison / 100,
          service_fee: frais.service / 100,
          // Toujours enregistre, meme si la verification n'a pas abouti :
          // c'est la cle qui permet au webhook de retrouver la commande.
          payment_id: payment_intent_id || null,
          payment_status: paye ? "paid" : "pending",
          stripe_charge_id: paye ? paiement.chargeId : null,
          paid_at: paye ? new Date().toISOString() : null,
          status: "new",
      };
      let { data: order, error: orderError } = await supabaseAdmin
        .from("orders").insert(ligneCommande).select().single();
      // Filet (11 novembre 2026) : si la base refuse la commande a cause du
      // compte client, on l'enregistre sans compte. Une commande payee ne
      // doit jamais se perdre pour un detail de rattachement.
      if (orderError && orderError.code !== "23505" && ligneCommande.customer_id) {
        console.error("[commande] refusee avec le compte client", ligneCommande.customer_id,
          ":", orderError.message, "— nouvel essai sans compte");
        ligneCommande.customer_id = null;
        ({ data: order, error: orderError } = await supabaseAdmin
          .from("orders").insert(ligneCommande).select().single());
      }

      if (orderError && orderError.code === "23505" && payment_intent_id) {
        // Deux envois simultanes du meme paiement : la base n'en garde qu'un
        // (index unique sur orders.payment_id). Celui-ci s'arrete ici, avant
        // tout stock, toute part createur et tout e-mail.
        const { data: gagnante } = await supabaseAdmin
          .from("orders").select("id, order_number, total_amount, uneek_commission")
          .eq("payment_id", payment_intent_id);
        const g = (gagnante || [])[0];
        console.warn("[commande] envoi simultane du paiement", payment_intent_id, "— doublon ecarte");
        return res.status(200).json({
          success: true, deja_enregistree: true,
          order: g ? { id: g.id, order_number: g.order_number, total: g.total_amount, commission: g.uneek_commission } : null,
        });
      }
      // DERNIER FILET (11 novembre 2026) : la commande ne s'ecrit toujours
      // pas. Jamais de client debite sans commande : on le rembourse tout de
      // suite et l'admin recoit une alerte (refuser fait les deux).
      if (orderError) {
        console.error("Error creating order:", orderError);
        if (paye) {
          return refuser(500, "Ta commande n'a pas pu être enregistrée (" + (orderError.code || "erreur") + ")");
        }
        return res.status(500).json({ error: "Erreur création commande", code: orderError.code || null });
      }

      const itemsWithOrderId = orderItems.map((item) => ({
        ...item,
        order_id: order.id,
      }));

      const { error: itemsError } = await supabaseAdmin
        .from("order_items")
        .insert(itemsWithOrderId);

      if (itemsError) {
        console.error("Error creating order items:", itemsError);
        // Meme filet : commande incomplete = annulee et client rembourse.
        if (paye) {
          await supabaseAdmin.from("orders")
            .update({ status: "cancelled", payment_status: "failed" }).eq("id", order.id);
          return refuser(500, "Ta commande n'a pas pu être enregistrée (" + (itemsError.code || "articles") + ")");
        }
        return res.status(500).json({ error: "Erreur ajout produits à la commande" });
      }

      // Réserver le stock (constat 02).
      // La reservation vient APRES l'ecriture de la commande : si la commande
      // n'a pas pu s'ecrire, aucun stock n'a bouge. Et si c'est la reservation
      // qui echoue, on remet tout ce qui avait deja ete pris avant de rendre
      // la main — l'ancien code laissait le stock ampute et le client sans
      // rien.
      const reservation = await reserverStock(demande, products);

      if (!reservation.ok) {
        // On remet d'abord ce qui avait ete pris : c'est ce qui compte.
        await restituerStock(reservation.journal);
        // La commande existe deja en base ; on la marque plutot que de la
        // detruire, pour qu'elle reste tracable. Si ce marquage echoue (par
        // exemple parce que la colonne n'accepte pas cette valeur), on le
        // dit dans les journaux mais on repond quand meme au client : le
        // stock, lui, est en ordre.
        const { error: errMarque } = await supabaseAdmin
          .from("orders")
          .update({ status: "cancelled", payment_status: "failed" })
          .eq("id", order.id);
        if (errMarque) {
          console.error("[commande] " + (order.order_number || order.id)
            + " n'a pas pu etre marquee annulee :", errMarque.message);
        }
        // Le client a deja paye a ce stade : on le rembourse (12 octobre 2026).
        // L'ancien message disait « rien ne t'a ete debite » — c'etait faux.
        return refuser(409, "Le stock de « " + (reservation.produit || "un article")
          + " » vient de partir. Ta commande n'a pas été validée");
      }

      // Ce que la reservation a pris, et comment le rendre. Le jour ou le
      // paiement Stripe s'intercale ici, c'est cette ligne qu'il faut lire :
      // paiement confirme  -> ne rien faire, la reservation devient la vente
      // paiement echoue ou abandonne -> restituerStock(journal), puis passer
      //                                 la commande en payment_status "failed"
      // Voir aussi PATCH action "annuler" plus bas, qui fait exactement ca a
      // partir des lignes de la commande.
      console.log("[stock] reserve pour " + (order.order_number || order.id) + " : "
        + reservation.journal.map((e) => e.product_id).join(", "));

      // Inscrire la part de chaque createur sur la liste des virements.
      // APRES la reservation du stock (12 octobre 2026) : une commande annulee
      // faute de stock ne doit laisser aucune part createur derriere elle.
      // C'est ce que le robot des virements viendra lire. Sans cette etape,
      // l'argent reste indefiniment chez UNEEK.
      // Volontairement sans jamais faire echouer la commande : le client a
      // paye, sa commande doit exister. Une part manquante se rattrape a la
      // main ; une commande perdue, non. Tout echec est donc trace en clair.
      if (paye) {
        try {
          await inscrireVirements(order, orderItems, paiement && paiement.chargeId);
        } catch (err) {
          console.error("[virements] echec pour la commande",
            order.order_number, ":", err && err.message);
        }
      } else {
        console.warn("[virements] commande", order.order_number,
          "non payee a la creation : parts createurs a inscrire plus tard");
      }


      // --- Notifications par e-mail ---
      // Placees APRES la commande et le decrement de stock, et enfermees dans
      // un try : si Resend est indisponible, la commande reste valide.
      try {
        // La langue lue par le client au moment de la commande, envoyee par
        // le site. Elle sert a ecrire l'e-mail, elle n'est pas enregistree.
        const pourEmail = {
          ...order,
          customer_phone: customer.phone || null,
          lang: customer.lang || null,
        };
        const brandIds = [...new Set(orderItems.map((i) => i.brand_id).filter(Boolean))];

        const { data: marques } = await supabaseAdmin
          .from("brands")
          .select("id, name, email, ship_country")
          .in("id", brandIds);

        // Le client voit la marque sous chaque article : c'est ce qui fait
        // comprendre qu'UNEEK reunit des createurs, et non un seul magasin.
        const articlesClient = orderItems.map((i) => {
          const marque = (marques || []).find((m) => m.id === i.brand_id);
          // brand_country (26 octobre 2026) : « Vendu par marque — pays » dans
          // la confirmation. Pays non renseigne = Belgique, comme le calcul
          // des frais (api/lib/livraison.js).
          return marque
            ? { ...i, brand_name: marque.name, brand_country: paysExpeditionValide(marque.ship_country) || PAYS_MARQUE_PAR_DEFAUT }
            : i;
        });

        const taches = [confirmationCommande(pourEmail, articlesClient)];

        // Alerte interne : etre prevenu de chaque commande sans avoir a
        // surveiller le panneau admin.
        taches.push(alerteAdmin(
          "Nouvelle commande " + (order.order_number || ""),
          [
            "<strong>" + esc(order.customer_name) + "</strong>",
            orderItems.map((i) => ligneArticle(i)).join("<br>"),
            "Total : " + prix(order.total_amount),
            "Livraison : " + esc(order.shipping_address),
            paye
              ? "Paiement : confirmé par Stripe"
              : "<strong>Paiement : NON CONFIRMÉ</strong> (" + esc((paiement && paiement.motif) || "Stripe injoignable")
                + "). Les créateurs ne sont pas prévenus tant que Stripe ne confirme pas.",
          ],
          "Voir la commande"
        ));

        await envoyerTous(taches);

        // Les createurs ne sont prevenus QUE d'une commande payee (12 octobre
        // 2026). Avant, une commande au paiement non confirme leur etait
        // annoncee, et apparaissait a expedier dans leur panneau. Si la banque
        // confirme plus tard, c'est le webhook Stripe qui les previent.
        if (paye) await notifierCreateurs(pourEmail, orderItems);
      } catch (err) {
        console.error("[email] notifications de commande ignorees :", err && err.message);
      }

      return res.status(201).json({
        success: true,
        order: {
          id: order.id,
          order_number: order.order_number,
          total: totalAmount,
          commission: totalCommission,
        },
      });
    }

    // --- PATCH : annuler une commande et rendre son stock ---
    // C'est la contrepartie de la reservation. Aujourd'hui c'est
    // l'administrateur qui s'en sert ; demain, c'est ce que le retour de
    // Stripe appellera quand un paiement n'aboutit pas.
    if (req.method === "PATCH") {
      const acces = controlerAcces(req, { admin: true, nom: "/api/orders (PATCH)" });
      if (!acces.ok) return res.status(401).json({ error: "Non autorisé" });

      const { order_id, action } = req.body || {};
      if (!order_id) return res.status(400).json({ error: "order_id requis" });
      if (action !== "annuler") {
        return res.status(400).json({ error: "Action inconnue" });
      }

      const { data: commande, error: errCommande } = await supabaseAdmin
        .from("orders")
        .select("id, order_number, status, payment_status")
        .eq("id", order_id)
        .maybeSingle();

      if (errCommande) {
        console.error("Error reading order:", errCommande);
        return res.status(500).json({ error: "Erreur serveur" });
      }
      if (!commande) return res.status(404).json({ error: "Commande introuvable" });

      // Garde-fou : rendre deux fois le stock d'une meme commande
      // inventerait des pieces qui n'existent pas.
      if (commande.status === "cancelled") {
        return res.status(200).json({
          success: true, deja_annulee: true,
          message: "Cette commande était déjà annulée, le stock n'a pas été rendu deux fois.",
        });
      }

      const { data: lignes, error: errLignes } = await supabaseAdmin
        .from("order_items")
        .select("product_id, size, color, quantity")
        .eq("order_id", order_id);

      if (errLignes) {
        console.error("Error reading order items:", errLignes);
        return res.status(500).json({ error: "Erreur serveur" });
      }

      // ORDRE VOULU : on marque la commande annulee AVANT de rendre le stock.
      // L'inverse serait dangereux — si le marquage echouait apres coup, un
      // second appel repasserait le garde-fou "deja annulee" et rendrait le
      // stock une deuxieme fois, inventant des pieces qui n'existent pas.
      // Ici, un marquage qui echoue veut dire qu'aucun stock n'a bouge :
      // reessayer est sans danger.
      const { error: errMarquage } = await supabaseAdmin
        .from("orders")
        .update({ status: "cancelled", payment_status: "cancelled" })
        .eq("id", order_id);

      if (errMarquage) {
        console.error("Error cancelling order:", errMarquage);
        return res.status(500).json({
          error: "La commande n'a pas pu être marquée annulée. Rien n'a été touché, tu peux réessayer.",
        });
      }

      // On relit le stock actuel et on rajoute les quantites de la commande :
      // le stock a pu bouger depuis, on ne peut pas simplement reposer une
      // ancienne valeur.
      const ids = [...new Set((lignes || []).map((l) => l.product_id).filter(Boolean))];
      const { data: produits } = ids.length
        ? await supabaseAdmin.from("products").select("id, name, sizes_stock").in("id", ids)
        : { data: [] };

      const rendus = [];
      const manques = [];
      for (const ligne of regrouperParVariante(lignes || [])) {
        const produit = (produits || []).find((p) => p.id === ligne.product_id);
        if (!ligne.size || !produit || !produit.sizes_stock) continue;
        const actuel = lireStock(produit.sizes_stock, ligne.size, ligne.color) || 0;
        const rendu = ecrireStock(
          produit.sizes_stock, ligne.size, ligne.color, actuel + ligne.quantity);
        const { error } = await supabaseAdmin
          .from("products")
          .update({ sizes_stock: rendu, stock: stockTotal(rendu) })
          .eq("id", produit.id);
        if (error) {
          console.error("[stock] restitution refusee pour", produit.id, ":", error.message);
          manques.push((produit.name || produit.id) + " " + (ligne.color ? ligne.color + " " : "")
            + ligne.size + " +" + ligne.quantity);
          continue;
        }
        produit.sizes_stock = rendu;
        rendus.push((produit.name || produit.id) + " " + (ligne.color ? ligne.color + " " : "")
          + ligne.size + " +" + ligne.quantity);
      }

      try {
        const lignesMail = ["Stock rendu : "
          + (rendus.length ? esc(rendus.join(" · ")) : "aucun article à rendre")];
        if (manques.length) {
          lignesMail.push("<strong>À CORRIGER À LA MAIN</strong> — n'a pas pu être rendu : "
            + esc(manques.join(" · ")));
        }
        await alerteAdmin("Commande annulée " + (commande.order_number || ""),
          lignesMail, "Voir les commandes");
      } catch (err) {
        console.error("[email] avis d'annulation ignore :", err && err.message);
      }

      return res.status(200).json({
        success: true,
        stock_rendu: rendus,
        stock_non_rendu: manques,
      });
    }

    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    console.error("Orders API error:", err);
    return res.status(500).json({ error: "Erreur serveur" });
  }
}
