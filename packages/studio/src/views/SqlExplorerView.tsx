import { useEffect, useState } from "react";
import type { ViewProps } from "../App";
import { api, ApiError } from "../api";

type Tables = Awaited<ReturnType<typeof api.tables>>;
type Result = Awaited<ReturnType<typeof api.sql>>;
const panel = "min-w-0 rounded-xl border border-white/10 bg-[#15181b] p-4";
const field = "mt-2 w-full rounded-lg border border-white/15 bg-zinc-950 p-3 font-mono text-sm focus:border-emerald-300";

function Schema({ select }: { select: (name: string) => void }) {
  const [tables, setTables] = useState<Tables>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api.tables().then(data => {
      if (active) setTables(data);
    }).catch(err => {
      if (active) setError(err instanceof ApiError ? err.message : "Could not load tables.");
    });
    return () => { active = false; };
  }, []);
  return (
    <aside className={panel + " max-h-[65vh] overflow-auto"}>
      <h2 className="mb-3 font-semibold">Tables <span className="ml-2 text-zinc-400">{tables?.length}</span></h2>
      {error || (!tables ? "Loading tables…" : !tables.length && "No tables found.")}
      {tables?.map(table => (
        <details key={table.name} className="border-t border-white/10 py-3 font-mono text-xs">
          <summary className="cursor-pointer break-all text-sm text-emerald-300">{table.name}</summary>
          {table.columns.map(column => (
            <div key={column.name} className="mt-3 flex flex-wrap justify-between gap-1 break-all">
              <span>{column.name} {["hlc", "device_id", "deleted_at"].includes(column.name) &&
                <span className="rounded bg-violet-400/15 px-1 text-violet-300">sync</span>}</span>
              <span className="text-zinc-400">{column.type} {column.pk ? "PK" : column.notnull ? "NOT NULL" : ""}</span>
            </div>
          ))}
          <button onClick={() => select(table.name)} className="mt-4 cursor-pointer text-emerald-300 hover:underline">Load SELECT query</button>
        </details>
      ))}
    </aside>
  );
}

function Results({ result, elapsed }: { result: Result; elapsed: number }) {
  const [json, setJson] = useState(false);
  const columns = [...new Set(result.rows.flatMap(row => Object.keys(row)))];
  return (
    <section className={panel}>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h2 className="font-semibold">Results</h2>
        <span className="mr-auto text-xs text-zinc-400">
          {result.rows.length} rows · {elapsed.toFixed(1)} ms
          {result.changes !== undefined && ` · ${result.changes} changes`}
        </span>
        {["Table", "JSON"].map(mode => (
          <button key={mode} aria-pressed={json === (mode === "JSON")} onClick={() => setJson(mode === "JSON")}
            className="cursor-pointer rounded px-2 py-1 text-zinc-400 aria-pressed:bg-white/10 aria-pressed:text-white">{mode}</button>
        ))}
      </div>
      <div role="region" aria-label="Query results" tabIndex={0} className="max-h-96 overflow-auto font-mono text-xs">
        {json ? <pre>{JSON.stringify(result.rows, null, 2)}</pre> : !result.rows.length ? "No rows returned." :
          <table className="w-full text-left whitespace-nowrap">
            <thead className="sticky top-0 bg-zinc-800"><tr>{columns.map(c => <th className="p-3" key={c}>{c}</th>)}</tr></thead>
            <tbody>{result.rows.map((row, index) => (
              <tr className="border-b border-white/10" key={index}>
                {columns.map(c => <td key={c} className="p-3">{typeof row[c] === "string" ? row[c] : JSON.stringify(row[c])}</td>)}
              </tr>
            ))}</tbody>
          </table>}
      </div>
    </section>
  );
}

export default function SqlExplorerView({ allowWrite }: ViewProps) {
  const [sql, setSql] = useState("SELECT * FROM sqlite_schema LIMIT 50");
  const [params, setParams] = useState("[]");
  const [result, setResult] = useState<Result>();
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // The server enforces permissions. This guard only guides the editor.
  const blocked = !allowWrite && !/^select\b/i.test(sql.trim());
  async function run() {
    if (blocked || busy || !sql.trim()) return;
    setError("");
    setResult(undefined);
    let values;
    try {
      values = JSON.parse(params || "[]");
      if (!Array.isArray(values) || values.some(v => v !== null && typeof v !== "string" && !Number.isFinite(v))) {
        throw new Error();
      }
    } catch {
      setError("Use a JSON array of strings, numbers or null.");
      return;
    }
    setBusy(true);
    const start = performance.now();
    try {
      setResult(await api.sql(sql, values));
      setElapsed(performance.now() - start);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 403 && !allowWrite
        ? "Query denied. Read-only mode permits SELECT queries only."
        : err instanceof ApiError ? err.message : "Query failed. Check the SQL and parameters.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid items-start gap-5 xl:grid-cols-[270px_minmax(0,1fr)]">
      <Schema select={name => {
        setSql(`SELECT * FROM "${name.replaceAll('"', '""')}" LIMIT 50`);
        setParams("[]");
        setResult(undefined);
        setError("");
      }} />
      <div className="min-w-0 space-y-5">
        <section className={panel + " space-y-4"}>
          <label className="block font-semibold">SQL editor
            <textarea className={field} rows={5} spellCheck={false} value={sql} onChange={e => setSql(e.target.value)} />
          </label>
          <label className="block">Parameters · JSON array
            <input className={field} value={params} onChange={e => setParams(e.target.value)} />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className={allowWrite ? "text-amber-300" : "text-zinc-400"}>{allowWrite ? "Writes enabled · --allow-write" : "Read-only · SELECT only"}</span>
            <button disabled={blocked || busy || !sql.trim()} onClick={run}
              className="cursor-pointer rounded-lg bg-emerald-300 px-4 py-2 font-semibold text-zinc-950 disabled:opacity-40">
              {busy ? "Running…" : "Run query"}
            </button>
          </div>
          {error && <p role="alert" className="text-amber-300">{error}</p>}
        </section>
        {result && <Results result={result} elapsed={elapsed} />}
      </div>
    </div>
  );
}
