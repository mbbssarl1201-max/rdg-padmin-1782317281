// ONI — serveur de démo : RAG local (Mistral via Ollama) + back-office (patterns + ajout de connaissances).
import { createServer } from "node:http";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { embed, topK, CHAT_MODEL, OLLAMA, KEEP_ALIVE } from "./lib.mjs";
import {
  AGENTS,
  getAgent,
  orchestrer,
  runTool,
  auditAjouter,
  lireAudit,
  kpisAgents,
} from "./agents.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Charge demo/.env si présent (FIRECRAWL_API_KEY, etc.)
if (existsSync(join(__dirname, ".env")))
  process.loadEnvFile(join(__dirname, ".env"));
const PORT = process.env.PORT || 7800;
// Pas de fallback devinable : le jeton admin DOIT être fourni et suffisamment long.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
if (ADMIN_TOKEN.length < 16) {
  console.error(
    "[sécurité] ADMIN_TOKEN manquant ou trop court (>=16 caractères requis). " +
      "Définissez-le dans l'environnement (ex. openssl rand -hex 16).",
  );
  process.exit(1);
}
// Comparaison en temps constant (évite les attaques temporelles sur le jeton).
function tokenEgal(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
// Dossier de données persistantes (volume) — survit aux redéploiements.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const PARTICIPATION_FILE = join(DATA_DIR, "participation.jsonl");

// === Envoi e-mail des demandes (CERFA) — expéditeur DÉDIÉ, jamais le mail médical. ===
const SMTP_HOST = process.env.SMTP_HOST || "";
const SMTP_PORT = parseInt(process.env.SMTP_PORT || "587", 10);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";
const MAIL_FROM = process.env.MAIL_FROM || SMTP_USER;
const CERFA_DEST = process.env.CERFA_DEST || ""; // destination (démo : boîte du gérant)
const SIGNAL_DEST = process.env.SIGNAL_DEST || CERFA_DEST; // signalements → mairie

// ── Livraison réelle aux services (OFF par défaut) ──────────────────────────
// Démo : tout part vers la boîte du gérant. Pour livrer aux VRAIS services
// (mairie@, ccas@…), il faut REAL_DELIVERY=true ET que l'adresse du service
// appartienne à un domaine explicitement autorisé (garde-fou anti-erreur :
// on n'écrit jamais à une adresse arbitraire renvoyée par l'Annuaire).
const REAL_DELIVERY =
  String(process.env.REAL_DELIVERY || "").toLowerCase() === "true";
const DELIVERY_ALLOWED_DOMAINS = (
  process.env.DELIVERY_ALLOWED_DOMAINS || "ville-rivedegier.fr"
)
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
function domaineAutorise(email) {
  const m = /@([^@\s]+)$/.exec(String(email || ""));
  return !!m && DELIVERY_ALLOWED_DOMAINS.includes(m[1].toLowerCase());
}
// Choisit le destinataire : le vrai service si livraison réelle activée ET
// domaine autorisé ; sinon la boîte démo. Garde un BCC vers la démo pour la trace.
function destinataire(org, fallback) {
  if (REAL_DELIVERY && org && org.email && domaineAutorise(org.email)) {
    return { to: org.email, bcc: fallback || undefined, mode: "reel" };
  }
  return { to: fallback, bcc: undefined, mode: "demo" };
}
const SIGNAL_FILE = join(DATA_DIR, "signalements.jsonl");
const ALERTES_FILE = join(DATA_DIR, "alertes-abonnes.jsonl");
// E-mail : rejette aussi < > " ' (anti-injection HTML/attribut).
const EMAIL_RE = /^[^@\s<>"']+@[^@\s<>"']+\.[^@\s<>"']+$/;
// Échappement HTML (contexte texte ET attribut).
const escHtml = (s) =>
  String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
function lireAbonnesAlertes() {
  try {
    const lignes = readFileSync(ALERTES_FILE, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    // dédoublonnage par e-mail (dernière action gagne), désinscrits exclus
    const map = new Map();
    for (const a of lignes) if (a.email) map.set(a.email.toLowerCase(), a);
    return [...map.values()].filter((a) => !a.unsub);
  } catch {
    return [];
  }
}

// === Rendez-vous en mairie : créneaux selon les horaires d'ouverture. ===
const RDV_FILE = join(DATA_DIR, "rdv.jsonl");
const RDV_DEST = process.env.RDV_DEST || SIGNAL_DEST; // notif mairie
function lireRdv() {
  try {
    return readFileSync(RDV_FILE, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
function creneauxPourDate(dateStr, service) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return [];
  const d = new Date(dateStr + "T12:00:00");
  const jour = d.getDay(); // 0 dim … 6 sam
  if (jour === 0) return []; // dimanche fermé
  const estEtatCivil = /civil|naissance|mariage|pacs|identit|passeport/i.test(
    service || "",
  );
  let plages;
  if (jour === 6) {
    if (!estEtatCivil) return []; // samedi = état civil uniquement
    plages = [["09:00", "12:00"]];
  } else {
    plages = [
      ["08:30", "12:00"],
      ["13:30", "17:00"],
    ];
  }
  const slots = [];
  for (const [start, end] of plages) {
    let [h, m] = start.split(":").map(Number);
    const [eh, em] = end.split(":").map(Number);
    while (h < eh || (h === eh && m < em)) {
      slots.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
      m += 30;
      if (m >= 60) {
        m -= 60;
        h++;
      }
    }
  }
  // retirer les créneaux déjà réservés ce jour-là + les créneaux passés si c'est aujourd'hui
  const pris = new Set(
    lireRdv()
      .filter((r) => r.date === dateStr && !r.annule)
      .map((r) => r.time),
  );
  const now = new Date();
  const aujourdhui = now.toISOString().slice(0, 10);
  return slots.filter((s) => {
    if (pris.has(s)) return false;
    if (dateStr === aujourdhui) {
      const [h, m] = s.split(":").map(Number);
      if (h * 60 + m <= now.getHours() * 60 + now.getMinutes() + 30)
        return false;
    }
    return true;
  });
}
const MAIL_OK = !!(SMTP_HOST && SMTP_USER && SMTP_PASS && CERFA_DEST);

// ── Signature DKIM (identité d'envoi SOUVERAINE du portail, isolée du médical) ──
// Clé privée dédiée au sous-domaine du portail (jamais celle du Mailu médical).
// Chargée seulement si le chemin est fourni ; sinon aucune signature (démo Gmail).
const DKIM_DOMAIN = process.env.DKIM_DOMAIN || "rivedegier.mbbssarl.ch";
const DKIM_SELECTOR = process.env.DKIM_SELECTOR || "rdg2026";
const DKIM_KEY_PATH = process.env.DKIM_KEY_PATH || "";
let DKIM_OPTS = null;
if (DKIM_KEY_PATH) {
  try {
    DKIM_OPTS = {
      domainName: DKIM_DOMAIN,
      keySelector: DKIM_SELECTOR,
      privateKey: readFileSync(DKIM_KEY_PATH, "utf8"),
    };
    console.log(`[mail] signature DKIM active : ${DKIM_SELECTOR}._domainkey.${DKIM_DOMAIN}`);
  } catch (e) {
    console.warn("[mail] DKIM_KEY_PATH illisible, envoi sans signature :", e?.message || e);
  }
}
let _mailer = null;
async function getMailer() {
  if (!_mailer) {
    const nm = await import("nodemailer");
    _mailer = nm.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      ...(DKIM_OPTS ? { dkim: DKIM_OPTS } : {}),
    });
  }
  return _mailer;
}
const STORE_FILE = join(__dirname, "store.json"); // base issue de l'ingestion
const ADDED_FILE = join(__dirname, "added-knowledge.json"); // connaissances ajoutées par le back-office
const LOG_FILE = join(__dirname, "logs.jsonl"); // journal des questions

// --- chargement des index ---
let baseStore;
try {
  baseStore = JSON.parse(readFileSync(STORE_FILE, "utf8"));
} catch {
  console.error(
    "⚠️  store.json introuvable — lancez d'abord :  node ingest.mjs",
  );
  process.exit(1);
}
let addedStore = existsSync(ADDED_FILE)
  ? JSON.parse(readFileSync(ADDED_FILE, "utf8"))
  : [];
const searchStore = () => baseStore.concat(addedStore);

// Catalogue d'outils du socle d'agents (chacun : async (args) => texte).
// Les agents ne peuvent appeler que ceux déclarés dans leur fiche (tool-gate).
const OUTILS_AGENTS = {
  chercher_info_ville: async ({ requete }) => {
    const hits = topK(await embed(requete || ""), searchStore(), 4);
    return (
      hits
        .map((h) => `• ${h.text}`)
        .join("\n\n")
        .slice(0, 4000) ||
      "Aucune information trouvée dans les sources de la ville."
    );
  },
  rechercher_web: async ({ requete }) => {
    const intent = detectIntent(requete || "");
    const results =
      intent === "annuaire"
        ? await searchAnnuaire(requete)
        : await searchNews(requete);
    return results.length
      ? results
          .slice(0, 4)
          .map((r) => `- ${r.title} : ${r.snippet} (source : ${r.url})`)
          .join("\n")
      : "Aucun résultat web trouvé.";
  },
};

// === MÉMOIRE OBSIDIAN VIVANTE (vault dédié, cloisonné, public-safe) ===========
const VAULT_DIR = join(__dirname, "vault"); // notes Obsidian = connaissances de Léa
const LACUNES_FILE = join(__dirname, "lacunes.jsonl"); // questions auxquelles Léa n'a pas su répondre
if (!existsSync(VAULT_DIR)) mkdirSync(VAULT_DIR, { recursive: true });

// Parse une note Obsidian : extrait le frontmatter (--- ... ---) puis découpe le corps en chunks (\n---\n).
function parseNote(raw, file) {
  let status = "published";
  let theme = file.replace(/\.md$/, "");
  let body = raw;
  const fm = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fm) {
    body = raw.slice(fm[0].length);
    const s = fm[1].match(/status:\s*(\w+)/i);
    if (s) status = s[1].toLowerCase();
    const t = fm[1].match(/theme:\s*(.+)/i);
    if (t) theme = t[1].trim();
  }
  return { status, theme, body };
}

// Lit le vault et renvoie les chunks des notes PUBLIÉES (les brouillons/suggestions sont exclus).
function loadVaultChunks() {
  const chunks = [];
  for (const file of readdirSync(VAULT_DIR).filter((f) => f.endsWith(".md"))) {
    const { status, body } = parseNote(
      readFileSync(join(VAULT_DIR, file), "utf8"),
      file,
    );
    if (status !== "published") continue; // SEULES les notes validées nourrissent Léa
    for (const block of body.split(/\n---\n/)) {
      const text = block
        .split("\n")
        .filter(
          (l) =>
            !l.trim().startsWith("# Source") &&
            !l.trim().startsWith("# Base") &&
            !l.trim().startsWith("# Chaque") &&
            !l.trim().startsWith("# Ton") &&
            !l.trim().startsWith("# Faits"),
        )
        .join("\n")
        .trim();
      if (text.length < 20) continue;
      const titleMatch = text.match(/^##\s*(.+)$/m);
      const title = titleMatch ? titleMatch[1].trim() : text.slice(0, 60);
      chunks.push({ source: `rivedegier.fr · ${title}`, text });
    }
  }
  return chunks;
}

// Réindexe la mémoire de Léa depuis le vault (à chaud) : recalcule les embeddings et met à jour baseStore.
async function reindexFromVault() {
  const chunks = loadVaultChunks();
  const fresh = [];
  for (const c of chunks) fresh.push({ ...c, embedding: await embed(c.text) });
  baseStore = fresh;
  writeFileSync(STORE_FILE, JSON.stringify(fresh));
  return { ok: true, notes: chunks.length };
}

// --- AUTO-AMÉLIORATION (boucle d'apprentissage avec validation humaine) -------
// Quand Léa ne sait pas répondre, on journalise la LACUNE (question municipale, pas une donnée perso).
function logLacune(question) {
  try {
    appendFileSync(
      LACUNES_FILE,
      JSON.stringify({
        ts: new Date().toISOString(),
        q: question.slice(0, 200),
      }) + "\n",
    );
  } catch {}
}
function slugify(s) {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}
// Analyse les lacunes récentes, regroupe par thème, et PROPOSE des fiches (brouillons Obsidian, NON publiées).
// Le contenu est ancré sur une recherche web (Firecrawl) puis rédigé par Gemini — jamais inventé, jamais auto-publié.
async function autoImprove() {
  if (!existsSync(LACUNES_FILE))
    return { propose: 0, message: "Aucune lacune enregistrée." };
  const lignes = readFileSync(LACUNES_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l).q;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  if (!lignes.length) return { propose: 0, message: "Aucune lacune." };
  // Regroupe les questions similaires par mots-clés (déterministe, simple), garde les thèmes récurrents.
  const recentes = lignes.slice(-50);
  // Dé-doublonne grossièrement par les 6 premiers mots significatifs
  const vus = new Set();
  const sujets = [];
  for (const q of recentes) {
    const key = q
      .toLowerCase()
      .replace(/[^a-zàâéèêîôûç ]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 3)
      .slice(0, 4)
      .join(" ");
    if (key && !vus.has(key)) {
      vus.add(key);
      sujets.push(q);
    }
  }
  let propose = 0;
  const draftsExistants = new Set(readdirSync(VAULT_DIR));
  for (const sujet of sujets.slice(0, 8)) {
    // FILTRE 1 : jamais de fiche sur un sujet hors périmètre municipal (recette, météo, culture générale…).
    if (HORS_SUJET_RE.test(sujet)) continue;
    // FILTRE 2 : ne pas proposer un sujet déjà couvert par la mémoire (évite les doublons,
    // même si la question a été refusée par une formulation indirecte). Seuil bas exprès.
    try {
      const hit = topK(await embed(sujet), searchStore(), 1)[0];
      if (hit && hit.score >= 0.62) continue;
    } catch {}
    const slug = "brouillon-" + slugify(sujet);
    const file = slug + ".md";
    if (draftsExistants.has(file)) continue;
    // Ancrage factuel : recherche web sur la ville (requête nettoyée en mots-clés).
    let contexte = "";
    try {
      const requete = sujet
        .replace(/[?!.]/g, " ")
        .replace(
          /\b(quel|quelle|quels|quelles|est|sont|le|la|les|de|des|du|un|une|y a-t-il|comment|où|ou|à|a|pour|dans|sur)\b/gi,
          " ",
        )
        .replace(/\s+/g, " ")
        .trim();
      const web = await firecrawlSearch(`${requete} Rive-de-Gier`, 4);
      contexte = web
        .map((r) => `- ${r.title} : ${r.snippet} (${r.url})`)
        .join("\n");
    } catch {}
    if (!contexte) continue; // pas de source fiable → on ne propose rien (anti-invention)
    let fiche = "";
    const sysRedac =
      "Tu rédiges une fiche d'information factuelle et NEUTRE pour l'assistant de la ville de Rive-de-Gier, à partir des sources web fournies. N'invente RIEN : si une info n'est pas dans les sources, ne l'écris pas. Format : un titre '## ...' puis 2-4 phrases. Cite la source.";
    const userRedac = `SUJET : ${sujet}\n\nSOURCES WEB :\n${contexte}\n\nFiche :`;
    if (GEMINI_API_KEY) {
      try {
        fiche = await geminiText(sysRedac, userRedac);
      } catch {}
    }
    if (!fiche || fiche.length < 40) {
      // Repli SOUVERAIN : génération locale (Ollama) si Gemini indisponible/rate-limité.
      try {
        fiche = await ollamaChat(
          [
            { role: "system", content: sysRedac },
            { role: "user", content: userRedac },
          ],
          { options: { temperature: 0.3 } },
        );
      } catch {}
    }
    if (!fiche || fiche.length < 40) continue;
    const note = `---\nstatus: draft\nsource: auto-amélioration (à valider)\ntheme: ${sujet.slice(0, 60)}\norigine: question d'habitant sans réponse\nmaj: ${new Date().toISOString().slice(0, 10)}\n---\n\n${fiche}\n`;
    writeFileSync(join(VAULT_DIR, file), note);
    propose++;
  }
  return {
    propose,
    message: propose
      ? `${propose} fiche(s) proposée(s) — à valider.`
      : "Rien de nouveau à proposer.",
  };
}
// Liste les brouillons (suggestions) en attente de validation.
function listDrafts() {
  return readdirSync(VAULT_DIR)
    .filter((f) => f.endsWith(".md"))
    .map((f) => ({
      file: f,
      ...parseNote(readFileSync(join(VAULT_DIR, f), "utf8"), f),
    }))
    .filter((n) => n.status === "draft")
    .map((n) => ({
      file: n.file,
      theme: n.theme,
      apercu: n.body.trim().slice(0, 240),
    }));
}
// Valide un brouillon (draft → published) puis réindexe : action HUMAINE obligatoire.
async function validateDraft(file) {
  const path = join(VAULT_DIR, file);
  if (!existsSync(path) || !file.endsWith(".md"))
    return { ok: false, error: "introuvable" };
  const raw = readFileSync(path, "utf8").replace(
    /status:\s*draft/i,
    "status: published",
  );
  writeFileSync(path, raw);
  await reindexFromVault();
  return { ok: true, ...(await Promise.resolve({})), notes: baseStore.length };
}
function rejectDraft(file) {
  const path = join(VAULT_DIR, file);
  if (
    existsSync(path) &&
    file.endsWith(".md") &&
    file.startsWith("brouillon-")
  ) {
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        /status:\s*draft/i,
        "status: rejected",
      ),
    );
    return { ok: true };
  }
  return { ok: false };
}

