import { useEffect, useRef, useState } from "react";
import { api, ApiError, type AuditEntry } from "../api";

type Sessions = Awaited<ReturnType<typeof api.sessions>>;
type Steps = Awaited<ReturnType<typeof api.checkpoints>>;
const panel = "min-w-0 rounded-xl border border-white/10 bg-[#15181b] p-5";
const control = "rounded-lg border border-white/15 bg-zinc-950 px-3 py-2";
const date = (value: number) => new Date(value).toLocaleString();

function stateOf(step: Steps[number]) {
  const json = step.stateJson ?? step.state_json;
  if (json === undefined) return step.state;
  try { return JSON.parse(json); } catch { return json; }
}

function format(value: unknown) {
  const text = JSON.stringify(value, null, 2) ?? "undefined";
  return text.length > 100000 ? text.slice(0, 100000) + "… (truncated)" : text;
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : { "$": value };
}

function State({ steps, index, navigate }: { steps: Steps; index: number; navigate: (id: string) => void }) {
  const step = steps[index];
  const parent = step.parentCpId ?? step.parent_cp_id;
  const state = stateOf(step);
  const current = fields(state);
  const previous = index ? fields(stateOf(steps[index - 1])) : {};
  const changed = index ? [...new Set([...Object.keys(previous), ...Object.keys(current)])]
    .filter(key => JSON.stringify(previous[key]) !== JSON.stringify(current[key])) : [];
  return (
    <div className="min-w-0 space-y-3">
      <h3 className="font-mono break-all">{step.id}</h3>
      {parent && <button className="cursor-pointer rounded bg-violet-400/15 px-2 py-1 text-xs break-all text-violet-300"
        onClick={() => navigate(parent)}>
        Parent · {parent}
      </button>}
      {index > 0 && <details>
        <summary className="cursor-pointer text-emerald-300">{changed.length} changed {changed.length === 1 ? "field" : "fields"} since previous step</summary>
        <div className="max-h-60 overflow-auto font-mono text-xs">
          {changed.map(key => <div key={key} className="mt-2">
            <strong>{key}</strong>
            {Object.hasOwn(previous, key) && <pre className="text-rose-300">− {format(previous[key])}</pre>}
            {Object.hasOwn(current, key) && <pre className="text-emerald-300">+ {format(current[key])}</pre>}
          </div>)}
        </div>
      </details>}
      <pre className="max-h-80 overflow-auto rounded-lg bg-zinc-950 p-4 text-xs">{format(state)}</pre>
    </div>
  );
}

type TimelineProps = {
  session: string;
  sessions: Sessions;
  initial?: string;
  jump: (session: string, id: string) => void;
};

function Timeline({ session, sessions, initial, jump }: TimelineProps) {
  const [steps, setSteps] = useState<Steps>();
  const [index, setIndex] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api.checkpoints(session).then(data => {
      if (active) {
        setSteps(data);
        setIndex(Math.max(0, data.findIndex(step => step.id === initial)));
      }
    }).catch(err => {
      if (active) setError(err instanceof ApiError ? err.message : "Could not load checkpoints.");
    });
    return () => { active = false; };
  }, [session, initial]);
  const [message, setMessage] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  async function navigate(id: string) {
    const local = steps?.findIndex(step => step.id === id) ?? -1;
    if (local >= 0) {
      setIndex(local);
      return;
    }
    // The checkpoint API is scoped to a session. Only look up forks on demand.
    setMessage("Finding parent…");
    try {
      for (const other of sessions) {
        if (other.id === session || !other.checkpointCount) continue;
        const candidates = await api.checkpoints(other.id);
        if (!mounted.current) return;
        if (candidates.some(step => step.id === id)) {
          jump(other.id, id);
          return;
        }
      }
      setMessage("Parent checkpoint unavailable.");
    } catch {
      setMessage("Could not load parent checkpoint.");
    }
  }
  if (!steps?.length) return <p>{error || (steps ? "No checkpoints." : "Loading checkpoints…")}</p>;
  return (
    <div className="grid min-w-0 gap-4 md:grid-cols-[170px_minmax(0,1fr)]">
      <div className="max-h-80 overflow-auto">
        {steps.map((step, i) => <button key={step.id} id={"step-" + step.id}
          aria-pressed={index === i} onClick={() => setIndex(i)}
          className="block w-full cursor-pointer rounded-lg p-3 text-left aria-pressed:bg-emerald-300/10 aria-pressed:text-emerald-300">
          Step {step.step ?? i + 1}
          <span className="block text-xs text-zinc-400">{date(step.created_at)}</span>
        </button>)}
      </div>
      <div className="min-w-0">
        {message && <p role="status">{message}</p>}
        <State steps={steps} index={index} navigate={navigate} />
      </div>
    </div>
  );
}

