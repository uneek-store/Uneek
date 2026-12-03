// API : /api/auth
// POST → connexion créateur ou admin, changement email/mot de passe

import { supabaseAdmin } from "./lib/supabase.js";
import { creerJeton, lireJeton, jetonDeLaRequete, controlerAcces,
  creerJetonClient, lireJetonClient,
  creerBilletReinit, lireBilletReinit } from "./lib/session.js";
import { codeReinitialisation } from "./lib/email.js";
import { limiter } from "./lib/limite.js";
import { normaliser } from "./lib/email-langues.js";
import { fabriquer, verifier, estAncienneEmpreinte } from "./lib/motdepasse.js";
import crypto from "crypto";

// Le mot de passe etait range en SHA-256 sans sel — rapide a casser, et
// identique pour deux personnes qui choisissent le meme. Il est maintenant
// range en scrypt, avec un sel par compte. Le detail et le pourquoi sont dans
// api/lib/motdepasse.js.
//
// Consequence directe ici : on ne peut plus filtrer sur l'empreinte dans la
// requete SQL, puisque chaque empreinte a son propre sel tire au sort. On lit
// la ligne par son e-mail ou son identifiant, PUIS on compare en memoire.
// Chaque endroit concerne porte la remarque. Le garde-fou refuse d'ailleurs
// tout retour d'un filtre sur la colonne de l'empreinte.

// Les anciennes empreintes SHA-256 restent acceptees a la connexion, et sont
// remplacees par une empreinte scrypt juste apres. Personne n'a de mot de
// passe a reinitialiser. Un echec ici ne doit JAMAIS empecher la connexion :
// la personne a donne le bon mot de passe, elle entre.
async function rafraichirEmpreinte(table, id, motDePasse, empreinte) {
  if (!estAncienneEmpreinte(empreinte)) return;
  try {
    const neuve = await fabriquer(motDePasse);
    const { error } = await supabaseAdmin
      .from(table)
      .update({ password_hash: neuve })
      .eq("id", id);
    if (error) throw new Error(error.message);
    console.log("[mot de passe] empreinte passee en scrypt : " + table + " " + id);
  } catch (e) {
    console.warn("[mot de passe] empreinte non modernisee (" + table + " " + id + ") :",
      e && e.message);
  }
}

// Générer un token de session simple
function generateToken() {
  return crypto.randomBytes(32).toString("hex");
}

// Generer un token client
function generateCustomerToken(customerId) {
  const random = crypto.randomBytes(16).toString("hex");
  return Buffer.from(`${customerId}:${random}`).toString("base64");
}

