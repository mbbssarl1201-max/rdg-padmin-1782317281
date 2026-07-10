// ONI — ingestion : lit les sources, découpe en chunks, calcule les embeddings, écrit store.json.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { embed, EMBED_MODEL } from "./lib.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(__dirname, "sources");

function loadChunks() {
  const chunks = [];
  for (const file of readdirSync(SRC_DIR).filter((f) => f.endsWith(".md"))) {
    const raw = readFileSync(join(SRC_DIR, file), "utf8");
    for (const block of raw.split(/\n---\n/)) {
      // on retire les lignes de commentaire (#) en tête de fichier
      const text = block
        .split("\n")
        .filter(
          (l) =>
            !l.trim().startsWith("# Source") &&
            !l.trim().startsWith("# Base") &&
            !l.trim().startsWith("# Chaque"),
        )
        .join("\n")
        .trim();
      if (text.length < 20) continue;
      // titre = première ligne ## sinon début du texte
      const titleMatch = text.match(/^##\s*(.+)$/m);
      const title = titleMatch ? titleMatch[1].trim() : text.slice(0, 60);
      chunks.push({ source: `rivedegier.fr · ${title}`, text });
    }
  }
  return chunks;
}

const chunks = loadChunks();
console.log(`Modèle d'embeddings : ${EMBED_MODEL}`);
console.log(`${chunks.length} chunks à indexer...`);

const store = [];
for (let i = 0; i < chunks.length; i++) {
  const c = chunks[i];
  const embedding = await embed(c.text);
  store.push({ ...c, embedding });
  process.stdout.write(
    `  [${i + 1}/${chunks.length}] ${c.source.slice(0, 50)}\n`,
  );
}

writeFileSync(join(__dirname, "store.json"), JSON.stringify(store));
console.log(
  `\n✅ store.json écrit (${store.length} vecteurs, dim ${store[0].embedding.length}).`,
);