function SessionsPanel() {
  const [sessions, setSessions] = useState<Sessions>();
  const [selected, setSelected] = useState<{ session: string; id?: string }>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api.sessions().then(data => {
      if (active) setSessions(data);
    }).catch(err => {
      if (active) setError(err instanceof ApiError ? err.message : "Could not load sessions.");
    });
    return () => { active = false; };
  }, []);
  const session = selected?.session || sessions?.[0]?.id;
  return (
    <section className={panel}>
      <h2 className="mb-4 text-base font-semibold">Sessions & checkpoints</h2>
      <div className="grid gap-5 xl:grid-cols-[230px_minmax(0,1fr)]">
        <div className="max-h-80 overflow-auto">
          {error || (!sessions ? "Loading sessions…" : !sessions.length && "No sessions yet.")}
          {sessions?.map(s => <button key={s.id} onClick={() => setSelected({ session: s.id })} aria-pressed={session === s.id}
            className="block w-full cursor-pointer rounded-lg p-3 text-left aria-pressed:bg-white/5 aria-pressed:text-emerald-300">
            <span className="font-mono break-all">{s.id}</span>
            <span className="mt-1 block text-xs text-zinc-400">{s.checkpointCount} checkpoints · {date(s.updatedAt)}</span>
          </button>)}
        </div>
        {session && sessions && <Timeline key={session} session={session} sessions={sessions}
          initial={selected?.id} jump={(session, id) => setSelected({ session, id })} />}
      </div>
    </section>
  );
}

function Audit() {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [namespace, setNamespace] = useState("");
  const [operation, setOperation] = useState("");
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState("Connecting");
  const cursor = useRef<{ id: number; eventId: string } | undefined>(undefined);
  useEffect(() => {
    if (paused) return;
    let active = true;
    setStatus("Connecting");
    const close = api.auditStream((entry, eventId) => {
      if (!active || !Number.isSafeInteger(entry?.id) || entry.id <= (cursor.current?.id ?? -1)) return;
      cursor.current = { id: entry.id, eventId };
      setEntries(rows => [entry, ...rows.slice(0, 499)]);
      setStatus("Live");
    }, message => { if (active) setStatus(message); }, cursor.current?.eventId, () => {
      if (active) setStatus("Live");
    }, () => {
      if (!active) return;
      // Vault replaced: forget the old high-water mark and entries from the previous vault.
      cursor.current = undefined;
      setEntries([]);
    });
    return () => {
      active = false;
      close();
    };
  }, [paused]);
  const visible = entries.filter(entry => (!namespace || entry.namespace?.includes(namespace)) &&
    entry.operation.includes(operation));
  return (
    <section className={panel}>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h2 className="text-base font-semibold">Audit stream</h2>
        <span role="status" className="mr-auto text-xs text-emerald-300">{paused ? "Paused" : status}</span>
        <button className={control + " cursor-pointer"} onClick={() => setPaused(!paused)}>{paused ? "Resume" : "Pause"}</button>
      </div>
      <div className="mb-4 grid gap-3 sm:grid-cols-2">
        <input className={control} aria-label="Filter namespace" placeholder="Filter namespace" value={namespace} onChange={e => setNamespace(e.target.value)} />
        <input className={control} aria-label="Filter operation" placeholder="Filter operation" value={operation} onChange={e => setOperation(e.target.value)} />
      </div>
      <div className="max-h-96 overflow-auto font-mono text-xs">
        {!visible.length && (entries.length ? "No matching events." : "No events yet.")}
        {visible.map(entry => <details key={entry.id} className="border-t border-white/10 py-3">
          <summary className="cursor-pointer break-all">
            <span className="text-zinc-400">{date(entry.created_at)}</span> · {entry.namespace ?? "Global"} · {entry.operation}
          </summary>
          <pre className="mt-2 overflow-auto">{format(entry)}</pre>
        </details>)}
      </div>
    </section>
  );
}

export default function SessionsAuditView() {
  return <div className="space-y-5"><SessionsPanel /><Audit /></div>;
}