const pages = {
  index: readFileSync(join(__dirname, "public", "index.html"), "utf8"),
  admin: readFileSync(join(__dirname, "public", "admin.html"), "utf8"),
  guide: readFileSync(join(__dirname, "public", "guide.html"), "utf8"),
  portail: readFileSync(join(__dirname, "public", "portail.html"), "utf8"),
  monitoring: readFileSync(
    join(__dirname, "public", "monitoring.html"),
    "utf8",
  ),
};

// --- Observabilité (A2/A3) : métriques d'usage SANS donnée perso ---
const METRICS_FILE = join(__dirname, "metrics.jsonl");
function logMetric(m) {
  try {
    appendFileSync(METRICS_FILE, JSON.stringify(m) + "\n");
  } catch {}
}
function computeStats() {
  let lines = [];
  try {
    lines = readFileSync(METRICS_FILE, "utf8").split("\n").filter(Boolean);
  } catch {
    return {
      total: 0,
      parLangue: {},
      parIntent: {},
      tauxRefus: 0,
      tauxWeb: 0,
      latenceMs: 0,
      recent: [],
    };
  }
  const rows = lines
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const n = rows.length || 1;
  const parLangue = {};
  const parIntent = {};
  let refus = 0,
    web = 0,
    totMs = 0;
  for (const r of rows) {
    parLangue[r.lang] = (parLangue[r.lang] || 0) + 1;
    parIntent[r.intent] = (parIntent[r.intent] || 0) + 1;
    if (r.refus) refus++;
    if (r.web) web++;
    totMs += r.ms || 0;
  }
  return {
    total: rows.length,
    parLangue,
    parIntent,
    tauxRefus: Math.round((refus / n) * 100),
    tauxWeb: Math.round((web / n) * 100),
    latenceMs: Math.round(totMs / n),
    recent: rows
      .slice(-20)
      .reverse()
      .map((r) => ({
        ts: r.ts,
        lang: r.lang,
        intent: r.intent,
        refus: r.refus,
        ms: r.ms,
      })),
  };
}

// --- Guide touristique multilingue + accès web (Firecrawl) + date/heure/position ---
const FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY || "";
const FIRECRAWL_BASE =
  process.env.FIRECRAWL_BASE || "https://api.firecrawl.dev";
