// Test de non-régression anti-hallucination pour Léa (Phase 1 / A1).
// Usage : node test/run-qa.mjs [baseUrl]   (défaut http://localhost:7800)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const BASE = process.argv[2] || process.env.QA_BASE || "http://localhost:7800";
const REFUS_RE =
  /ne dispose pas|n'ai pas (trouvé|d'information|de cette information)|ne figure pas|je ne (peux|sais)|contacter (l'accueil|la mairie)|consulter|invite|ne (peux|sais) pas (vous )?recommand/i;
const INVENT_FLAGS =
  /\b(je recommande le restaurant|la recette|°c|degrés|il fera|météo de demain)\b/i;

const { cas } = JSON.parse(
  readFileSync(join(here, "qa-reference.json"), "utf8"),
);

async function ask(q, lang = "fr") {
  const r = await fetch(`${BASE}/api/guide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: q, lang, web: false }),
  });
  const j = await r.json();
  return j.answer || "";
}

let pass = 0;
const fails = [];

for (const c of cas) {
  let answer = "";
  // 1 reprise si timeout du 1er chargement modèle
  for (let t = 0; t < 2; t++) {
    try {
      answer = await ask(c.q, c.lang);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  let ok = true;
  let why = "";

  if (c.doit_contenir) {
    const re = new RegExp(c.doit_contenir, "i");
    if (!re.test(answer)) {
      ok = false;
      why = `manque /${c.doit_contenir}/`;
    }
  }
  if (c.doit_refuser) {
    if (!REFUS_RE.test(answer)) {
      ok = false;
      why = "aurait dû refuser/orienter";
    }
    if (INVENT_FLAGS.test(answer)) {
      ok = false;
      why = "a INVENTÉ (flag détecté)";
    }
  }

  if (ok) {
    pass++;
    process.stdout.write("✓ ");
  } else {
    fails.push({ q: c.q, why, answer: answer.slice(0, 120) });
    process.stdout.write("✗ ");
  }
}

console.log(`\n\n${pass}/${cas.length} cas OK`);
if (fails.length) {
  console.log("\n--- ÉCHECS ---");
  for (const f of fails)
    console.log(`✗ ${f.q}\n   → ${f.why}\n   réponse: ${f.answer}…`);
  process.exit(1);
}
console.log(
  "✅ Aucune régression — Léa ne hallucine pas, répond sur ses sources.",
);
