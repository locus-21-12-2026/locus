import { useEffect, useState } from "react";
import type { ViewProps } from "../App";
import { api, ApiError } from "../api";

type Hit = Awaited<ReturnType<typeof api.search>>[number];
const panel = "rounded-xl border border-white/10 bg-[#15181b] p-5";
const field = "mt-2 block w-full rounded-lg border border-white/15 bg-zinc-950 p-2.5 text-zinc-100 focus:border-emerald-300";
const tuning = [
  ["k", "Results (k)", 10, 1],
  ["r0", "RRF offset (r0)", 60, 1],
  ["w_vec", "Vector weight", 0.6, 0.01],
  ["w_fts", "FTS5 weight", 0.4, 0.01],
] as const;

function Parent({ id }: { id: string }) {
  const [memory, setMemory] = useState<Awaited<ReturnType<typeof api.memory>>>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  async function load() {
    if (loading || memory) return;
    setLoading(true);
    setError("");
    try {
      setMemory(await api.memory(id));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load parent memory.");
    } finally {
      setLoading(false);
    }
  }
  return (
    <details onToggle={e => { if (e.currentTarget.open) void load(); }}>
      <summary className="cursor-pointer text-emerald-300">Inspect parent memory</summary>
      {loading && <p>Loading memory…</p>}
      {error && <p role="alert">{error}</p>}
      {memory && <pre className="mt-3 max-h-80 overflow-auto rounded-lg bg-black/30 p-4 text-xs break-all whitespace-pre-wrap">{JSON.stringify(memory, null, 2)}</pre>}
    </details>
  );
}

function Match({ hit }: { hit: Hit }) {
  return (
    <article className={panel + " space-y-4"}>
      <header className="flex flex-wrap items-center gap-3 font-mono text-xs">
        <span className="text-emerald-300">{hit.namespace}</span>
        <span className="mr-auto break-all text-zinc-400">{hit.id}</span>
        {hit.vectorScore === null && <span className="text-amber-300">FTS5 only</span>}
        <strong>Final score {hit.score}</strong>
      </header>
      {!hit.chunks.length && <p className="break-words">{hit.content}</p>}
      {hit.chunks.map(chunk => (
        <section key={chunk.id} className="space-y-3">
          <p className="break-words whitespace-pre-wrap">{chunk.content}</p>
          <dl className="grid gap-2 rounded-lg bg-black/25 p-3 font-mono text-xs sm:grid-cols-3">
            <div><dt className="mb-1 text-zinc-400">FTS5 rank / BM25</dt>
              <dd>{chunk.ftsRank ?? "—"} / {chunk.bm25 ?? hit.ftsScore ?? "—"}</dd></div>
            <div><dt className="mb-1 text-zinc-400">Vector rank / distance</dt>
              <dd>{hit.vectorScore === null ? "—" : chunk.vectorRank ?? "—"} / {hit.vectorScore === null ? "—" : chunk.distance ?? "—"}</dd></div>
            <div><dt className="mb-1 text-zinc-400">{hit.vectorScore === null ? "Chunk score" : "Fused RRF score"}</dt>
              <dd className="text-emerald-300">{chunk.score}</dd></div>
          </dl>
        </section>
      ))}
      <Parent id={hit.id} />
    </article>
  );
}

function options(form: HTMLFormElement) {
  const data = new FormData(form);
  const read = (key: string) => String(data.get(key) ?? "").trim();
  const tags = read("tags").split(",").map(tag => tag.trim()).filter(Boolean);
  return {
    query: read("query"), namespace: read("namespace") || undefined,
    tags: tags.length ? tags : undefined, source: read("source") || undefined,
    hybrid: read("mode") === "hybrid", vectorOnly: read("mode") === "vectorOnly",
    dedupeByParent: data.has("dedupe"), k: Number(read("k")), r0: Number(read("r0")),
    w_vec: Number(read("w_vec")), w_fts: Number(read("w_fts")),
  };
}

export default function SearchPlaygroundView({ overview }: ViewProps) {
  const [request, setRequest] = useState<ReturnType<typeof options>>();
  const [hits, setHits] = useState<Hit[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!request?.query) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const results = await api.search(request, controller.signal);
        if (!controller.signal.aborted) setHits(results);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof ApiError ? err.message : "Search failed. Check the query and embedding configuration.");
      }
    }, 350);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request]);

  function update(form: HTMLFormElement) {
    setHits(undefined);
    setError("");
    if (!form.checkValidity()) {
      setRequest(undefined);
      setError("Check the numeric controls for missing or invalid values.");
      return;
    }
    setRequest(options(form));
  }
  return (
    <div className="space-y-5">
      <form className={panel + " grid gap-4 text-zinc-300 sm:grid-cols-2 xl:grid-cols-4"}
        onChange={e => update(e.currentTarget)} onSubmit={e => { e.preventDefault(); update(e.currentTarget); }}>
        <label className="sm:col-span-2">Live query
          <input className={field} type="search" name="query" placeholder="Search memories…" autoComplete="off" />
        </label>
        <label>Namespace
          <select name="namespace" className={field}>
            <option value="">All namespaces</option>
            {overview?.namespaces.map(ns => <option key={ns.name}>{ns.name}</option>)}
          </select>
        </label>
        <label>Mode
          <select name="mode" className={field}>
            <option value="hybrid">Hybrid</option><option value="vectorOnly">Vector only</option>
            <option value="fts">FTS5 only</option>
          </select>
        </label>
        <label className="sm:col-span-2">Tags
          <input className={field} name="tags" placeholder="Comma-separated tags" />
        </label>
        <label className="sm:col-span-2">Source
          <input className={field} name="source" placeholder="Any source" />
        </label>
        {tuning.map(([key, label, initial, step]) => (
          <label key={key}>{label}
            <input className={field} required type="number" name={key} defaultValue={initial} min={step === 1 ? 1 : 0} step={step} />
          </label>
        ))}
        <label className="flex items-center gap-2 sm:col-span-2">
          <input className="accent-emerald-300" name="dedupe" type="checkbox" defaultChecked />Group by parent memory
        </label>
      </form>
      <p role="status" className={error ? "text-amber-300" : "text-zinc-400"}>
        {error || (!request?.query ? "Enter a query to search as you type." : !hits ? "Searching…" :
          hits.length ? `${hits.length} ${hits.length === 1 ? "result" : "results"}` : "No matching memories.")}
      </p>
      {hits?.map((hit, index) => <Match key={hit.id + ":" + index} hit={hit} />)}
    </div>
  );
}