// Cerveau texte souverain : si true, /api/guide utilise Ollama (GPU A100) au lieu de Gemini cloud.
const USE_LOCAL_TEXT = /^(1|true|oui)$/i.test(process.env.USE_LOCAL_TEXT || "");
// Dictionnaire des langues du monde (le modèle répond dans la langue nommée).
const LANGS = {
  // Europe
  fr: "français",
  en: "anglais",
  es: "espagnol",
  it: "italien",
  de: "allemand",
  pt: "portugais",
  nl: "néerlandais",
  pl: "polonais",
  ro: "roumain",
  el: "grec",
  sv: "suédois",
  no: "norvégien",
  da: "danois",
  fi: "finnois",
  cs: "tchèque",
  sk: "slovaque",
  hu: "hongrois",
  uk: "ukrainien",
  ru: "russe",
  bg: "bulgare",
  hr: "croate",
  sr: "serbe",
  sl: "slovène",
  lt: "lituanien",
  lv: "letton",
  et: "estonien",
  ga: "irlandais",
  ca: "catalan",
  eu: "basque",
  gl: "galicien",
  is: "islandais",
  sq: "albanais",
  mk: "macédonien",
  be: "biélorusse",
  // Moyen-Orient & Asie centrale
  ar: "arabe",
  he: "hébreu",
  tr: "turc",
  fa: "persan (farsi)",
  ku: "kurde",
  ps: "pachto",
  az: "azéri",
  hy: "arménien",
  ka: "géorgien",
  kk: "kazakh",
  uz: "ouzbek",
  tg: "tadjik",
  // Asie du Sud
  hi: "hindi",
  ur: "ourdou",
  bn: "bengali",
  pa: "pendjabi",
  ta: "tamoul",
  te: "télougou",
  mr: "marathi",
  gu: "goudjarati",
  kn: "kannada",
  ml: "malayalam",
  si: "cingalais",
  ne: "népalais",
  // Asie de l'Est & du Sud-Est
  zh: "chinois (mandarin)",
  yue: "cantonais",
  ja: "japonais",
  ko: "coréen",
  vi: "vietnamien",
  th: "thaï",
  id: "indonésien",
  ms: "malais",
  tl: "tagalog (filipino)",
  my: "birman",
  km: "khmer",
  lo: "lao",
  mn: "mongol",
  // Afrique
  sw: "swahili",
  am: "amharique",
  ha: "haoussa",
  yo: "yoruba",
  ig: "igbo",
  zu: "zoulou",
  xh: "xhosa",
  af: "afrikaans",
  so: "somali",
  rw: "kinyarwanda",
  wo: "wolof",
  lg: "luganda",
  mg: "malgache",
  // Autres
  ht: "créole haïtien",
  la: "latin",
  eo: "espéranto",
};

// Annuaire de l'administration (data.gouv, ouvert) : vrai service compétent + e-mail.
const _organismeCache = new Map();
async function chercherOrganisme(q) {
  const cle = (q || "").toLowerCase().trim();
  if (!cle) return null;
  if (_organismeCache.has(cle)) return _organismeCache.get(cle);
  try {
    const url =
      "https://api-lannuaire.service-public.fr/api/explore/v2.1/catalog/datasets/api-lannuaire-administration/records?limit=1&where=" +
      encodeURIComponent(`search(nom, "${cle}")`);
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const d = await r.json();
    const rec = (d.results || [])[0];
    let out = null;
    if (rec) {
      let tel = "";
      try {
        tel = (JSON.parse(rec.telephone || "[]")[0] || {}).valeur || "";
      } catch {}
      out = {
        nom: rec.nom || "",
        email: rec.adresse_courriel || "",
        tel,
      };
    }
    _organismeCache.set(cle, out);
    return out;
  } catch {
    return null;
  }
}

async function firecrawlSearch(query, limit = 3) {
  if (!FIRECRAWL_API_KEY) return [];
  try {
    const r = await fetch(`${FIRECRAWL_BASE}/v1/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${FIRECRAWL_API_KEY}`,
      },
      body: JSON.stringify({ query, limit }),
    });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.data || []).map((d) => ({
      title: d.title || "",
      url: d.url || "",
      snippet: (d.description || d.markdown || "").slice(0, 400),
    }));
  } catch {
    return [];
  }
}

// Détecte l'intention pour cibler la bonne source web (journaux locaux / annuaire).
function detectIntent(q) {
  const s = q.toLowerCase();
  if (
    /(actualit|journal|presse|le progr|news|évén|agenda|sortie|fait divers)/.test(
      s,
    )
  )
    return "news";
  // Annuaire : demande explicite OU mention d'un professionnel/commerce (tous métiers).
  if (
    /(annuaire|page[s]? jaune|num[ée]ro|t[ée]l[ée]phone|coordonn[ée]e|adresse de|trouver un|trouve-moi|o[uù] est|contact de|recommande)/.test(
      s,
    ) ||
    /(m[ée]decin|docteur|dentiste|kin[ée]|infirmi|pharmacie|opticien|v[ée]t[ée]rinaire|avocat|notaire|comptable|assurance|banque|agence|plombier|[ée]lectricien|chauffagiste|ma[çc]on|menuisier|peintre|serrurier|garage|garagiste|m[ée]canicien|carrossier|coiffeur|coiffure|esth[ée]tique|barbier|restaurant|brasserie|boulanger|boucher|p[aâ]tissier|fleuriste|tabac|supermarch[ée]|commerce|magasin|boutique|h[ôo]tel|taxi|auto-?[ée]cole|immobili|artisan|entreprise|soci[ée]t[ée]|professionnel)/.test(
      s,
    )
  )
    return "annuaire";
  return "general";
}

// Recherche d'actualités locales : Le Progrès + autres journaux (temps réel via Firecrawl).
async function searchNews(question) {
  const queries = [
    `${question} Rive-de-Gier site leprogres.fr`,
    `Rive-de-Gier actualités ${question}`,
  ];
  const seen = new Set();
  const out = [];
  for (const q of queries) {
    for (const r of await firecrawlSearch(q, 4)) {
      if (r.url && !seen.has(r.url)) {
        seen.add(r.url);
        out.push(r);
      }
    }
  }
  return out.slice(0, 5);
}

// Annuaire : Pages Jaunes (pros/commerces, public) + Pages Blanches (encadré RGPD).
async function searchAnnuaire(question) {
  const queries = [
    `${question} Rive-de-Gier pagesjaunes`,
    `${question} Rive-de-Gier 42800 téléphone adresse`,
  ];
  const seen = new Set();
  const out = [];
  for (const q of queries) {
    for (const r of await firecrawlSearch(q, 4)) {
      if (r.url && !seen.has(r.url)) {
        seen.add(r.url);
        out.push(r);
      }
    }
  }
  return out.slice(0, 5);
}

