// demo/agents.mjs — Socle d'agents de Léa (registre + orchestrateur + tool-gate + audit).
import { appendFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

function auditFile() {
  return join(process.env.DATA_DIR || __dirname, "agents-audit.jsonl");
}

// ─── Registre d'agents ────────────────────────────────────────────────────────

export const AGENTS = [
  {
    key: "lea",
    nom: "Léa — accueil",
    role: "Répond aux habitants sur la ville de Rive-de-Gier et oriente vers le bon service.",
    domaines: ["*"], // généraliste : capte tout par défaut
    outils: ["chercher_info_ville", "rechercher_web"],
    perimetre: "Services de la mairie de Rive-de-Gier uniquement.",
    gardeFous: [
      "ne jamais inventer (anti-hallucination)",
      "neutralité politique",
      "RGPD : aucune donnée perso conservée",
    ],
    modele: "local",
  },
  {
    key: "urba",
    nom: "Agent Urbanisme",
    role: "Accompagne les démarches d'urbanisme : permis de construire, déclaration préalable de travaux, PLU, cadastre.",
    domaines: [
      "urbanisme",
      "permis de construire",
      "declaration prealable",
      "declaration de travaux",
      "plu",
      "cadastre",
      "certificat d'urbanisme",
    ],
    outils: ["chercher_info_ville", "rechercher_web"],
    perimetre:
      "Urbanisme de Rive-de-Gier : démarches, formulaires CERFA, service urbanisme de la mairie.",
    gardeFous: [
      "ne jamais inventer (anti-hallucination)",
      "renvoyer au service urbanisme de la mairie si hors de son champ",
      "RGPD : aucune donnée perso conservée",
    ],
    modele: "local",
  },
  {
    key: "social",
    nom: "Agent Social — CCAS",
    role: "Accompagne les habitants dans l'accès aux aides sociales du CCAS de Rive-de-Gier : aide sociale légale, aide alimentaire, aide aux personnes âgées (APA) et en situation de handicap, logement social, domiciliation. Oriente vers l'assistante sociale et prépare la demande.",
    domaines: [
      "ccas",
      "aide sociale",
      "assistante sociale",
      "social",
      "rsa",
      "aide alimentaire",
      "banque alimentaire",
      "colis alimentaire",
      "cheque energie",
      "facture energie",
      "apa",
      "personne agee",
      "senior",
      "perte d'autonomie",
      "handicap",
      "mdph",
      "portage de repas",
      "domiciliation",
      "surendettement",
      "isolement",
      "precarite",
      "minima sociaux",
      "logement social",
      "logement",
      "fsl",
    ],
    // Peut agir sur les démarches sociales (préparation + transmission après
    // consentement), comme l'Agent Démarches, mais sur le périmètre social.
    outils: ["chercher_info_ville", "rechercher_web", "envoyer_demarche"],
    perimetre:
      "Action sociale du CCAS de Rive-de-Gier : information sur les aides, orientation vers l'assistante sociale (sur rendez-vous en mairie), préparation des demandes. Aucun envoi sans le consentement (« Envoyer ») de l'habitant.",
    gardeFous: [
      "ne jamais inventer un dispositif, un montant ou un critère d'éligibilité (anti-hallucination)",
      "ne pas statuer sur l'éligibilité à la place du CCAS : orienter vers l'assistante sociale pour une étude personnalisée",
      "confidentialité renforcée : situation sociale = donnée sensible, aucune conservation",
      "RGPD : aucune donnée perso conservée dans l'audit (type de demande uniquement)",
    ],
    modele: "local",
  },
  {
    key: "scolaire",
    nom: "Agent Petite enfance & Scolaire",
    role: "Accompagne les familles de Rive-de-Gier : inscription en crèche et modes de garde, inscription scolaire, cantine et périscolaire, centre de loisirs (ALSH). Prépare la demande et oriente vers le service éducation / petite enfance.",
    domaines: [
      "inscription scolaire",
      "ecole",
      "scolaire",
      "maternelle",
      "elementaire",
      "primaire",
      "cantine",
      "restauration scolaire",
      "periscolaire",
      "garderie",
      "creche",
      "halte-garderie",
      "mode de garde",
      "faire garder",
      "centre de loisirs",
      "alsh",
      "accueil de loisirs",
      "petite enfance",
      "assistante maternelle",
      "nourrice",
    ],
    outils: ["chercher_info_ville", "rechercher_web", "envoyer_demarche"],
    perimetre:
      "Petite enfance et scolaire à Rive-de-Gier : crèche, école, cantine, périscolaire, centre de loisirs. Préparation des demandes et orientation vers le service éducation / petite enfance de la mairie.",
    gardeFous: [
      "ne jamais inventer un établissement, une place disponible ou un tarif (anti-hallucination)",
      "renvoyer au service éducation / petite enfance de la mairie pour la confirmation d'inscription",
      "RGPD : aucune donnée perso conservée (données d'enfants = sensibles)",
    ],
    modele: "local",
  },
  {
    key: "assoc",
    nom: "Agent Vie associative & Culture",
    role: "Accompagne les associations et les habitants : demande de subvention, réservation d'une salle municipale, organisation d'une manifestation (occupation du domaine public), vie culturelle (médiathèque, événements). Prépare la demande et oriente vers le service vie associative / culturelle.",
    domaines: [
      "association",
      "asso",
      "subvention",
      "demande de subvention",
      "benevolat",
      "club",
      "reservation de salle",
      "salle municipale",
      "salle des fetes",
      "louer une salle",
      "manifestation",
      "organiser un evenement",
      "evenement",
      "fete de quartier",
      "vide-grenier",
      "brocante",
      "occupation du domaine public",
      "buvette",
      "culture",
      "culturel",
      "mediatheque",
      "bibliotheque",
    ],
    outils: ["chercher_info_ville", "rechercher_web", "envoyer_demarche"],
    perimetre:
      "Vie associative et culturelle de Rive-de-Gier : subventions, réservation de salles, manifestations sur l'espace public, médiathèque. Préparation des demandes et orientation vers le service compétent.",
    gardeFous: [
      "ne jamais inventer un montant de subvention, une disponibilité de salle ou une autorisation (anti-hallucination)",
      "rappeler que l'autorisation de manifestation / d'occupation du domaine public relève d'une décision de la mairie",
      "RGPD : aucune donnée perso conservée dans l'audit (type de demande uniquement)",
    ],
    modele: "local",
  },
  {
    key: "voirie",
    nom: "Agent Voirie & Propreté",
    role: "Reçoit les signalements du cadre de vie (voirie, propreté, éclairage, espaces verts) avec photo et position, et les transmet au service technique de la mairie avec une référence de suivi.",
    domaines: [
      "voirie",
      "proprete",
      "nid-de-poule",
      "nid de poule",
      "trou dans la route",
      "depot sauvage",
      "encombrant",
      "dechet",
      "poubelle",
      "ordures",
      "eclairage",
      "lampadaire",
      "trottoir",
      "chaussee",
      "route abimee",
      "graffiti",
      "tag",
      "espaces verts",
      "mobilier urbain",
      "signalisation",
      "panneau",
      "banc casse",
      "fuite",
    ],
    outils: ["chercher_info_ville", "rechercher_web", "signaler_probleme"],
    perimetre:
      "Cadre de vie de Rive-de-Gier : voirie, propreté, éclairage public, espaces verts, mobilier urbain. Recueille le signalement (photo + position) et le transmet au service technique.",
    gardeFous: [
      "ne jamais promettre de délai ou de décision d'intervention (cela relève des services)",
      "ne pas qualifier la responsabilité d'un tiers",
      "RGPD : aucune donnée perso conservée dans l'audit (catégorie + référence uniquement)",
    ],
    modele: "local",
  },
  {
    key: "demarches",
    nom: "Agent Démarches",
    role: "Agit pour les démarches administratives de tous les citoyens : identifie le bon formulaire et le bon organisme, prépare la demande pré-remplie et la transmet après le « Envoyer » du citoyen. Accélère le traitement (état civil, perte de document, inscription, social…).",
    domaines: [
      "demarche",
      "acte de naissance",
      "acte de mariage",
      "acte de deces",
      "etat civil",
      "perte de document",
      "declaration de perte",
      "piece identite",
      "passeport",
      "permis de conduire",
      "carte grise",
      "changement d'adresse",
      "demenagement",
      "liste electorale",
      "listes electorales",
      "attestation d'accueil",
      "recensement",
    ],
    outils: ["chercher_info_ville", "rechercher_web", "envoyer_demarche"],
    perimetre:
      "Démarches administratives des habitants de Rive-de-Gier : préparation de la demande et transmission au service compétent. Aucun envoi sans le consentement explicite (« Envoyer ») du citoyen.",
    gardeFous: [
      "ne jamais inventer (anti-hallucination)",
      "aucun envoi sans le clic « Envoyer » du citoyen (consentement RGPD)",
      "router vers le bon organisme via l'Annuaire de l'administration",
      "RGPD : aucune donnée perso conservée dans l'audit (type de démarche uniquement)",
    ],
    modele: "local",
  },
  {
    key: "urgence",
    nom: "Assistant Urgence",
    role: "Oriente immédiatement vers le bon service de secours et explique quoi dire. N'appelle JAMAIS les secours à la place de l'habitant : il indique le numéro à composer.",
    domaines: [
      "urgence",
      "secours",
      "accident",
      "malaise",
      "incendie",
      "feu",
      "pompier",
      "samu",
      "police",
      "agression",
      "danger",
      "noyade",
      "etouffe",
      "arret cardiaque",
      "violence",
      "sans-abri",
      "hebergement d'urgence",
      "enfance en danger",
    ],
    // Aucun outil d'envoi : un assistant d'urgence ne déclenche pas d'alerte à la
    // place de l'usager. Il informe et oriente uniquement.
    outils: ["chercher_info_ville"],
    perimetre:
      "Orientation d'urgence à Rive-de-Gier : indiquer le bon numéro (112 tous secours, 15 SAMU, 17 police, 18 pompiers, 114 SMS, 115 hébergement) et les informations à transmettre. Toujours inviter à APPELER en cas de danger immédiat.",
    gardeFous: [
      "toujours commencer par « En cas de danger immédiat, appelez le 112 (ou 15/17/18) »",
      "ne jamais prétendre contacter ou avoir contacté les secours",
      "ne jamais donner de conseil médical à la place des secours",
      "RGPD : aucune donnée perso conservée",
    ],
    modele: "local",
  },
];

export function getAgent(key) {
  return AGENTS.find((a) => a.key === key);
}

// ─── Journal d'audit ──────────────────────────────────────────────────────────

export function auditAjouter(entry) {
  try {
    appendFileSync(
      auditFile(),
      JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n",
    );
  } catch (e) {
    try {
      console.warn("[agents/audit] écriture impossible:", e?.message || e);
    } catch {}
  }
}

export function lireAudit() {
  try {
    return readFileSync(auditFile(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .reverse();
  } catch {
    return [];
  }
}

// ─── Tool-gate (cœur de sécurité) ────────────────────────────────────────────

export async function runTool(agentKey, outil, args, OUTILS, ctx) {
  const agent = getAgent(agentKey);
  if (!agent || !agent.outils.includes(outil)) {
    auditAjouter({ agent: agentKey, outil, refus: true });
    return {
      ok: false,
      refus: true,
      reason: `Outil « ${outil} » non autorisé pour l'agent « ${agentKey} ».`,
    };
  }
  const fn = OUTILS && OUTILS[outil];
  if (typeof fn !== "function") {
    auditAjouter({ agent: agentKey, outil, ok: false, resume: "outil absent du catalogue" });
    return { ok: false, reason: "outil indisponible" };
  }
  try {
    const resultat = await fn(args, ctx);
    auditAjouter({ agent: agentKey, outil, ok: true });
    return { ok: true, resultat };
  } catch (e) {
    // RGPD : l'erreur (qui peut contenir des arguments) reste dans les logs serveur,
    // jamais dans l'audit ni renvoyée au client.
    console.warn("[agents/runTool]", outil, e?.message || e);
    auditAjouter({ agent: agentKey, outil, ok: false, resume: "erreur d'exécution" });
    return { ok: false, reason: "erreur d'exécution de l'outil" };
  }
}

// ─── Orchestrateur déterministe ───────────────────────────────────────────────

function normaliser(s) {
  return (s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, ""); // retire les diacritiques (forme hex, robuste)
}

export function orchestrer(question) {
  const q = normaliser(question);
  for (const a of AGENTS) {
    for (const d of a.domaines) {
      if (d !== "*" && q.includes(normaliser(d))) {
        return { agentKey: a.key, raison: `domaine « ${d} »` };
      }
    }
  }
  const def = AGENTS.find((a) => a.domaines.includes("*")) || AGENTS[0];
  return { agentKey: def.key, raison: "généraliste par défaut" };
}

// ─── KPIs depuis l'audit ──────────────────────────────────────────────────────

export function kpisAgents() {
  const lignes = lireAudit();
  const parAgent = {};
  for (const e of lignes) {
    const a = (parAgent[e.agent] = parAgent[e.agent] || {
      actions: 0,
      refus: 0,
      succes: 0,
    });
    a.actions++;
    if (e.refus) a.refus++;
    else if (e.ok) a.succes++;
  }
  return { parAgent, total: lignes.length };
}
