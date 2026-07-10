// ONI — bibliothèque partagée (embeddings + similarité). 100 % local via Ollama.
export const OLLAMA = process.env.OLLAMA_URL || "http://localhost:11434";
export const EMBED_MODEL = process.env.EMBED_MODEL || "nomic-embed-text";
export const CHAT_MODEL = process.env.CHAT_MODEL || "mistral";

export const KEEP_ALIVE = process.env.OLLAMA_KEEP_ALIVE || "30m"; // garde les modèles chauds en mémoire

export async function embed(text) {
  const r = await fetch(`${OLLAMA}/api/embeddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: EMBED_MODEL,
      prompt: text,
      keep_alive: KEEP_ALIVE,
    }),
  });
  if (!r.ok)
    throw new Error(`Ollama embeddings ${r.status}: ${await r.text()}`);
  const j = await r.json();
  return j.embedding;
}

export function cosine(a, b) {
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-8);
}

// Récupère les K chunks les plus proches d'une question.
export function topK(queryEmbedding, store, k = 4) {
  return store
    .map((c) => ({ ...c, score: cosine(queryEmbedding, c.embedding) }))
    .sort((x, y) => y.score - x.score)
    .slice(0, k);
}