// Ancien format de jeton client, conserve pour memoire : il n'est plus
// accepte nulle part depuis le 7 septembre (constat 09). Ne pas s'en servir.
// eslint-disable-next-line no-unused-vars
function parseCustomerToken(token) {
  try {
    const decoded = Buffer.from(token, "base64").toString("utf-8");
    const [customerId] = decoded.split(":");
    return customerId;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  // Plafond large : laisse passer un usage normal (une page de connexion
  // fait 1 a 3 appels), coupe une boucle automatique.
  if (limiter(req, res, { cle: "auth", max: 60, secondes: 60 })) return;

  try {
    const { action, email, password, name } = req.body;

    // Plafond serre sur tout ce qui touche a un identifiant : c'est la porte
    // par laquelle on essaie de deviner un mot de passe, mille fois de suite.
    // 10 essais par tranche de 5 minutes suffisent largement a quelqu'un qui
    // se trompe de touche.
    const ACTIONS_SENSIBLES = ["login", "register", "register_creator",
      "customer_login", "customer_register", "change_password", "change_email",
      // Le code de reinitialisation fait 6 chiffres : sans plafond, on le
      // devine en quelques minutes avec une simple boucle.
      "mot_de_passe_oublie", "reinitialiser_mot_de_passe"];
    if (ACTIONS_SENSIBLES.includes(action)) {
      if (limiter(req, res, {
        cle: "identifiants",
        max: 10,
        secondes: 300,
        message: "Trop de tentatives. Attends quelques minutes avant de réessayer.",
      })) return;
    }

    // --- LOGIN ---
    if (action === "login") {
      if (!email || !password) {
        return res.status(400).json({ error: "Email et mot de passe requis" });
      }

      // On lit le compte par son e-mail, puis on compare le mot de passe ici :
      // l'empreinte scrypt a un sel par compte, elle ne peut pas se comparer
      // dans la requete. Le message de refus reste le meme dans les deux cas,
      // pour ne pas dire quelles adresses ont un compte.
      const { data: ligneCompte, error } = await supabaseAdmin
        .from("creator_accounts")
        .select("id, email, full_name, is_admin, brand_id, lang, password_hash")
        .eq("email", email.toLowerCase())
        .maybeSingle();

      if (error) {
        console.error("[auth] lecture du compte a la connexion :", error);
        return res.status(500).json({ error: "Erreur serveur" });
      }

      const empreinteCompte = ligneCompte ? ligneCompte.password_hash : null;
      if (!(await verifier(password, empreinteCompte))) {
        return res.status(401).json({ error: "Email ou mot de passe incorrect" });
      }

      // Copie sans l'empreinte : elle ne doit repartir ni dans la reponse ni
      // dans le jeton. On copie au lieu d'effacer, pour ne pas toucher a la
      // ligne que la base vient de rendre.
      const account = { ...ligneCompte };
      delete account.password_hash;
      await rafraichirEmpreinte("creator_accounts", account.id, password, empreinteCompte);

      // Si c'est un créateur, récupérer les infos de sa marque
      let brand = null;
      if (account.brand_id) {
        const { data } = await supabaseAdmin
          .from("brands")
          .select("id, name, slug, is_active")
          .eq("id", account.brand_id)
          .single();
        // is_active dit si la boutique est en pause. Le panneau createur lit
        // "status" : on lui donne les deux, on ne retire rien.
        brand = data
          ? { ...data, status: data.is_active === false ? "blocked" : "active" }
          : data;
      }

      // La langue du panneau suit le createur : c'est elle qui decidera de
      // la langue de ses e-mails. Ecriture au mieux — elle ne doit jamais
      // empecher une connexion.
      const langueConnexion = normaliser(req.body && req.body.lang);
      if (langueConnexion && langueConnexion !== account.lang) {
        try {
          await supabaseAdmin
            .from("creator_accounts")
            .update({ lang: langueConnexion })
            .eq("id", account.id);
        } catch (e) {
          console.warn("[langue] non enregistree a la connexion :", e && e.message);
        }
      }

      // Jeton signe : le serveur pourra verifier qu'il vient bien de lui.
      // Si AUTH_SECRET manque, on retombe sur l'ancien jeton aleatoire
      // pour ne pas empecher la connexion.
      const token = creerJeton(account) || generateToken();

      return res.status(200).json({
        success: true,
        token,
        user: {
          id: account.id,
          email: account.email,
          name: account.full_name,
          is_admin: account.is_admin,
          brand,
        },
      });
    }

    // --- REPRISE DE SESSION (3 decembre 2026) ---
    //
    // Recharger le panneau createur ou admin renvoyait a l'ecran de connexion :
    // le jeton ne vivait que dans la page. Le panneau le garde maintenant dans
    // sessionStorage (l'onglet seulement, efface a sa fermeture) et le
    // presente ici en rechargeant.
    //
    // Le jeton est verifie (signature, expiration), puis le compte et la
    // marque sont RELUS en base : un compte supprime ou une boutique mise en
    // pause depuis la connexion se voit des le rechargement, comme avant.
    // Aucun nouveau jeton n'est fabrique : on rend celui qu'on a recu, donc
    // une session ne s'allonge jamais toute seule au-dela de ses 30 jours.
    if (action === "session") {
      const jeton = jetonDeLaRequete(req);
      const lu = lireJeton(jeton);
      if (!lu.ok) {
        return res.status(401).json({ error: "Session expirée, reconnecte-toi." });
      }
      const { data: compte, error } = await supabaseAdmin
        .from("creator_accounts")
        .select("id, email, full_name, is_admin, brand_id")
        .eq("id", lu.session.id)
        .maybeSingle();
      if (error) {
        console.error("[auth] lecture du compte a la reprise de session :", error);
        return res.status(500).json({ error: "Erreur serveur" });
      }
      if (!compte) {
        return res.status(401).json({ error: "Session expirée, reconnecte-toi." });
      }
      let brand = null;
      if (compte.brand_id) {
        const { data } = await supabaseAdmin
          .from("brands")
          .select("id, name, slug, is_active")
          .eq("id", compte.brand_id)
          .single();
        brand = data
          ? { ...data, status: data.is_active === false ? "blocked" : "active" }
          : data;
      }
      return res.status(200).json({
        success: true,
        token: jeton,
        user: {
          id: compte.id,
          email: compte.email,
          name: compte.full_name,
          is_admin: compte.is_admin,
          brand,
        },
      });
    }

    // --- LANGUE (le createur a change la langue de son panneau) ---
    //
    // Sans ceci, changer de langue ne se verrait qu'a la prochaine connexion.
    // La marque et le compte viennent du jeton signe, jamais de la requete.
    if (action === "langue") {
      const acces = controlerAcces(req, { nom: "/api/auth?action=langue" });
      if (!acces.ok) return res.status(401).json({ error: "Non autorisé" });

      const voulue = normaliser(req.body && req.body.lang);
      if (!voulue) return res.status(400).json({ error: "Langue inconnue" });

      const idCompte = (acces.session && acces.session.id) || null;
      if (!idCompte) return res.status(401).json({ error: "Non autorisé" });

      const { error: erreurLangue } = await supabaseAdmin
        .from("creator_accounts")
        .update({ lang: voulue })
        .eq("id", idCompte);

      // Un echec ici ne doit rien casser : le createur garde son panneau
      // dans la langue choisie, seuls ses e-mails resteront dans l'ancienne.
      if (erreurLangue) {
        console.warn("[langue] non enregistree :", erreurLangue.message);
        return res.status(200).json({ success: false });
      }
      return res.status(200).json({ success: true, lang: voulue });
    }

    // --- REGISTER (création de compte créateur par l'admin) ---
    if (action === "register") {
      if (!email || !password || !name) {
        return res.status(400).json({ error: "Email, mot de passe et nom requis" });
      }

      // Vérifier que l'email n'existe pas déjà
      const { data: existing } = await supabaseAdmin
        .from("creator_accounts")
        .select("id")
        .eq("email", email.toLowerCase())
        .single();

      if (existing) {
        return res.status(409).json({ error: "Un compte avec cet email existe déjà" });
      }

      const { data: account, error } = await supabaseAdmin
        .from("creator_accounts")
        .insert({
          email: email.toLowerCase(),
          password_hash: await fabriquer(password),
          full_name: name,
          is_admin: false,
        })
        .select()
        .single();

      if (error) {
        console.error("Error creating account:", error);
        return res.status(500).json({ error: "Erreur création compte" });
      }

      return res.status(201).json({ success: true, account_id: account.id });
    }

    // --- CHANGE EMAIL ---
    if (action === "change_email") {
      const { new_email } = req.body;
      if (!new_email || !password) {
        return res.status(400).json({ error: "Nouvel email et mot de passe requis" });
      }

      // AVANT (jusqu'au 7 septembre) : le compte etait retrouve par le SEUL
      // mot de passe, sans jamais regarder qui envoyait la requete. Deviner
      // le mot de passe de n'importe quel compte suffisait donc a en changer
      // l'adresse e-mail — c'est-a-dire a le prendre. L'en-tete Authorization
      // etait lue dans une variable qui n'etait ensuite jamais utilisee.
      //
      // MAINTENANT : il faut un jeton signe valide, et on ne touche qu'au
      // compte de ce jeton. Volontairement independant d'AUTH_MODE : une
      // prise de controle de compte ne doit jamais "passer en cas de doute".
      const lecture = lireJeton(jetonDeLaRequete(req));
      if (!lecture.ok || !lecture.session || !lecture.session.id) {
        console.warn("[auth] change_email refuse — " + (lecture.raison || "sans session"));
        return res.status(401).json({
          error: "Reconnecte-toi avant de changer ton adresse e-mail",
        });
      }

      // Le mot de passe est verifie ici, sur CE compte precis. La comparaison
      // ne peut plus se faire dans la requete : l'empreinte scrypt a son sel.
      const { data: comptes } = await supabaseAdmin
        .from("creator_accounts")
        .select("id, email, password_hash")
        .eq("id", lecture.session.id);

      const comptePourEmail = (comptes && comptes[0]) || null;
      const empreintePourEmail = comptePourEmail ? comptePourEmail.password_hash : null;
      if (!(await verifier(password, empreintePourEmail))) {
        return res.status(401).json({ error: "Mot de passe incorrect" });
      }
      const accounts = [comptePourEmail];

      // Vérifier que le nouvel email n'est pas déjà pris
      const { data: emailCheck } = await supabaseAdmin
        .from("creator_accounts")
        .select("id")
        .eq("email", new_email.toLowerCase())
        .single();

      if (emailCheck) {
        return res.status(409).json({ error: "Cet email est déjà utilisé" });
      }

      const account = accounts[0];
      const { error: updateErr } = await supabaseAdmin
        .from("creator_accounts")
        .update({ email: new_email.toLowerCase() })
        .eq("id", account.id);

      if (updateErr) {
        console.error("Error updating email:", updateErr);
        return res.status(500).json({ error: "Erreur mise à jour" });
      }

      return res.status(200).json({ success: true, message: "Email mis à jour" });
    }

    // --- CHANGE PASSWORD ---
    if (action === "change_password") {
      const { old_password, new_password } = req.body;
      if (!old_password || !new_password) {
        return res.status(400).json({ error: "Ancien et nouveau mot de passe requis" });
      }

      if (new_password.length < 6) {
        return res.status(400).json({ error: "Le mot de passe doit faire au moins 6 caractères" });
      }

      // Le compte etait retrouve par le SEUL mot de passe. Le 31 aout j'ai
      // ajoute la restriction au compte connecte, mais avec un repli
      // permissif : sans session, on continuait quand meme. Ce repli etait la
      // faille — il suffisait de deviner un mot de passe, n'importe lequel,
      // pour en prendre le compte. Constate exploitable en direct le 7
      // septembre. Il n'y a plus de repli.
      const lectureMdp = lireJeton(jetonDeLaRequete(req));
      if (!lectureMdp.ok || !lectureMdp.session || !lectureMdp.session.id) {
        console.warn("[auth] change_password refuse — " + (lectureMdp.raison || "sans session"));
        return res.status(401).json({
          error: "Reconnecte-toi avant de changer ton mot de passe",
        });
      }

      // Meme raison qu'au-dessus : on lit la ligne, puis on compare.
      const { data: comptesMdp } = await supabaseAdmin
        .from("creator_accounts")
        .select("id, password_hash")
        .eq("id", lectureMdp.session.id);

      const comptePourMdp = (comptesMdp && comptesMdp[0]) || null;
      if (!(await verifier(old_password, comptePourMdp ? comptePourMdp.password_hash : null))) {
        return res.status(401).json({ error: "Mot de passe actuel incorrect" });
      }

      const account = comptePourMdp;
      const { error: updateErr } = await supabaseAdmin
        .from("creator_accounts")
        .update({ password_hash: await fabriquer(new_password) })
        .eq("id", account.id);

      if (updateErr) {
        console.error("Error updating password:", updateErr);
        return res.status(500).json({ error: "Erreur mise à jour" });
      }

      return res.status(200).json({ success: true, message: "Mot de passe mis à jour" });
    }
    // --- MOT DE PASSE OUBLIE : etape 1, demander un code ---
    //
    // La reponse est VOLONTAIREMENT la meme que le compte existe ou non.
    // Sinon, cette page dirait a n'importe qui quelles adresses ont un
    // compte createur chez UNEEK — une liste qui ne regarde personne.
    // Le billet renvoye est inutilisable sans le code, qui part par e-mail.
    if (action === "mot_de_passe_oublie") {
      const adresse = String(email || "").trim().toLowerCase();
      const REPONSE_NEUTRE = {
        success: true,
        message: "Si un compte existe pour cette adresse, un code vient de partir.",
      };
      if (!adresse) return res.status(400).json({ error: "Adresse e-mail requise" });

      const { data: compte, error: errCompte } = await supabaseAdmin
        .from("creator_accounts")
        .select("id, email, full_name")
        .eq("email", adresse)
        .maybeSingle();

      // supabase-js ne leve pas : sans cette verification, une base en panne
      // ressemblerait a un compte inexistant et le createur attendrait un
      // e-mail qui ne viendrait jamais.
      if (errCompte) {
        console.error("[mot de passe oublie] lecture du compte :", errCompte);
        return res.status(500).json({ error: "Erreur serveur" });
      }
      if (!compte) {
        console.log("[mot de passe oublie] aucune adresse " + adresse + " \u2014 reponse neutre");
        return res.status(200).json(REPONSE_NEUTRE);
      }

      // 6 chiffres, tires au sort par le generateur cryptographique.
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      const billet = creerBilletReinit(compte.id, code);
      if (!billet) {
        console.error("[mot de passe oublie] AUTH_SECRET absente : impossible de signer");
        return res.status(500).json({ error: "Erreur serveur" });
      }

      const envoi = await codeReinitialisation(compte.email, compte.full_name, code);
      if (!envoi || envoi.sent !== true) {
        // Ici on ne fait PAS semblant : le createur attendrait un e-mail qui
        // ne viendra pas. Le billet n'est pas renvoye.
        console.error("[mot de passe oublie] e-mail non parti :", JSON.stringify(envoi));
        return res.status(502).json({
          error: "L'e-mail n'a pas pu partir. Reessaie dans un instant, ou ecris a contact@uneek.store.",
        });
      }

      return res.status(200).json({ ...REPONSE_NEUTRE, ticket: billet });
    }

    // --- MOT DE PASSE OUBLIE : etape 2, poser le nouveau mot de passe ---
    if (action === "reinitialiser_mot_de_passe") {
      const { ticket, code, new_password } = req.body;
      if (!ticket || !code || !new_password) {
        return res.status(400).json({ error: "Code et nouveau mot de passe requis" });
      }
      if (String(new_password).length < 6) {
        return res.status(400).json({ error: "Le mot de passe doit faire au moins 6 caract\u00e8res" });
      }

      const lu = lireBilletReinit(ticket, code);
      if (!lu.ok) {
        console.warn("[mot de passe oublie] refus \u2014 " + lu.raison);
        // Un seul message pour toutes les causes : dire « billet expire »
        // plutot que « code incorrect » apprendrait a un attaquant que son
        // code, lui, etait bon.
        return res.status(401).json({
          error: "Code incorrect ou p\u00e9rim\u00e9. Redemande un code et r\u00e9essaie.",
        });
      }

      const { data: majCompte, error: errMaj } = await supabaseAdmin
        .from("creator_accounts")
        .update({ password_hash: await fabriquer(new_password) })
        .eq("id", lu.compteId)
        .select("id, email")
        .maybeSingle();

      if (errMaj) {
        console.error("[mot de passe oublie] mise a jour :", errMaj);
        return res.status(500).json({ error: "Erreur mise \u00e0 jour" });
      }
      if (!majCompte) {
        // Le compte a disparu entre la demande et la validation.
        return res.status(404).json({ error: "Compte introuvable" });
      }

      console.log("[mot de passe oublie] mot de passe change pour " + majCompte.email);
      return res.status(200).json({
        success: true,
        message: "Mot de passe mis \u00e0 jour. Tu peux te connecter.",
      });
    }

    // --- REGISTER CREATEUR (auto-inscription par code d'invitation) ---
    if (action === "register_creator") {
      const { invite_code } = req.body;
      if (!email || !password || !invite_code) {
        return res.status(400).json({ error: "Email, mot de passe et code d'invitation requis" });
      }

      // Vérifier le code d'invitation
      const { data: app, error: appError } = await supabaseAdmin
        .from("partner_applications")
        .select("*")
        .eq("invite_code", invite_code.toUpperCase())
        .eq("status", "accepted")
        .single();

      if (appError || !app) {
        return res.status(400).json({ error: "Code d'invitation invalide ou déjà utilisé" });
      }

      if (app.invite_used) {
        return res.status(400).json({ error: "Ce code a déjà été utilisé pour créer un compte" });
      }

      // Vérifier que l'email n'existe pas déjà
      const { data: existing } = await supabaseAdmin
        .from("creator_accounts")
        .select("id")
        .eq("email", email.toLowerCase())
        .single();

      if (existing) {
        return res.status(409).json({ error: "Un compte avec cet email existe déjà" });
      }

      // Créer la marque
      const brandSlug = app.brand_name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "");
      const { data: brand, error: brandError } = await supabaseAdmin
        .from("brands")
        .insert({
          name: app.brand_name,
          slug: brandSlug,
          email: email.toLowerCase(),
          instagram: app.instagram || null,
          city: null,
          story: app.message || null,
          is_active: true,
        })
        .select()
        .single();

      if (brandError) {
        console.error("Error creating brand:", brandError);
        return res.status(500).json({ error: "Erreur création de la marque" });
      }

      // Créer le compte créateur
      const { data: account, error: accountError } = await supabaseAdmin
        .from("creator_accounts")
        .insert({
          email: email.toLowerCase(),
          password_hash: await fabriquer(password),
          full_name: app.contact_name,
          is_admin: false,
          brand_id: brand.id,
        })
        .select()
        .single();

      if (accountError) {
        console.error("Error creating creator account:", accountError);
        return res.status(500).json({ error: "Erreur création du compte" });
      }

      // Marquer le code comme utilisé
      await supabaseAdmin
        .from("partner_applications")
        .update({ invite_used: true })
        .eq("id", app.id);

      return res.status(201).json({
        success: true,
        message: "Compte créé ! Tu peux maintenant te connecter.",
      });
    }

    // --- CUSTOMER REGISTER (inscription client) ---
    if (action === "customer_register") {
      const { first_name, last_name, nickname } = req.body;

      if (!email || !password || !first_name || !last_name) {
        return res.status(400).json({ error: "Email, mot de passe, prénom et nom requis" });
      }

      if (password.length < 6) {
        return res.status(400).json({ error: "Le mot de passe doit faire au moins 6 caractères" });
      }

      const emailRe = /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/;
      if (!emailRe.test(email)) {
        return res.status(400).json({ error: "Adresse email invalide" });
      }

      // Vérifier que l'email n'existe pas
      const { data: existing } = await supabaseAdmin
        .from("customers")
        .select("id")
        .eq("email", email.toLowerCase())
        .single();

      if (existing) {
        return res.status(409).json({ error: "Un compte avec cet email existe déjà" });
      }

      const { data: customer, error } = await supabaseAdmin
        .from("customers")
        .insert({
          email: email.toLowerCase(),
          password_hash: await fabriquer(password),
          first_name,
          last_name,
          nickname: nickname || null,
        })
        .select("id, email, first_name, last_name, nickname")
        .single();

      if (error) {
        console.error("Error creating customer:", error);
        return res.status(500).json({ error: "Erreur création compte" });
      }

      // Jeton signe, comme pour les createurs. generateCustomerToken ne sert
      // plus que de repli si AUTH_SECRET venait a manquer.
      const token = creerJetonClient(customer.id) || generateCustomerToken(customer.id);

      return res.status(201).json({
        success: true,
        token,
        customer: {
          id: customer.id,
          email: customer.email,
          first_name: customer.first_name,
          last_name: customer.last_name,
          nickname: customer.nickname,
        },
      });
    }

    // --- CUSTOMER LOGIN (connexion client) ---
    if (action === "customer_login") {
      if (!email || !password) {
        return res.status(400).json({ error: "Email et mot de passe requis" });
      }

      // Comme pour les createurs : on lit par l'e-mail, puis on compare.
      const { data: ligneClient, error } = await supabaseAdmin
        .from("customers")
        .select("id, email, first_name, last_name, nickname, password_hash")
        .eq("email", email.toLowerCase())
        .maybeSingle();

      if (error) {
        console.error("[auth] lecture du client a la connexion :", error);
        return res.status(500).json({ error: "Erreur serveur" });
      }

      const empreinteClient = ligneClient ? ligneClient.password_hash : null;
      if (!(await verifier(password, empreinteClient))) {
        return res.status(401).json({ error: "Email ou mot de passe incorrect" });
      }

      // Meme precaution que pour les createurs : une copie sans l'empreinte.
      const customer = { ...ligneClient };
      delete customer.password_hash;
      await rafraichirEmpreinte("customers", customer.id, password, empreinteClient);

      const token = creerJetonClient(customer.id) || generateCustomerToken(customer.id);

      return res.status(200).json({
        success: true,
        token,
        customer: {
          id: customer.id,
          email: customer.email,
          first_name: customer.first_name,
          last_name: customer.last_name,
          nickname: customer.nickname,
        },
      });
    }

    // --- CUSTOMER PROFILE (profil client) ---
    if (action === "customer_profile") {
      const lectureClient = lireJetonClient(jetonDeLaRequete(req));
      if (!lectureClient.ok) {
        console.warn("[auth] customer_profile refuse — " + lectureClient.raison);
        return res.status(401).json({
          error: "Session expirée. Reconnecte-toi.",
          reconnexion: true,
        });
      }
      const customerId = lectureClient.customerId;

      const { data: customer, error } = await supabaseAdmin
        .from("customers")
        .select("id, email, first_name, last_name, nickname, created_at")
        .eq("id", customerId)
        .single();

      if (error || !customer) {
        return res.status(404).json({ error: "Compte non trouvé" });
      }

      // Récupérer les commandes
      const { data: orders } = await supabaseAdmin
        .from("orders")
        .select("id, order_number, total_amount, status, created_at")
        .eq("customer_id", customerId)
        .order("created_at", { ascending: false });

      return res.status(200).json({
        success: true,
        customer,
        orders: orders || [],
      });
    }

    // --- CUSTOMER UPDATE PROFILE (modification du profil client) ---
    if (action === "customer_update_profile") {
      const lectureMaj = lireJetonClient(jetonDeLaRequete(req));
      if (!lectureMaj.ok) {
        console.warn("[auth] customer_update_profile refuse — " + lectureMaj.raison);
        return res.status(401).json({
          error: "Session expirée. Reconnecte-toi.",
          reconnexion: true,
        });
      }
      const customerId = lectureMaj.customerId;

      const { first_name, last_name, nickname } = req.body;
      const updates = {};
      if (first_name) updates.first_name = first_name;
      if (last_name) updates.last_name = last_name;
      if (nickname !== undefined) updates.nickname = nickname || null;
      updates.updated_at = new Date().toISOString();

      const { data: customer, error } = await supabaseAdmin
        .from("customers")
        .update(updates)
        .eq("id", customerId)
        .select("id, email, first_name, last_name, nickname")
        .single();

      if (error) {
        console.error("Error updating customer:", error);
        return res.status(500).json({ error: "Erreur mise à jour profil" });
      }

      return res.status(200).json({ success: true, customer });
    }


    return res.status(400).json({ error: "Action invalide. Utilisez 'login', 'register', 'register_creator', 'change_email', 'change_password', 'customer_login', 'customer_register', 'customer_profile' ou 'customer_update_profile'" });
  } catch (err) {
    console.error("Auth API error:", err);
    return res.status(500).json({ error: "Erreur serveur" });
  }
}
