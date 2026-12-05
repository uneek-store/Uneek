// API : /api/admin/brands
// GET    → liste des marques AVEC l'e-mail du créateur et la formule (réservé admin)
// PATCH  → mettre en pause / réactiver, OU changer la formule (gratuit / pro / ambassadeur)
// DELETE → supprimer une marque et notifier le créateur

import { supabaseAdmin } from "../lib/supabase.js";
import { controlerAcces } from "../lib/session.js";
// Ce fichier avait sa propre fonction d'envoi, qui appelait Resend en direct.
// Elle contournait donc le filtre des adresses fictives : supprimer une marque
// inventee aurait ecrit a une vraie personne. Elle utilisait aussi un autre
// expediteur (onboarding@resend.dev). Tout passe par le module commun.
import { envoyer, alerteAdmin, esc } from "../lib/email.js";
import { bienDemarrer, copieCreateurs } from "../lib/email.js";
import { formuleValide } from "../lib/formules.js";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();

  // Reserve aux administrateurs. En mode observation, un echec est
  // seulement trace dans les logs — rien n'est bloque.
  const acces = controlerAcces(req, { admin: true, nom: "/api/admin/brands" });
  if (!acces.ok) return res.status(401).json({ error: "Non autorisé" });

  // La meme liste que /api/brands, mais avec l'e-mail : celui-ci n'a rien a
  // faire sur l'adresse publique, et le panneau admin en a besoin.
  if (req.method === "GET") {
    try {
      // La formule (30 septembre) : si la colonne n'existe pas encore (SQL
      // pas lancé), on relit SANS elle — l'onglet Marques ne doit jamais
      // tomber à cause d'elle.
      // ship_country : pays d'expedition de la marque (frais de port, 3 octobre 2026).
      const COLONNES = "id, name, slug, tagline, city, year, image_url, logo_url, email, is_active, ship_country, products(count), creator_accounts(full_name, email)";
      let { data, error } = await supabaseAdmin
        .from("brands")
        .select(COLONNES + ", formule")
        .order("name");
      if (error) {
        const r = await supabaseAdmin.from("brands").select(COLONNES).order("name");
        if (!r.error) { data = r.data; error = null; }
      }

      if (error) {
        console.error("Error fetching admin brands:", error);
        return res.status(500).json({ error: "Erreur serveur" });
      }

      const brands = (data || []).map((b) => ({
        ...b,
        product_count: b.products?.[0]?.count || 0,
        creator_name: b.creator_accounts?.[0]?.full_name || "",
        // L'adresse du compte createur prime : c'est celle qui recoit
        // reellement les e-mails. Celle de la marque sert de repli.
        email: b.creator_accounts?.[0]?.email || b.email || "",
        products: undefined,
        creator_accounts: undefined,
      }));
      return res.status(200).json(brands);
    } catch (err) {
      console.error("Admin brands GET error:", err);
      return res.status(500).json({ error: "Erreur serveur" });
    }
  }

  // --- POST { brand_id, action: "guide" } : (re)envoyer le guide 3 etapes ---
  // (5 decembre 2026) Pour les createurs inscrits avant la mise en place de
  // l'e-mail automatique. Le destinataire est lu en base, jamais dans la
  // requete : le bouton ne peut ecrire qu'au createur de cette marque.
  if (req.method === "POST") {
    const { brand_id, action } = req.body || {};
    if (!brand_id || action !== "guide") {
      return res.status(400).json({ error: "brand_id et action \"guide\" requis" });
    }
    try {
      const { data: b, error } = await supabaseAdmin
        .from("brands")
        .select("id, name, email, creator_accounts(full_name, email)")
        .eq("id", brand_id)
        .maybeSingle();
      if (error) {
        console.error("Guide brand read error:", error);
        return res.status(500).json({ error: "Erreur serveur" });
      }
      if (!b) return res.status(404).json({ error: "Marque introuvable" });
      const compte = (b.creator_accounts && b.creator_accounts[0]) || {};
      const adresse = compte.email || b.email || "";
      if (!adresse) return res.status(409).json({ error: "Aucune adresse e-mail pour cette marque" });

      const r = await bienDemarrer(adresse, compte.full_name || "", b.name, true);
      if (!r || !r.sent) {
        return res.status(502).json({ error: "E-mail non envoyé (" + ((r && r.reason) || "inconnu") + ")" });
      }
      return res.status(200).json({ success: true, to: adresse });
    } catch (err) {
      console.error("Guide brand error:", err);
      return res.status(500).json({ error: "Erreur serveur" });
    }
  }

  // --- PATCH : mettre une marque en pause, ou la reactiver ---
  // Rien n'est supprime : on bascule is_active. Une marque en pause reste
  // dans la liste ci-dessus, sinon l'admin ne pourrait plus la reactiver.
  // --- PATCH { brand_id, formule } : changer la formule d'une marque ---
  // Seul l'admin passe ici (controlerAcces plus haut). La date du changement
  // est gardée : utile le jour où Stripe changera aussi des formules.
  if (req.method === "PATCH" && req.body && req.body.formule !== undefined && req.body.is_active === undefined) {
    const { brand_id, formule } = req.body;
    if (!brand_id) return res.status(400).json({ error: "brand_id requis" });
    if (!formuleValide(formule)) {
      return res.status(400).json({ error: "formule inconnue : gratuit, pro ou ambassadeur" });
    }
    try {
      const { data, error } = await supabaseAdmin
        .from("brands")
        .update({ formule, formule_modifiee_le: new Date().toISOString() })
        .eq("id", brand_id)
        .select("id, name, formule")
        .maybeSingle();
      if (error) {
        const colonne = /formule/.test(error.message || "");
        console.error("Error updating brand formule:", error);
        return res.status(colonne ? 409 : 500).json({
          error: colonne
            ? "La colonne formule n'existe pas encore : lance outils/sql/2026-09-30-formules.sql dans Supabase."
            : "Erreur serveur",
        });
      }
      if (!data) return res.status(404).json({ error: "Marque introuvable" });
      return res.status(200).json({ success: true, brand_id: data.id, formule: data.formule });
    } catch (err) {
      console.error("Patch brand formule error:", err);
      return res.status(500).json({ error: "Erreur serveur" });
    }
  }

  if (req.method === "PATCH") {
    const { brand_id, is_active } = req.body || {};
    if (!brand_id) return res.status(400).json({ error: "brand_id requis" });
    if (typeof is_active !== "boolean") {
      return res.status(400).json({ error: "is_active doit valoir true ou false" });
    }

    try {
      const { data, error } = await supabaseAdmin
        .from("brands")
        .update({ is_active })
        .eq("id", brand_id)
        .select("id, name, is_active")
        .maybeSingle();

      if (error) {
        console.error("Error updating brand status:", error);
        return res.status(500).json({ error: "Erreur serveur" });
      }
      if (!data) return res.status(404).json({ error: "Marque introuvable" });

      return res.status(200).json({
        success: true,
        brand_id: data.id,
        is_active: data.is_active,
        message: data.is_active ? "Marque reactivee" : "Marque mise en pause",
      });
    } catch (err) {
      console.error("Patch brand error:", err);
      return res.status(500).json({ error: "Erreur serveur" });
    }
  }

  if (req.method === "DELETE") {
    const { brand_id } = req.body || {};
    if (!brand_id) {
      return res.status(400).json({ error: "brand_id requis" });
    }

    try {
      // 0. Récupérer les infos de la marque + email créateur AVANT suppression
      const { data: brand } = await supabaseAdmin
        .from("brands")
        .select("name, email")
        .eq("id", brand_id)
        .single();

      const { data: creator } = await supabaseAdmin
        .from("creator_accounts")
        .select("email, full_name")
        .eq("brand_id", brand_id)
        .single();

      const creatorEmail = creator?.email || brand?.email;
      const creatorName = creator?.full_name || 'Créateur';
      const brandName = brand?.name || 'Votre marque';

      // CONSTAT 15 — ON REGARDE AVANT DE DETRUIRE
      //
      // L'ancienne version enchainait quatre suppressions sans jamais lire
      // le resultat des trois premieres. supabase-js ne leve pas d'erreur :
      // il renvoie { error }. Une suppression refusee passait donc pour
      // reussie et on continuait.
      //
      // Le cas concret : une marque qui a deja vendu. Ses produits sont
      // references par des lignes de commande, la base refuse de les
      // supprimer — mais le compte createur, lui, n'est reference par rien
      // et disparaissait pour de bon. Resultat : la marque et ses produits
      // restaient en ligne, le createur n'avait plus de compte pour y
      // toucher, et il ne recevait meme pas l'e-mail (on rendait la main
      // avant). Etat impossible a rattraper sans passer par la base.
      //
      // Maintenant : on verifie d'abord que tout est supprimable. Si une
      // seule chose bloque, on ne touche a RIEN et on explique pourquoi.

      const { data: products, error: errLecture } = await supabaseAdmin
        .from("products")
        .select("id, name")
        .eq("brand_id", brand_id);

      if (errLecture) {
        console.error("Error reading brand products:", errLecture);
        return res.status(500).json({ error: "Erreur serveur" });
      }

      const productIds = (products || []).map((p) => p.id);

      // Une piece deja vendue interdit la suppression du produit. Autant le
      // dire tout de suite, plutot que de le decouvrir a mi-parcours.
      if (productIds.length > 0) {
        const { data: vendus, error: errVentes } = await supabaseAdmin
          .from("order_items")
          .select("id, product_name")
          .in("product_id", productIds);

        if (errVentes) {
          console.error("Error checking sales:", errVentes);
          return res.status(500).json({ error: "Erreur serveur" });
        }

        if (vendus && vendus.length > 0) {
          return res.status(409).json({
            error: "Cette marque a déjà vendu : ses produits sont rattachés à "
              + vendus.length + " ligne(s) de commande et ne peuvent pas être supprimés "
              + "sans effacer l'historique des ventes. Mets-la plutôt en pause : "
              + "elle disparaît du site, et tout reste en ordre.",
            a_vendu: true,
            lignes_de_commande: vendus.length,
          });
        }
      }

      // A partir d'ici, chaque suppression est verifiee. La premiere qui
      // echoue arrete tout : ce qui a deja ete supprime l'a ete dans l'ordre
      // des dependances, donc l'etat reste coherent, et on dit exactement ou
      // on s'est arrete.
      const etapes = [
        productIds.length > 0
          ? { quoi: "les modifications en attente des produits",
              faire: () => supabaseAdmin.from("product_edits").delete().in("product_id", productIds) }
          : null,
        { quoi: "les modifications en attente de la marque",
          faire: () => supabaseAdmin.from("product_edits").delete().eq("brand_id", brand_id) },
        { quoi: "les produits",
          faire: () => supabaseAdmin.from("products").delete().eq("brand_id", brand_id) },
        { quoi: "le compte créateur",
          faire: () => supabaseAdmin.from("creator_accounts").delete().eq("brand_id", brand_id) },
        { quoi: "la marque",
          faire: () => supabaseAdmin.from("brands").delete().eq("id", brand_id) },
      ].filter(Boolean);

      const faites = [];
      for (const etape of etapes) {
        const { error: errEtape } = await etape.faire();
        if (errEtape) {
          console.error("[suppression marque] arret sur « " + etape.quoi + " » :", errEtape.message);
          try {
            await alerteAdmin("Suppression de marque interrompue",
              [
                "<strong>" + esc(brandName) + "</strong>",
                "Arrêté sur : " + esc(etape.quoi),
                "Déjà supprimé : " + esc(faites.join(" · ") || "rien"),
                "Raison : " + esc(errEtape.message || ""),
              ],
              "Ouvrir le panneau admin");
          } catch (e) {
            console.error("[email] alerte suppression ignoree :", e && e.message);
          }
          return res.status(500).json({
            error: "La suppression s'est arrêtée sur « " + etape.quoi + " ». "
              + (faites.length
                  ? "Ce qui précède a bien été supprimé : " + faites.join(", ") + ". "
                  : "Rien n'a été supprimé. ")
              + "Rien d'autre n'a été touché.",
            etape_bloquante: etape.quoi,
            deja_supprime: faites,
          });
        }
        faites.push(etape.quoi);
      }

      // 5. Notifier le créateur par email
      let emailResult = { sent: false };
      if (creatorEmail) {
        // envoyer() ne leve jamais et applique le filtre des adresses fictives.
        // Les noms sont echappes : une marque appelee <b>X</b> casserait sinon
        // la mise en page de l'e-mail.
        emailResult = await envoyer({
          to: creatorEmail,
          bcc: copieCreateurs(),
          subject: 'UNEEK — Votre marque a été retirée',
          html:
            '<div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:20px">'
            + '<h2 style="font-size:20px">UNEEK</h2>'
            + '<p>Bonjour ' + esc(creatorName) + ',</p>'
            + '<p>Nous vous informons que votre marque <strong>' + esc(brandName) + '</strong> a été retirée de la plateforme UNEEK.</p>'
            + '<p>Vos produits et votre compte créateur associés ont été supprimés.</p>'
            + '<p>Si vous avez des questions, contactez-nous à <a href="mailto:contact@uneek.store">contact@uneek.store</a>.</p>'
            + '<p style="color:#888;font-size:12px;margin-top:24px">— L\'équipe UNEEK</p>'
            + '</div>',
        });
      }

      return res.status(200).json({
        success: true,
        message: "Marque supprimée avec succès",
        notification: {
          email: creatorEmail,
          sent: emailResult.sent
        }
      });
    } catch (err) {
      console.error("Delete brand error:", err);
      return res.status(500).json({ error: "Erreur serveur" });
    }
  }

  return res.status(405).json({ error: "Method not allowed" });
}