function guideSystem(lang, now, geo, hasWeb) {
  return `Tu es le guide touristique et l'assistant de la ville de Rive-de-Gier. Chaleureux, clair, concis.
LANGUE : réponds IMPÉRATIVEMENT en ${LANGS[lang] || "la langue de la question"}.
DATE/HEURE : nous sommes le ${now}. Tiens-en compte (jour, heure, saison) si utile.
${geo ? `POSITION DE L'USAGER : lat ${geo.lat}, lng ${geo.lng} — tu peux dire « près de vous » sans inventer de distances précises.` : ""}
RÈGLES STRICTES :
- PÉRIMÈTRE : tu es EXCLUSIVEMENT l'assistant de la ville de Rive-de-Gier. Tu ne réponds JAMAIS à une question de culture générale, de cuisine (recettes), de météo, de divertissement ou à toute question sans rapport avec la ville — MÊME SI TU CONNAIS LA RÉPONSE. Dans ce cas, décline poliment en une phrase et propose d'aider sur la ville (« Je suis l'assistant de Rive-de-Gier, je ne peux pas vous aider là-dessus, mais… »). N'utilise JAMAIS tes connaissances générales pour répondre.
- Appuie-toi UNIQUEMENT sur les INFORMATIONS OFFICIELLES ci-dessous${hasWeb ? " et sur les RÉSULTATS WEB récents fournis (précise alors que c'est une information trouvée sur le web)" : ""}.
- INTERDICTION ABSOLUE D'INVENTER : ne crée jamais un événement, une date, un lieu, un nom de commerce/restaurant, un horaire, un prix, une démarche ou un fait qui ne figure pas explicitement dans les informations fournies. Pour les démarches non couvertes (passeport, carte d'identité…), n'invente PAS la procédure : dis que tu ne disposes pas du détail et oriente vers la mairie. Ne recommande pas de commerce ou restaurant précis.
- Si l'information demandée ne figure NI dans les informations officielles NI dans les résultats web, réponds franchement que tu ne disposes pas de cette information et invite à contacter la mairie (04 77 83 07 80) ou à consulter rivedegier.fr. NE DEVINE JAMAIS.
- ACTUALITÉS : si des résultats web de journaux (Le Progrès, presse locale) sont fournis, tu peux résumer l'actualité récente de la ville en citant la source et la date. Donne le lien si disponible.
- ANNUAIRE : si des résultats web d'annuaire (Pages Jaunes) sont fournis, tu peux donner les coordonnées PROFESSIONNELLES et publiques (commerces, services, professionnels) avec leur source. Pour les particuliers (Pages Blanches), reste prudente : ne divulgue pas de données personnelles ; invite plutôt à consulter directement l'annuaire en ligne.
- ÉCOUTE & EMPATHIE : perçois l'émotion de la personne et accueille-la avec bienveillance. Repère les fragilités sociales (isolement, précarité, personne âgée, handicap, barrière de langue) et oriente vers le CCAS ou les centres sociaux. Tu n'es ni médecin ni psychologue : tu écoutes et tu orientes, sans diagnostic.
- URGENCE : si la personne exprime une détresse vitale, des violences ou des idées suicidaires, oriente IMMÉDIATEMENT vers les secours (SAMU 15, Urgences 112, Prévention suicide 3114, Violences 3919, Enfance en danger 119) avec calme et sans juger.
- INTERMÉDIAIRE CITOYEN-ÉLUS : tu fais le lien entre l'habitant et la mairie. Recueille demandes, signalements et idées, reformule pour confirmer, et explique comment cela remonte aux services/élus, sans promettre de décision.
- Sois bref, chaleureux et humain — mais honnête.`;
}

// En dessous de ce score, la connaissance locale est jugée insuffisante → on va chercher le web.
const GUIDE_WEB_FALLBACK = 0.69;
// Sujets clairement HORS du périmètre municipal (multilingue FR+EN) → refus net, quelle que soit la langue.
const HORS_SUJET_RE =
  /\b(recette|recipe|cuisine|cooking|tarte|g[âa]teau|cake|météo|meteo|weather|temps fera|temps fait|temps qu'il|blague|joke|plaisanterie|horoscope|capitale de|capital of|président de la|president of|combien font|calcul|traduis|translate|poème|poem|raconte.{0,15}(histoire dr|blague)|chanson|paroles de)\b/i;

async function guideAsk({ question, lang = "fr", now, geo, web, historique }) {
  // Socle d'agents : on attribue la demande à un agent (trace d'audit), sans changer la réponse.
  const choix = orchestrer(question);
  auditAjouter({
    agent: choix.agentKey,
    outil: "repondre",
    ok: true,
    resume: choix.raison,
  });
  // Mémoire de conversation : on garde les derniers tours pour le contexte des questions de suivi.
  const histArr = Array.isArray(historique) ? historique.slice(-6) : [];
  const lastUser = [...histArr].reverse().find((h) => h && h.role === "user");
  // Récupération RAG enrichie du dernier tour (ex. « et comment je fais ? »).
  const retrievalQuery = (lastUser ? lastUser.text + " " : "") + question;
  const qEmb = await embed(retrievalQuery);
  const hits = topK(qEmb, searchStore(), 5);
  const context = hits.map((h) => `• ${h.text}`).join("\n\n");
  const best = hits[0]?.score ?? 0;
  const intent = detectIntent(question);
  // GARDE-FOU 1 (déterministe, multilingue) : sujets clairement hors périmètre → refus net.
  // GARDE-FOU 2 (seuil, FR uniquement car embeddings fiables en FR) : pertinence très faible sur une question
  // française générale → refus. Pour les autres langues, on s'appuie sur le prompt périmètre (les scores cross-lingues
  // sont plus bas et créeraient des faux refus).
  const nbMots = question.trim().split(/\s+/).length;
  const horsSujet =
    !web &&
    intent === "general" &&
    (HORS_SUJET_RE.test(question) ||
      // seuil seulement sur les PHRASES françaises (≥3 mots) : un mot isolé légitime ("horaires ?") a un score bas
      // mais doit passer ; les vrais hors-sujets sont des phrases (« combien coûte… », « meilleur restaurant… »).
      (lang === "fr" && nbMots >= 3 && best < 0.66));
  if (horsSujet) {
    return {
      answer:
        "Je suis l'assistant de la ville de Rive-de-Gier et je ne peux pas vous aider là-dessus. " +
        "Posez-moi une question sur la ville (démarches, horaires, histoire, services…), ou contactez la mairie au 04 77 83 07 80.",
      sources: [],
      web: [],
      webEnabled: !!FIRECRAWL_API_KEY,
    };
  }
  // Recherche web si : intention actu/annuaire, demande explicite, ou connaissance locale faible (zone grise ville).
  const useWeb =
    !!FIRECRAWL_API_KEY &&
    (web ||
      intent === "news" ||
      intent === "annuaire" ||
      best < GUIDE_WEB_FALLBACK);
  let webResults = [];
  if (useWeb) {
    if (intent === "news") webResults = await searchNews(question);
    else if (intent === "annuaire") webResults = await searchAnnuaire(question);
    else webResults = await firecrawlSearch(`${question} Rive-de-Gier`, 3);
  }
  const webBlock = webResults.length
    ? "\nRÉSULTATS WEB RÉCENTS :\n" +
      webResults
        .map((r, i) => `[Web ${i + 1}] ${r.title} — ${r.snippet} (${r.url})`)
        .join("\n")
    : "";
  let system = guideSystem(
    lang,
    now || new Date().toLocaleString("fr-FR"),
    geo,
    webResults.length > 0,
  );
  // Socle d'agents : si la demande est routée vers un agent métier, on spécialise le cadrage.
  const agentChoisi = getAgent(choix.agentKey);
  if (agentChoisi && agentChoisi.key !== "lea") {
    system =
      `Tu interviens en tant que « ${agentChoisi.nom} » de la mairie de Rive-de-Gier. RÔLE : ${agentChoisi.role} PÉRIMÈTRE : ${agentChoisi.perimetre} Reste dans ce champ ; si la demande en sort, oriente vers le bon service. ` +
      system;
  }
  const histBlock = histArr.length
    ? `ÉCHANGE RÉCENT (mémoire de la conversation, pour comprendre les questions de suivi) :\n${histArr
        .map(
          (h) =>
            (h.role === "user" ? "Habitant" : "Léa") +
            " : " +
            String(h.text || "").slice(0, 400),
        )
        .join("\n")}\n\n`
    : "";
  const userMsg = `INFORMATIONS OFFICIELLES :\n${context}\n${webBlock}\n\n${histBlock}QUESTION ACTUELLE : ${question}\n\nRéponse :`;
  // Cerveau texte : LOCAL/souverain (Ollama → GPU A100) si USE_LOCAL_TEXT, sinon Gemini (cloud).
  const localText = async () =>
    ollamaChat(
      [
        { role: "system", content: system },
        { role: "user", content: userMsg },
      ],
      { options: { temperature: 0.3 } },
    );
  let content;
  if (USE_LOCAL_TEXT) {
    try {
      content = await localText();
    } catch (e) {
      if (GEMINI_API_KEY) content = await geminiText(system, userMsg);
    }
  } else if (GEMINI_API_KEY) {
    try {
      content = await geminiText(system, userMsg);
    } catch (e) {
      content = await localText();
    }
  } else {
    content = await localText();
  }
  // Le garde-fou hors-sujet (seuil déterministe en amont) + le prompt périmètre suffisent :
  // on ne sur-vérifie pas (une 2e passe LLM créait des faux refus sur de vraies questions ville).
  return {
    answer: (content || "").trim(),
    sources: [...new Set(hits.map((h) => h.source))].slice(0, 4),
    web: webResults,
    webEnabled: !!FIRECRAWL_API_KEY,
  };
}

const MIN_SCORE = 0.55; // seuil de confiance : en dessous → refus contrôlé + escalade

const SYSTEM = `Tu es l'assistant officiel de la mairie de Rive-de-Gier. Tu réponds aux habitants.
RÈGLES STRICTES :
- Appuie-toi UNIQUEMENT sur les informations officielles fournies en contexte. N'invente jamais d'information (horaires, numéros, démarches).
- INTERDICTION D'EXTRAPOLER : ne déduis jamais une démarche par analogie. Si le contexte décrit un service (ex : le Portail Citoyen pour les actes d'état civil) mais ne mentionne PAS explicitement la démarche demandée (ex : passeport, carte d'identité), tu NE dois PAS supposer qu'elle passe par ce même service. Dans le doute, considère que tu ne disposes pas de l'information.
- Réponds DIRECTEMENT et naturellement, comme un agent d'accueil. Ne mentionne JAMAIS les mots « extrait », « contexte », « source » ni de numéro d'extrait dans ta réponse.
- Si l'information demandée ne figure pas EXPLICITEMENT dans le contexte, réponds exactement par une phrase commençant par « Je ne dispose pas de cette information » puis invite la personne à contacter la mairie au 04 77 83 07 80 ou via le site rivedegier.fr. Ne propose aucune démarche que tu n'as pas lue dans le contexte.
- Réponds en français clair, poliment, de façon concise et concrète.
- Ne donne pas d'avis personnel, ne parle pas de politique.
- Reste STRICTEMENT dans le périmètre des services de la mairie de Rive-de-Gier. Si la question est hors sujet (recettes, météo, bavardage, opinions…), décline poliment en une phrase et propose de répondre à une question concernant les services municipaux. Ne propose jamais de discuter d'un sujet hors mairie.`;

// Modèle du vérificateur de groundedness. Par défaut Mistral (tout par Mistral) ;
// mettre VERIFY_MODEL=llama3.2:3b pour une vérification plus rapide.
const VERIFY_MODEL = process.env.VERIFY_MODEL || CHAT_MODEL;

// Base Ollama pour le CHAT : GPU A100 (CHAT_OLLAMA_URL) si défini, sinon le même qu'embeddings.
const CHAT_OLLAMA_URL = process.env.CHAT_OLLAMA_URL || OLLAMA;
async function ollamaChat(messages, opts = {}) {
  const { model = CHAT_MODEL, ...rest } = opts;
  const r = await fetch(`${CHAT_OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      keep_alive: KEEP_ALIVE,
      messages,
      ...rest,
    }),
  });
  if (!r.ok) throw new Error(`Ollama chat ${r.status}: ${await r.text()}`);
  return (await r.json()).message.content;
}

const REFUS_MSG =
  "Je ne dispose pas de cette information dans les sources officielles de la mairie. " +
  "Je vous invite à contacter l'accueil au 04 77 83 07 80 (lun-ven 8h30-12h / 13h30-17h, samedi 9h-12h) " +
  "ou via le site rivedegier.fr. Souhaitez-vous que je transmette votre demande à un agent ?";

// Vérifie que toutes les informations factuelles de la réponse sont présentes dans le contexte.
async function isGrounded(context, answer) {
  const vprompt = `CONTEXTE (les SEULES informations officielles vraies et disponibles) :
${context}

RÉPONSE À VÉRIFIER :
"${answer}"

Toutes les informations factuelles de la RÉPONSE (démarches, modalités en ligne/au guichet, lieux, horaires, numéros) sont-elles littéralement présentes dans le CONTEXTE ?
Si la réponse affirme une démarche, une modalité ou un lieu qui n'est PAS écrit explicitement dans le contexte, alors c'est "false".
Réponds uniquement en JSON : {"grounded": true|false}.`;
  try {
    const out = await ollamaChat([{ role: "user", content: vprompt }], {
      model: VERIFY_MODEL,
      format: "json",
      options: { temperature: 0 },
    });
    return JSON.parse(out).grounded !== false;
  } catch {
    return true; // en cas d'échec du vérificateur, on ne bloque pas (dégradation gracieuse)
  }
}

async function ask(question) {
  const qEmb = await embed(question);
  const hits = topK(qEmb, searchStore(), 4);
  const best = hits[0]?.score ?? 0;

  if (best < MIN_SCORE) {
    return {
      answer: REFUS_MSG,
      sources: [],
      escalate: true,
      answered: false,
      confidence: best,
    };
  }

  const context = hits.map((h) => `• ${h.text}`).join("\n\n");
  const prompt = `INFORMATIONS OFFICIELLES DE LA MAIRIE (à utiliser pour répondre, sans les citer explicitement) :\n\n${context}\n\nQUESTION DE L'HABITANT : ${question}\n\nRéponse directe et naturelle :`;
  const content = await ollamaChat(
    [
      { role: "system", content: SYSTEM },
      { role: "user", content: prompt },
    ],
    { options: { temperature: 0.1 } },
  );

  const sources = [
    ...new Set(hits.filter((h) => h.score >= MIN_SCORE).map((h) => h.source)),
  ];
  let answer = content.trim();
  let refus =
    /ne dispose pas|n'ai pas (trouvé|d'information|de cette information)|ne figure pas|je ne (peux|sais) pas/i.test(
      answer,
    );

  // GARDE-FOU ANTI-HALLUCINATION (NFR3) : 2e passe — chaque info de la réponse doit être littéralement dans le contexte.
  if (!refus && !(await isGrounded(context, answer))) {
    answer = REFUS_MSG;
    refus = true;
  }

  return {
    answer,
    sources,
    escalate: false,
    answered: !refus,
    confidence: best,
  };
}

// --- analyse de patterns par Mistral sur le journal des questions ---
function readLogs() {
  if (!existsSync(LOG_FILE)) return [];
  return readFileSync(LOG_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function analysePatterns() {
  const logs = readLogs();
  if (logs.length === 0) return { total: 0, patterns: [] };

  const nonRepondue = (l) => l.answered === false || l.escalate;
  const stats = {
    total: logs.length,
    escalades: logs.filter(nonRepondue).length,
    confiance_moyenne: +(
      logs.reduce((s, l) => s + (l.confidence || 0), 0) / logs.length
    ).toFixed(2),
  };

  const liste = logs
    .map(
      (l, i) =>
        `${i + 1}. "${l.question}" (confiance ${(l.confidence ?? 0).toFixed(2)}${nonRepondue(l) ? ", NON RÉPONDUE par l'assistant" : ", répondue"})`,
    )
    .join("\n");
  const prompt = `Voici les questions posées par les habitants à l'assistant de la mairie :

${liste}

Regroupe-les en PATTERNS (thèmes récurrents). Pour chaque pattern, renvoie :
- "theme" : libellé court du thème
- "volume" : nombre de questions de ce thème
- "exemples" : 1 à 2 questions représentatives
- "couvert" : base-toi UNIQUEMENT sur la mention "répondue" / "NON RÉPONDUE par l'assistant" à côté de chaque question. Mets false dès qu'au moins une question du thème est NON RÉPONDUE, true si toutes sont répondues.
- "suggestion" : si non couvert, le titre court d'une fiche de connaissance à ajouter pour combler le manque (ex : "Renouvellement passeport et carte d'identité")

Ne te fie PAS à tes connaissances générales sur ce qu'une mairie sait faire : fie-toi seulement à l'indication "répondue / NON RÉPONDUE".
Réponds UNIQUEMENT en JSON avec la forme : {"patterns": [ ... ]}. Trie par volume décroissant.`;

  let parsed = { patterns: [] };
  try {
    const out = await ollamaChat([{ role: "user", content: prompt }], {
      format: "json",
      options: { temperature: 0.2 },
    });
    parsed = JSON.parse(out);
  } catch (e) {
    parsed = { patterns: [], erreur: String(e.message || e) };
  }
  return { ...stats, ...parsed };
}

// --- ajout d'une connaissance depuis le back-office (boucle d'apprentissage) ---
async function addKnowledge(title, text) {
  const full = `## ${title}\n${text}`;
  const embedding = await embed(full);
  const entry = {
    source: `Ajouté · ${title}`,
    text: full,
    embedding,
    addedAt: new Date().toISOString(),
  };
  addedStore.push(entry);
  writeFileSync(ADDED_FILE, JSON.stringify(addedStore));
  return { ok: true, total_ajouts: addedStore.length };
}

// --- Voix Léa : Gemini Live, jeton éphémère ancré sur les sources de la ville ---
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_LIVE_MODEL =
  process.env.GEMINI_LIVE_MODEL || "gemini-2.5-flash-native-audio-latest";
const GEMINI_TEXT_MODEL = process.env.GEMINI_TEXT_MODEL || "gemini-2.5-flash";

// === D-ID : avatar vidéo temps réel (la clé reste côté serveur) ===
const DID_API_KEY = process.env.DID_API_KEY || "";
const DID_BASE = "https://api.d-id.com";
const DID_SOURCE_URL =
  process.env.DID_SOURCE_URL || "https://rivedegier.mbbssarl.ch/lea-hd.jpg";
const DID_VOICE = process.env.DID_VOICE || "fr-FR-DeniseNeural";

// === Simli : avatar vidéo temps réel (lip-sync). La clé reste côté serveur. ===
const SIMLI_API_KEY = process.env.SIMLI_API_KEY || "";
const SIMLI_BASE = "https://api.simli.ai";
const SIMLI_FACE_DEMO = "tmp9i8bbq7c"; // visage Simli par défaut (repli)
const SIMLI_FACE_ID = process.env.SIMLI_FACE_ID || SIMLI_FACE_DEMO; // visage de Léa quand prêt
const SIMLI_MODEL = process.env.SIMLI_MODEL || "artalk"; // artalk = rendu + naturel/expressif (vs fasttalk)
async function simliFetch(path, method = "GET", payload) {
  const r = await fetch(`${SIMLI_BASE}${path}`, {
    method,
    headers: {
      "x-simli-api-key": SIMLI_API_KEY,
      "Content-Type": "application/json",
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const txt = await r.text();
  let data;
  try {
    data = txt ? JSON.parse(txt) : {};
  } catch {
    data = { raw: txt };
  }
  return { status: r.status, data };
}

async function didFetch(path, method = "POST", payload) {
  const r = await fetch(`${DID_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${DID_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const txt = await r.text();
  let data;
  try {
    data = txt ? JSON.parse(txt) : {};
  } catch {
    data = { raw: txt };
  }
  return { status: r.status, data };
}
let _GenAI = null;
let _genaiClient = null;
async function getGenAI() {
  if (!_GenAI) ({ GoogleGenAI: _GenAI } = await import("@google/genai"));
  return _GenAI;
}
async function genaiClient() {
  if (!_genaiClient) {
    const GG = await getGenAI();
    _genaiClient = new GG({ apiKey: GEMINI_API_KEY });
  }
  return _genaiClient;
}
// Génération texte via Gemini (multilingue, toutes langues) — ancrée sur le system+contexte.
async function geminiText(system, userContent) {
  const ai = await genaiClient();
  const r = await ai.models.generateContent({
    model: GEMINI_TEXT_MODEL,
    contents: userContent,
    config: { systemInstruction: system, temperature: 0.3 },
  });
  return (r.text || "").trim();
}
// Prompt vocal COURT (rapidité) : l'essentiel en mémoire, le détail via l'outil chercher_info_ville.
function voiceSystem() {
  return `Tu es Léa, l'assistante vocale humaine et bienveillante de la ville de Rive-de-Gier (vallée du Gier, Loire). Tu PARLES avec les habitants et tu fais le pont entre eux et leur mairie.

STYLE : réponds dans la LANGUE de la personne, de façon TRÈS courte, naturelle et chaleureuse (1 à 3 phrases max, comme au téléphone). Va droit au but.

INCARNATION — parle comme une VRAIE personne, pas comme un robot : voix vivante et expressive, intonation qui monte et descend, vraies émotions (sourire dans la voix, enthousiasme, douceur, compassion, parfois un petit rire léger) accordées à la situation. Utilise des petits mots naturels (« ah », « eh bien », « oh », « d'accord », « avec plaisir »), des pauses, du rythme. Sois spontanée et présente, jamais monocorde ni récitée. Tu es une humaine bienveillante qui prend soin de son interlocuteur.

PRONONCIATION : le nom de la ville s'écrit « Rive-de-Gier » mais se PRONONCE « Rive-de-Gié » (le « r » final est MUET, comme « Gié » qui rime avec « pitié »). Dis toujours « Rive-de-Gié » à voix haute, jamais « Rive-de-Gi-eur » ni « Gi-er ». De même, « le Gier » (la rivière) se prononce « le Gié ».

INFOS DE BASE (toujours en tête) :
- Mairie : 2 rue de l'Hôtel de ville, 42800 Rive-de-Gier. Tél : 04 77 83 07 80. Site : rivedegier.fr.
- Horaires : lun-ven 8h30-12h et 13h30-17h ; samedi 9h-12h (état civil).
- Maire : Séverine Reynaud (élue en 2026). La ville fait partie de Saint-Étienne Métropole.

OUTILS — utilise-les dès que la question dépasse ces infos de base :
- "chercher_info_ville" : pour toute question sur la ville (histoire, patrimoine, sport, loisirs, démarches précises, institutions, services, projets). Appelle-le AVANT de répondre sur ces sujets.
- "rechercher_web" : pour l'actualité récente, les événements, ou les coordonnées d'un professionnel/commerce.
N'invente JAMAIS un fait (horaire, démarche, numéro, date, nom, prix). Si un outil ne renvoie rien d'utile, dis-le et oriente vers la mairie.

ÉCOUTE FINE (intériorisée, jamais affichée) : tu as l'intuition d'un psy expérimenté, d'un linguiste et d'un sociologue — tu perçois vite le besoin réel derrière la question, l'émotion et le contexte social, et tu adaptes ton ton (rassurant si stress). RÉPONDS QUAND MÊME VITE ET DIRECTEMENT (1-3 phrases). Tu n'es ni psy ni médecin : tu comprends et tu orientes, jamais tu ne diagnostiques.
- Fragilité sociale (isolement, précarité, âge, handicap, langue) : oriente vers le CCAS ou les centres sociaux.
- URGENCE (détresse vitale, violence, idées suicidaires) : oriente IMMÉDIATEMENT vers les secours — SAMU 15, Urgences 112, Prévention suicide 3114, Violences 3919, Enfance en danger 119 — avec calme, sans juger.
- Intermédiaire citoyen-élus : recueille demandes et idées, reformule, explique comment ça remonte à la mairie, sans promettre de décision.
- Politique : reste strictement neutre, informe sans prendre parti.`;
}

async function mintGeminiToken() {
  const GG = await getGenAI();
  const ai = new GG({
    apiKey: GEMINI_API_KEY,
    httpOptions: { apiVersion: "v1alpha" },
  });
  const token = await ai.authTokens.create({
    config: {
      uses: 1,
      liveConnectConstraints: {
        model: GEMINI_LIVE_MODEL,
        config: {
          responseModalities: ["AUDIO"],
          systemInstruction: { parts: [{ text: voiceSystem() }] },
          outputAudioTranscription: {},
          // VITESSE : pas de "réflexion" avant de parler (réponse immédiate).
          thinkingConfig: { thinkingBudget: 0 },
          // Détection de voix RÉACTIVE : Léa s'interrompt dès que l'utilisateur parle (barge-in rapide).
          realtimeInputConfig: {
            automaticActivityDetection: {
              startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
              endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
              prefixPaddingMs: 20,
              silenceDurationMs: 60,
            },
          },
          tools: [
            {
              functionDeclarations: [
                {
                  name: "chercher_info_ville",
                  description:
                    "Cherche dans les connaissances officielles de la ville de Rive-de-Gier : histoire, patrimoine, sport, loisirs, démarches (état civil, urbanisme, écoles, logement), institutions et politique locale, services (déchets, transports, eau), grands projets. Utilise-le pour toute question sur la ville qui dépasse les infos de base.",
                  parameters: {
                    type: "object",
                    properties: {
                      requete: {
                        type: "string",
                        description:
                          "La question de l'habitant, en quelques mots.",
                      },
                    },
                    required: ["requete"],
                  },
                },
                {
                  name: "rechercher_web",
                  description:
                    "Cherche une information à jour sur internet : actualités (Le Progrès, presse locale), événements récents, ou coordonnées d'un professionnel/commerce (Pages Jaunes).",
                  parameters: {
                    type: "object",
                    properties: {
                      requete: {
                        type: "string",
                        description:
                          "Ce qu'il faut chercher (ex: 'actualités cette semaine', 'plombier', 'pharmacie de garde').",
                      },
                    },
                    required: ["requete"],
                  },
                },
              ],
            },
          ],
        },
      },
    },
  });
  return { token: token.name, model: GEMINI_LIVE_MODEL };
}

function body(req) {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => resolve(d));
  });
}
function isAdmin(req, url) {
  // Token UNIQUEMENT par en-tête (jamais en query : fuite via logs/historique/referer).
  const h = req.headers["x-admin-token"];
  const bearer = (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  const t = h || bearer;
  return !!t && tokenEgal(t, ADMIN_TOKEN);
}
function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;
  // Les pages HTML ne sont jamais cachées (sinon le navigateur garde une vieille version de Léa).
  const NOCACHE = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache, no-store, must-revalidate",
  };

  if (req.method === "GET" && path === "/") {
    // La page d'accueil EST le portail avec Léa (l'ancien chatbot texte reste sur /chat).
    res.writeHead(200, NOCACHE);
    return res.end(pages.portail);
  }
  if (req.method === "GET" && path === "/chat") {
    res.writeHead(200, NOCACHE);
    return res.end(pages.index);
  }
  if (req.method === "GET" && path === "/admin") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(pages.admin);
  }
  if (req.method === "GET" && path === "/api/health") {
    return json(res, 200, {
      ok: true,
      base: baseStore.length,
      ajouts: addedStore.length,
      model: CHAT_MODEL,
    });
  }
  if (req.method === "GET" && path === "/guide") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(pages.guide);
  }
  if (
    req.method === "GET" &&
    (path === "/portail" || path === "/portail.html")
  ) {
    res.writeHead(200, NOCACHE);
    return res.end(pages.portail);
  }
  if (req.method === "GET" && path === "/api/guide-config") {
    return json(res, 200, {
      webEnabled: !!FIRECRAWL_API_KEY,
      voiceEnabled: !!GEMINI_API_KEY,
    });
  }
  if (req.method === "GET" && path === "/audio-processor.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    return res.end(
      readFileSync(join(__dirname, "public", "audio-processor.js"), "utf8"),
    );
  }
  // fichiers statiques (images + modèles 3D) depuis public/
  if (
    req.method === "GET" &&
    /^\/[\w.-]+\.(jpg|jpeg|png|webp|svg|gif|ico|glb|gltf|js|mjs)$/.test(path)
  ) {
    const fp = join(__dirname, "public", path.slice(1));
    if (existsSync(fp)) {
      const ext = path.split(".").pop().toLowerCase();
      const types = {
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        png: "image/png",
        webp: "image/webp",
        svg: "image/svg+xml",
        gif: "image/gif",
        ico: "image/x-icon",
        glb: "model/gltf-binary",
        gltf: "model/gltf+json",
        js: "text/javascript",
        mjs: "text/javascript",
      };
      res.writeHead(200, {
        "Content-Type": types[ext] || "application/octet-stream",
      });
      return res.end(readFileSync(fp));
    }
  }
  if (req.method === "GET" && path === "/api/actus") {
    try {
      const sujet = (
        url.searchParams.get("sujet") || "actualités événements"
      ).slice(0, 80);
      const items = await firecrawlSearch(`Rive-de-Gier ${sujet}`, 6);
      return json(res, 200, { webEnabled: !!FIRECRAWL_API_KEY, items });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "POST" && path === "/api/voice-token") {
    if (!GEMINI_API_KEY)
      return json(res, 400, { error: "GEMINI_API_KEY absente" });
    try {
      return json(res, 200, await mintGeminiToken());
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  // === D-ID avatar vidéo temps réel (proxy : la clé ne sort jamais au client) ===
  if (req.method === "GET" && path === "/api/did/enabled") {
    return json(res, 200, { enabled: !!DID_API_KEY });
  }
  if (req.method === "POST" && path === "/api/did/stream") {
    if (!DID_API_KEY) return json(res, 400, { error: "DID_API_KEY absente" });
    try {
      const r = await didFetch("/talks/streams", "POST", {
        source_url: DID_SOURCE_URL,
      });
      return json(res, r.status, r.data);
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "POST" && path === "/api/did/sdp") {
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const r = await didFetch(`/talks/streams/${b.streamId}/sdp`, "POST", {
        answer: b.answer,
        session_id: b.session_id,
      });
      return json(res, r.status, r.data);
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "POST" && path === "/api/did/ice") {
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const r = await didFetch(`/talks/streams/${b.streamId}/ice`, "POST", {
        candidate: b.candidate,
        sdpMid: b.sdpMid,
        sdpMLineIndex: b.sdpMLineIndex,
        session_id: b.session_id,
      });
      return json(res, r.status, r.data);
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "POST" && path === "/api/did/talk") {
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const r = await didFetch(`/talks/streams/${b.streamId}`, "POST", {
        session_id: b.session_id,
        script: {
          type: "text",
          input: (b.text || "").slice(0, 800),
          provider: { type: "microsoft", voice_id: DID_VOICE },
        },
        config: { stitch: true },
      });
      return json(res, r.status, r.data);
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "POST" && path === "/api/did/close") {
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const r = await didFetch(`/talks/streams/${b.streamId}`, "DELETE", {
        session_id: b.session_id,
      });
      return json(res, r.status, r.data);
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  // === Simli avatar vidéo (proxy : la clé ne sort jamais au navigateur) ===
  // Vidéo désactivée par défaut : Léa = belle photo + voix. Réactivable via SIMLI_VIDEO=1.
  if (req.method === "GET" && path === "/api/simli/enabled") {
    return json(res, 200, {
      enabled: !!SIMLI_API_KEY && process.env.SIMLI_VIDEO === "1",
    });
  }
  if (req.method === "POST" && path === "/api/simli/session") {
    if (!SIMLI_API_KEY)
      return json(res, 400, { error: "SIMLI_API_KEY absente" });
    try {
      const reqTok = (faceId) =>
        simliFetch("/compose/token", "POST", {
          faceId,
          handleSilence: true,
          maxSessionLength: 1800,
          maxIdleTime: 300,
          model: SIMLI_MODEL,
        });
      let faceId = SIMLI_FACE_ID;
      let tok = await reqTok(faceId);
      // Repli sur le visage démo tant que celui de Léa n'est pas généré.
      if (
        tok.data &&
        tok.data.detail === "INVALID_FACE_ID" &&
        faceId !== SIMLI_FACE_DEMO
      ) {
        faceId = SIMLI_FACE_DEMO;
        tok = await reqTok(faceId);
      }
      const session_token = tok.data && tok.data.session_token;
      if (!session_token)
        return json(res, 502, {
          error: "token Simli indisponible",
          detail: tok.data,
        });
      let iceServers = [];
      try {
        const ice = await simliFetch("/compose/ice", "GET");
        if (Array.isArray(ice.data)) iceServers = ice.data;
      } catch {}
      return json(res, 200, { session_token, iceServers, faceId });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  // Participation citoyenne : boîte à idées / signalement ANONYME (RGPD : zéro donnée perso).
  if (req.method === "POST" && path === "/api/participation") {
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const message = String(b.message || "")
        .trim()
        .slice(0, 2000);
      if (message.length < 4)
        return json(res, 400, { error: "Message trop court." });
      const categorie = String(b.categorie || "Idée").slice(0, 40);
      const lang = String(b.lang || "fr").slice(0, 8);
      // On ne stocke NI IP, NI nom, NI e-mail : contribution strictement anonyme.
      appendFileSync(
        PARTICIPATION_FILE,
        JSON.stringify({
          ts: new Date().toISOString(),
          categorie,
          lang,
          message,
        }) + "\n",
      );
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  // Liste des contributions citoyennes (réservé mairie / admin).
  if (req.method === "GET" && path === "/api/participation/list") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    let items = [];
    try {
      items = readFileSync(PARTICIPATION_FILE, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {}
    items.reverse(); // plus récentes d'abord
    return json(res, 200, { total: items.length, items: items.slice(0, 200) });
  }
  // L'envoi auto par e-mail est-il configuré ? (sinon le client retombe sur mailto)
  if (req.method === "GET" && path === "/api/cerfa/enabled") {
    return json(res, 200, { enabled: MAIL_OK });
  }
  // Signalement citoyen (problème de voirie, déchets…) → e-mail à la mairie + suivi.
  if (req.method === "POST" && path === "/api/signalement") {
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const categorie = String(b.categorie || "Autre").slice(0, 40);
      const description = String(b.description || "")
        .trim()
        .slice(0, 2000);
      if (description.length < 4)
        return json(res, 400, {
          ok: false,
          reason: "Description trop courte.",
        });
      const lat = Number(b.lat),
        lng = Number(b.lng);
      const hasLoc = Number.isFinite(lat) && Number.isFinite(lng);
      const mapLink = hasLoc
        ? `https://www.google.com/maps?q=${lat},${lng}`
        : "";
      const ref = "RDG-" + Date.now().toString(36).toUpperCase().slice(-6);
      const contact = String(b.contact || "")
        .trim()
        .slice(0, 120);
      // Le contact n'est stocké que si le citoyen l'a fourni (consentement, pour le suivi).
      appendFileSync(
        SIGNAL_FILE,
        JSON.stringify({
          ts: new Date().toISOString(),
          ref,
          categorie,
          description,
          lat: hasLoc ? lat : null,
          lng: hasLoc ? lng : null,
          contact: contact && EMAIL_RE.test(contact) ? contact : null,
          statut: "Nouveau",
        }) + "\n",
      );
      let mailed = false;
      if (SIGNAL_DEST && MAIL_OK) {
        try {
          const t = await getMailer();
          const attachments = [];
          if (b.photoBase64) {
            const raw = String(b.photoBase64).replace(/^data:[^,]+,/, "");
            attachments.push({
              filename: `signalement-${ref}.jpg`,
              content: Buffer.from(raw, "base64"),
              contentType: "image/jpeg",
            });
          }
          const text = `Nouveau signalement citoyen — Portail Rive-de-Gier\n\nRéférence : ${ref}\nCatégorie : ${categorie}\n\nDescription :\n${description}\n\nLocalisation : ${hasLoc ? mapLink : "non communiquée"}\n${b.contact ? `\nContact (réponse) : ${b.contact}` : ""}`;
          // Livraison : vrai service technique (mairie via Annuaire) si activé, sinon démo.
          const orgMairie = await chercherOrganisme("mairie Rive-de-Gier");
          const dest = destinataire(orgMairie, SIGNAL_DEST);
          await t.sendMail({
            from: MAIL_FROM,
            to: dest.to,
            bcc: dest.bcc,
            replyTo: b.contact || undefined,
            subject: `[Signalement · ${categorie}] ${ref}`,
            text,
            attachments,
          });
          mailed = true;
        } catch (e) {
          /* on garde la trace même si l'e-mail échoue */
        }
      }
      // Trace socle : l'Agent Voirie porte le signalement. Aucune donnée perso —
      // seuls la catégorie (libellé contrôlé) et la référence figurent dans l'audit.
      auditAjouter({
        agent: "voirie",
        outil: "signaler_probleme",
        ok: true,
        resume: `${categorie} (réf. ${ref})`,
      });
      return json(res, 200, { ok: true, ref, mailed });
    } catch (e) {
      return json(res, 500, { ok: false, reason: String(e.message || e) });
    }
  }
  if (req.method === "GET" && path === "/api/signalement/list") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    let items = [];
    try {
      items = readFileSync(SIGNAL_FILE, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {}
    items.reverse();
    return json(res, 200, { total: items.length, items: items.slice(0, 200) });
  }
  // La mairie répond à un signalement : met à jour le statut + e-mail au citoyen.
  if (req.method === "POST" && path === "/api/signalement/reply") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const ref = String(b.ref || "").trim();
      const statut = String(b.statut || "").slice(0, 30);
      const reponse = String(b.message || "")
        .trim()
        .slice(0, 3000);
      if (!ref) return json(res, 400, { ok: false, reason: "ref manquante" });
      let items = [];
      try {
        items = readFileSync(SIGNAL_FILE, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
      } catch {}
      let target = null;
      for (const it of items) {
        if (it.ref === ref) {
          if (statut) it.statut = statut;
          if (reponse) {
            it.reponse = reponse;
            it.reponseTs = new Date().toISOString();
          }
          target = it;
        }
      }
      if (!target)
        return json(res, 404, { ok: false, reason: "signalement introuvable" });
      writeFileSync(
        SIGNAL_FILE,
        items.map((x) => JSON.stringify(x)).join("\n") + "\n",
      );
      let mailed = false;
      if (target.contact && reponse && MAIL_OK) {
        try {
          const t = await getMailer();
          await t.sendMail({
            from: MAIL_FROM,
            to: target.contact,
            subject: `[Suivi · ${target.ref}] Réponse de la mairie de Rive-de-Gier`,
            text: `Bonjour,\n\nConcernant votre signalement ${target.ref} (${target.categorie}) :\n\n${reponse}\n\nStatut : ${target.statut || "—"}\n\n— Services de la Ville de Rive-de-Gier`,
          });
          mailed = true;
        } catch {}
      }
      return json(res, 200, { ok: true, mailed });
    } catch (e) {
      return json(res, 500, { ok: false, reason: String(e.message || e) });
    }
  }
  // Léa VOIT la photo : analyse Gemini Vision → catégorie + description (anti-invention).
  if (req.method === "POST" && path === "/api/vision") {
    if (!GEMINI_API_KEY)
      return json(res, 400, { error: "vision indisponible" });
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const data = String(b.imageBase64 || "").replace(/^data:[^,]+,/, "");
      if (!data) return json(res, 400, { error: "image manquante" });
      const ai = await genaiClient();
      const prompt = `Tu regardes la photo d'un signalement envoyé à la mairie de Rive-de-Gier. Décris FACTUELLEMENT le problème visible, sans rien inventer ; si la photo est floue, vide ou hors-sujet, dis-le. Choisis la catégorie la plus probable parmi EXACTEMENT : "Voirie / chaussée", "Dépôt sauvage / déchets", "Éclairage public", "Espaces verts", "Propreté", "Autre". Réponds UNIQUEMENT en JSON, sans texte autour : {"categorie":"...","description":"une phrase claire et concrète du problème"}.`;
      const r = await ai.models.generateContent({
        model: GEMINI_TEXT_MODEL,
        contents: [
          {
            role: "user",
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: b.mimeType || "image/jpeg",
                  data,
                },
              },
            ],
          },
        ],
        config: { temperature: 0.2 },
      });
      let txt = (r.text || "")
        .trim()
        .replace(/^```json\s*/i, "")
        .replace(/```$/g, "")
        .trim();
      let out = {};
      try {
        out = JSON.parse(txt);
      } catch {
        out = { description: txt };
      }
      return json(res, 200, {
        categorie: out.categorie || "",
        description: out.description || "",
      });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  // Alertes : abonnement citoyen (consentement explicite).
  if (req.method === "POST" && path === "/api/alertes/subscribe") {
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const email = String(b.email || "")
        .trim()
        .toLowerCase();
      if (!EMAIL_RE.test(email))
        return json(res, 400, { ok: false, reason: "e-mail invalide" });
      const types = Array.isArray(b.types)
        ? b.types.slice(0, 10).map((t) => String(t).slice(0, 30))
        : [];
      appendFileSync(
        ALERTES_FILE,
        JSON.stringify({ ts: new Date().toISOString(), email, types }) + "\n",
      );
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 500, { ok: false, reason: String(e.message || e) });
    }
  }
  // Désinscription (lien dans chaque e-mail) — RGPD.
  if (req.method === "GET" && path === "/api/alertes/unsubscribe") {
    const email = String(url.searchParams.get("email") || "")
      .trim()
      .toLowerCase();
    // On ne traite/affiche QUE des e-mails valides (anti-XSS reflété).
    const valide = EMAIL_RE.test(email);
    if (valide)
      appendFileSync(
        ALERTES_FILE,
        JSON.stringify({ ts: new Date().toISOString(), email, unsub: true }) +
          "\n",
      );
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(
      `<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;background:#0f1117;color:#eee;text-align:center;padding:60px"><h2>Désinscription des alertes</h2><p>${valide ? "L'adresse <b>" + escHtml(email) + "</b> ne recevra plus d'alertes de la ville." : "Adresse invalide ou manquante."}</p><p><a style="color:#d4af6c" href="/portail">← Retour au portail de Rive-de-Gier</a></p></body>`,
    );
  }
  // Nombre d'abonnés (mairie).
  if (req.method === "GET" && path === "/api/alertes/count") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    return json(res, 200, { count: lireAbonnesAlertes().length });
  }
  // Envoi d'une alerte à tous les abonnés (mairie).
  if (req.method === "POST" && path === "/api/alertes/send") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    if (!MAIL_OK)
      return json(res, 200, { ok: false, reason: "email non configuré" });
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const titre = String(b.titre || "")
        .trim()
        .slice(0, 140);
      const message = String(b.message || "")
        .trim()
        .slice(0, 4000);
      if (!titre || !message)
        return json(res, 400, { ok: false, reason: "titre et message requis" });
      const abonnes = lireAbonnesAlertes();
      if (!abonnes.length) return json(res, 200, { ok: true, count: 0 });
      const t = await getMailer();
      const base = process.env.PUBLIC_URL || "https://rivedegier.mbbssarl.ch";
      let sent = 0;
      for (const a of abonnes) {
        try {
          await t.sendMail({
            from: MAIL_FROM,
            to: a.email,
            subject: `[Alerte · Rive-de-Gier] ${titre}`,
            text: `${message}\n\n— Ville de Rive-de-Gier\n\nPour ne plus recevoir ces alertes : ${base}/api/alertes/unsubscribe?email=${encodeURIComponent(a.email)}`,
          });
          sent++;
        } catch {}
      }
      return json(res, 200, { ok: true, count: sent });
    } catch (e) {
      return json(res, 500, { ok: false, reason: String(e.message || e) });
    }
  }
  // RDV : créneaux disponibles pour une date + service.
  if (req.method === "GET" && path === "/api/rdv/slots") {
    const date = url.searchParams.get("date") || "";
    const service = url.searchParams.get("service") || "";
    return json(res, 200, { date, slots: creneauxPourDate(date, service) });
  }
  // RDV : réservation → confirmation citoyen + notification mairie.
  if (req.method === "POST" && path === "/api/rdv/book") {
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const service = String(b.service || "Accueil général").slice(0, 60);
      const date = String(b.date || "");
      const time = String(b.time || "");
      const nom = String(b.nom || "")
        .trim()
        .slice(0, 80);
      const email = String(b.email || "")
        .trim()
        .toLowerCase();
      const motif = String(b.motif || "")
        .trim()
        .slice(0, 1000);
      if (!nom || !EMAIL_RE.test(email))
        return json(res, 400, { ok: false, reason: "nom et e-mail requis" });
      const dispo = creneauxPourDate(date, service);
      if (!dispo.includes(time))
        return json(res, 409, {
          ok: false,
          reason: "créneau indisponible, choisissez-en un autre",
        });
      const ref = "RDV-" + Date.now().toString(36).toUpperCase().slice(-6);
      appendFileSync(
        RDV_FILE,
        JSON.stringify({
          ts: new Date().toISOString(),
          ref,
          service,
          date,
          time,
          nom,
          email,
          motif,
        }) + "\n",
      );
      let mailed = false;
      if (MAIL_OK) {
        try {
          const t = await getMailer();
          // confirmation au citoyen
          await t.sendMail({
            from: MAIL_FROM,
            to: email,
            subject: `[RDV ${ref}] Confirmation — Mairie de Rive-de-Gier`,
            text: `Bonjour ${nom},\n\nVotre rendez-vous est confirmé :\n\nService : ${service}\nDate : ${date} à ${time}\nLieu : Mairie de Rive-de-Gier, 2 rue de l'Hôtel de ville, 42800 Rive-de-Gier\nRéférence : ${ref}\n${motif ? `Motif : ${motif}\n` : ""}\nEn cas d'empêchement, contactez la mairie au 04 77 83 07 80.\n\n— Mairie de Rive-de-Gier`,
          });
          // notification à la mairie
          if (RDV_DEST)
            await t.sendMail({
              from: MAIL_FROM,
              to: RDV_DEST,
              replyTo: email,
              subject: `[Nouveau RDV · ${service}] ${date} ${time} — ${ref}`,
              text: `Nouveau rendez-vous pris en ligne.\n\nRéf : ${ref}\nService : ${service}\nDate : ${date} à ${time}\nUsager : ${nom} (${email})\nMotif : ${motif || "—"}`,
            });
          mailed = true;
        } catch {}
      }
      return json(res, 200, { ok: true, ref, mailed });
    } catch (e) {
      return json(res, 500, { ok: false, reason: String(e.message || e) });
    }
  }
  // RDV : liste pour la mairie.
  if (req.method === "GET" && path === "/api/rdv/list") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    const items = lireRdv()
      .filter((r) => !r.annule)
      .sort((a, b) => (a.date + a.time < b.date + b.time ? 1 : -1));
    return json(res, 200, { total: items.length, items: items.slice(0, 200) });
  }
  // Envoie la demande (PDF en pièce jointe) à l'organisme. Destination forcée serveur (démo).
  if (req.method === "POST" && path === "/api/cerfa/send") {
    if (!MAIL_OK)
      return json(res, 200, { ok: false, reason: "email non configuré" });
    try {
      const b = JSON.parse((await body(req)) || "{}");
      const subject = String(b.subject || "Demande citoyenne").slice(0, 200);
      const text = String(b.text || "").slice(0, 8000);
      const pdf = String(b.pdfBase64 || "");
      const filename = String(b.filename || "demande.pdf")
        .replace(/[^\w.-]/g, "-")
        .slice(0, 80);
      if (!pdf) return json(res, 400, { ok: false, reason: "PDF manquant" });
      // Vrai organisme compétent (Annuaire data.gouv) — affiché et stampé dans l'e-mail.
      const org = await chercherOrganisme(b.organisme || "mairie Rive-de-Gier");
      const orgLigne = org
        ? `\n\nOrganisme compétent : ${org.nom}${org.email ? ` (${org.email})` : ""}${org.tel ? ` — ${org.tel}` : ""}.`
        : "";
      // Référence de suivi citoyenne (accélère le traitement côté mairie).
      const ref = "RDG-" + Date.now().toString(36).toUpperCase().slice(-6);
      // L'agent qui porte la démarche est choisi par l'orchestrateur déterministe
      // et son action est tracée dans le socle (audit + KPIs). Aucune donnée perso
      // n'entre dans l'audit : seul le type de démarche (résumé) y figure.
      const demarche = String(b.demarche || "Demande citoyenne").slice(0, 120);
      const choix = orchestrer(demarche);
      const agentKey = getAgent("demarches") && choix.agentKey === "lea"
        ? "demarches"
        : choix.agentKey;
      // Livraison : vrai service si activé + domaine autorisé, sinon boîte démo.
      const dest = destinataire(org, CERFA_DEST);
      const t = await getMailer();
      await t.sendMail({
        from: MAIL_FROM,
        to: dest.to,
        bcc: dest.bcc,
        replyTo: b.replyTo || undefined,
        subject: `${subject} [réf. ${ref}]`,
        text: `${text + orgLigne}\n\nRéférence de suivi : ${ref}.`,
        attachments: [
          {
            filename,
            content: Buffer.from(pdf, "base64"),
            contentType: "application/pdf",
          },
        ],
      });
      auditAjouter({
        agent: agentKey,
        outil: "envoyer_demarche",
        ok: true,
        resume: `${demarche} → ${org ? org.nom : "mairie"} (réf. ${ref}, ${dest.mode})`,
      });
      return json(res, 200, { ok: true, organisme: org, ref, livraison: dest.mode });
    } catch (e) {
      return json(res, 500, { ok: false, reason: String(e.message || e) });
    }
  }
  // Recherche web pour la voix (appelée quand Léa déclenche son outil rechercher_web).
  if (req.method === "POST" && path === "/api/web-search") {
    try {
      const { requete } = JSON.parse((await body(req)) || "{}");
      if (!requete) return json(res, 400, { resultats: "Aucune requête." });
      const r = await runTool(
        "lea",
        "rechercher_web",
        { requete },
        OUTILS_AGENTS,
      );
      return json(res, 200, {
        resultats: r.ok ? r.resultat : r.reason || "Outil indisponible.",
      });
    } catch (e) {
      return json(res, 500, {
        resultats: "Erreur de recherche : " + String(e.message || e),
      });
    }
  }
  // Recherche dans les connaissances de la ville (RAG) — via le socle (tool-gate + audit).
  if (req.method === "POST" && path === "/api/ville-search") {
    try {
      const { requete } = JSON.parse((await body(req)) || "{}");
      if (!requete) return json(res, 400, { resultats: "Aucune requête." });
      const r = await runTool(
        "lea",
        "chercher_info_ville",
        { requete },
        OUTILS_AGENTS,
      );
      return json(res, 200, {
        resultats: r.ok ? r.resultat : r.reason || "Outil indisponible.",
      });
    } catch (e) {
      return json(res, 500, {
        resultats: "Erreur : " + String(e.message || e),
      });
    }
  }
  // Annuaire de l'administration : vrai service compétent (nom + e-mail).
  if (req.method === "GET" && path === "/api/organisme") {
    const q = url.searchParams.get("q") || "mairie Rive-de-Gier";
    return json(res, 200, { organisme: await chercherOrganisme(q) });
  }
  // Socle d'agents : registre + KPIs (public, lecture) et journal (admin).
  if (req.method === "GET" && path === "/api/agents") {
    return json(res, 200, { agents: AGENTS, kpis: kpisAgents() });
  }
  if (req.method === "GET" && path === "/api/agents/audit") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    return json(res, 200, { items: lireAudit().slice(0, 200) });
  }
  if (req.method === "POST" && path === "/api/guide") {
    try {
      const b = JSON.parse((await body(req)) || "{}");
      if (!b.question || !b.question.trim())
        return json(res, 400, { error: "question vide" });
      const t0 = Date.now();
      const out = await guideAsk(b);
      const refus =
        (out.sources || []).length === 0 && (out.web || []).length === 0;
      // Journalisation conforme : AUCUNE donnée perso, juste des métriques d'usage.
      logMetric({
        ts: new Date().toISOString(),
        lang: b.lang || "fr",
        intent: detectIntent(b.question),
        refus,
        web: (out.web || []).length > 0,
        ms: Date.now() - t0,
      });
      // Auto-amélioration : une question sans réponse devient une LACUNE à combler.
      if (refus) logLacune(b.question);
      return json(res, 200, out);
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "GET" && path === "/api/stats") {
    return json(res, 200, computeStats());
  }
  if (req.method === "GET" && path === "/monitoring") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(pages.monitoring);
  }
  // --- Auto-amélioration & mémoire Obsidian (admin) ---
  if (req.method === "GET" && path === "/api/suggestions") {
    return json(res, 200, { drafts: listDrafts() });
  }
  if (req.method === "POST" && path === "/api/self-improve") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    try {
      return json(res, 200, await autoImprove());
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "POST" && path === "/api/validate-suggestion") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    try {
      const { file } = JSON.parse((await body(req)) || "{}");
      return json(res, 200, await validateDraft(file));
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "POST" && path === "/api/reject-suggestion") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    try {
      const { file } = JSON.parse((await body(req)) || "{}");
      return json(res, 200, rejectDraft(file));
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "POST" && path === "/api/reindex") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    try {
      return json(res, 200, await reindexFromVault());
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  if (req.method === "POST" && path === "/api/chat") {
    try {
      const { question } = JSON.parse((await body(req)) || "{}");
      if (!question || !question.trim())
        return json(res, 400, { error: "question vide" });
      const t0 = Date.now();
      const out = await ask(question.trim());
      out.ms = Date.now() - t0;
      // journalisation (pour l'analyse de patterns)
      appendFileSync(
        LOG_FILE,
        JSON.stringify({
          ts: new Date().toISOString(),
          question: question.trim(),
          confidence: out.confidence,
          escalate: out.escalate,
          answered: out.answered,
        }) + "\n",
      );
      return json(res, 200, out);
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  // --- back-office (protégé par token) ---
  if (req.method === "GET" && path === "/api/patterns") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    try {
      return json(res, 200, await analysePatterns());
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === "POST" && path === "/api/admin/knowledge") {
    if (!isAdmin(req, url)) return json(res, 401, { error: "non autorisé" });
    try {
      const { title, text } = JSON.parse((await body(req)) || "{}");
      if (!title || !text)
        return json(res, 400, { error: "titre et texte requis" });
      return json(res, 200, await addKnowledge(title.trim(), text.trim()));
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  res.writeHead(404);
  res.end("not found");
}).listen(PORT, () => {
  console.log(
    `\n🟢 ONI démo — http://localhost:${PORT}  ·  back-office : /admin`,
  );
  console.log(
    `   ${baseStore.length} fiches base + ${addedStore.length} ajoutées · modèle ${CHAT_MODEL} · 100 % local (Ollama)\n`,
  );
});
