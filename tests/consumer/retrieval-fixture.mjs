import { queries, version } from "./retrieval-labels.mjs";

export const size = 10000;
export const rrf = { k: 17, vectorWeight: 0.65, ftsWeight: 0.35 };
const topics = new Map(queries.map(([text, topic]) => [text, topic]));
function item(label, content, topic, source = "mail", tags = ["travel"], extra = {}) {
  for (const part of content.split("|")) topics.set(part, topic);
  return { content, source, tags, metadata: { label }, ...extra };
}
export const replacement = item("hotel", "Lisbon booking cancelled", 7);
export const corpus = [
  item("flight", "Singapore departure at 8 PM Friday|Singapore boarding pass", 1, "calendar", ["travel", "confirmed"]),
  item("hotel", "Singapore hotel checkin Friday", 5),
  item("domestic", "Friday departure at 8 PM for Denver", 6),
  item("advice", "Travelling abroad insurance tips", 5),
  item("tokyo", "東京 駅 新幹線", 2),
  item("cafe", "Café réservation Lyon", 3),
  item("parcel", "Parcel ZX-4829 arrives tomorrow", 4, "post", ["delivery"]),
  item("locker", "Shipment pickup locker", 4, "post", ["delivery"]),
  item("similar", "Parcel ZX-4828 delivered", 6),
  item("private", "Singapore Friday Singapore", 1, "calendar", ["travel"], { namespace: "private" }),
  item("expired", "Singapore Friday Friday", 1, "calendar", ["travel"], { expiresAt: 1 }),
];
for (let i = corpus.length; i < size; i++) {
  corpus.push(item("note" + i, "Inventory shelf " + i, 8 + i % 8, "archive", ["stock"]));
}

// Seeded sign patterns with equal norms make ties exact on every CPU.
// Space 32 also places the hotel near the departure query.
export function embedding(dimensions) {
  const codes = new Map();
  let seed = 58;
  for (let topic = 1; topic <= 15; topic++) {
    const vector = Array.from({ length: dimensions }, () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return seed >>> 31 ? 1 : -1;
    });
    codes.set(topic, vector);
  }
  if (dimensions === 32) {
    const hotel = [...codes.get(1)];
    hotel[0] *= -1;
    codes.set(5, hotel);
  }
  const vector = text => codes.get(topics.get(text) ?? 15);
  return { modelId: version + "-" + dimensions, dimensions, async embed(texts) { return texts.map(vector); }, vector };
}

const words = text => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// FTS5 computes document frequencies and mean length over the entire index,
// including filtered namespaces and expired rows. Deleted chunks leave the index.
export function reference(rows, model, format) {
  const documents = rows.map(row => ({ ...row, tokens: words(row.content), vector: model?.vector(row.content) }));
  const average = documents.reduce((sum, d) => sum + d.tokens.length, 0) / documents.length;
  const frequencies = new Map();
  for (const d of documents) {
    for (const word of new Set(d.tokens)) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
  }
  const bm25 = (d, terms) => terms.reduce((sum, term) => {
    const count = d.tokens.filter(t => t === term).length;
    if (!count) return sum;
    const df = frequencies.get(term);
    const idf = Math.log((documents.length - df + 0.5) / (df + 0.5));
    return sum - (idf > 0 ? idf : 1e-6) * 2.2 * count / (count + 1.2 * (0.25 + 0.75 * d.tokens.length / average));
  }, 0);

  // For unit signs cosine distance is twice the fraction of disagreeing
  // coordinates. Int8 L2 uses the rounded component magnitude.
  function distance(a, b) {
    const flips = a.reduce((n, value, i) => n + Number(value !== b[i]), 0);
    if (format === "binary") return flips;
    if (format === "float32") return 2 * flips / a.length;
    return 2 * Math.round(127 / Math.sqrt(a.length)) * Math.sqrt(flips);
  }
  return (query, { namespace = "default", filter = {}, vectorOnly, k, dedupeByParent = true }) => {
    const terms = words(query);
    const eligible = documents.filter(({ parent: p }) =>
      (p.namespace ?? "default") === namespace && !p.expiresAt &&
      (filter.source === undefined || p.source === filter.source) &&
      (filter.tags ?? []).every(tag => p.tags.includes(tag)) &&
      p.createdAt > (filter.createdAfter ?? -Infinity) && p.createdAt < (filter.createdBefore ?? Infinity));
    const candidates = new Map();
    function rank(name, metric, values, weight) {
      values.sort((a, b) => a.value - b.value || a.d.order - b.d.order);
      values.slice(0, Math.max(40, k * 4)).forEach(({ d, value }, i) => {
        const hit = candidates.get(d) ?? { d, score: 0, vectorScore: null, ftsScore: null };
        hit[name] = { rank: i + 1, [metric]: value };
        hit.score += weight / (rrf.k + i + 1);
        candidates.set(d, hit);
      });
    }
    if (model) {
      const q = model.vector(query);
      rank("vectorScore", "distance", eligible.map(d => ({ d, value: distance(d.vector, q) })), rrf.vectorWeight);
    }
    if (!vectorOnly) {
      rank("ftsScore", "bm25", eligible.map(d => ({ d, value: bm25(d, terms) })).filter(x => x.value < 0), rrf.ftsWeight);
    }
    const seen = new Set();
    return [...candidates.values()].sort((a, b) => b.score - a.score || a.d.order - b.d.order)
      .filter(({ d }) => !dedupeByParent || (!seen.has(d.parent.id) && seen.add(d.parent.id))).slice(0, k);
  };
}
