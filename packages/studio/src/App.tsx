import BlobExplorerView from "./views/BlobExplorerView";
import SessionsAuditView from "./views/SessionsAuditView";
import SqlExplorerView from "./views/SqlExplorerView";
import SearchPlaygroundView from "./views/SearchPlaygroundView";
import { useEffect, useState, type ComponentType } from "react";
import { api, ApiError, type Overview } from "./api";
import OverviewView from "./views/OverviewView";

export interface ViewProps {
  overview?: Overview;
  allowWrite: boolean;
  error?: string;
  refresh: () => void;
}

const views: { id: string; label: string; icon: string; render?: ComponentType<ViewProps> }[] = [
  { id: "overview", label: "Overview", icon: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z", render: OverviewView },
  { id: "sql", render: SqlExplorerView, label: "Table & SQL", icon: "M3 4h18v16H3z M3 9h18 M3 14h18 M10 9v11" },
  { id: "search", render: SearchPlaygroundView, label: "Search Playground", icon: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6" },
  { id: "blobs", render: BlobExplorerView, label: "Blobs", icon: "M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10 M8 5l9 5" },
  { id: "sessions", render: SessionsAuditView, label: "Sessions & Audit", icon: "M3 12a9 9 0 1 0 2-6L3 8 M3 3v5h5 M12 7v5l4 2" },
];

function useOverview() {
  const [overview, setOverview] = useState<Overview>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function load() {
      setLoading(true);
      try {
        const data = await api.overview(AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]));
        if (controller.signal.aborted) return;
        setOverview(data);
        setError(undefined);
      } catch (err) {
        if (controller.signal.aborted) return;
        setOverview(undefined);
        setError(err instanceof ApiError ? err.message : "Check that locus dev is running and serving the overview API.");
        if (err instanceof ApiError && [401, 403].includes(err.status)) return;
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
      timer = window.setTimeout(load, 10000);
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [revision]);
  return { overview, error, loading, refresh: () => setRevision(n => n + 1), allowWrite: overview?.allowWrite === true };
}

export default function App() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const sync = () => setHash(location.hash);
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  const current = views.find(view => "#" + view.id === hash) ?? views[0];
  const View = current.render;
  const state = useOverview();
  const { overview, error, loading, refresh } = state;
  return (
    <div className="min-h-screen bg-[#0c0e10] text-sm text-zinc-100 lg:grid lg:grid-cols-[232px_minmax(0,1fr)]">
      <aside className="flex flex-col border-b border-white/10 bg-[#111315] px-4 lg:border-r lg:border-b-0">
        <div className="flex h-17 items-center gap-3 px-2 text-lg font-semibold tracking-tight">
          <svg aria-hidden="true" viewBox="0 0 32 32" width="30" fill="none" stroke="#65edbd" strokeWidth="2.5" strokeLinejoin="round">
            <path d="M16 3 30 11 16 19 2 11Z M2 16l14 8 14-8 M2 21l14 8 14-8" />
          </svg>
          Locus Studio
        </div>
        <p className="mt-8 mb-3 hidden px-3 font-mono text-xs tracking-widest text-zinc-400 lg:block">WORKSPACE</p>
        <nav className="flex gap-1 overflow-x-auto pb-3 lg:flex-col" aria-label="Workspace">
          {views.map(view => (
            <a key={view.id} href={"#" + view.id} aria-current={view === current ? "page" : undefined}
              className="flex items-center gap-3 rounded-lg px-3 py-3 whitespace-nowrap text-zinc-300 hover:bg-white/5 aria-current:bg-emerald-400/10 aria-current:text-emerald-300">
              <svg aria-hidden="true" width="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
                <path d={view.icon} />
              </svg>
              {view.label}
            </a>
          ))}
        </nav>
      </aside>
      <main className="min-w-0">
        <header className="flex min-h-16 flex-wrap items-center justify-between gap-2 border-b border-white/10 px-5 sm:px-9">
          <span className="font-mono text-xs text-zinc-400">Local vault <span className="mx-2 text-zinc-600">/</span> {current.label}</span>
          <div role="status" className="flex items-center gap-2 text-xs">
            <span className={`size-2 rounded-full ${overview ? "bg-emerald-300" : error ? "bg-red-400" : "bg-zinc-400"}`} />
            {overview ? "Connected" : error ? "Disconnected" : "Connecting"}
            {overview && <span className="ml-2 rounded border border-white/15 px-2 py-1">
              {state.allowWrite ? "Write enabled" : "Read-only"}
            </span>}
          </div>
        </header>
        <div className="mx-auto max-w-7xl p-5 sm:p-9">
          <div className="mb-7 flex flex-wrap items-center gap-3">
            <h1 className="mr-auto text-3xl font-semibold tracking-tight">{current.label}</h1>
            {overview && <span className={`rounded-md px-2.5 py-1.5 font-mono text-xs ${overview.encrypted ? "bg-emerald-400/10 text-emerald-300" : "bg-amber-400/10 text-amber-300"}`}>
              {overview.encrypted ? "SQLCipher AES-256" : "Warning · Unencrypted"}
            </span>}
            <button onClick={refresh} disabled={loading} className="flex cursor-pointer items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-3 py-2 hover:bg-white/10 disabled:opacity-60">
              <svg aria-hidden="true" width="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={loading ? "animate-spin" : ""}>
                <path d="M21 10A9 9 0 1 0 20 17 M21 3v7h-7" />
              </svg>
              Refresh
            </button>
          </div>
          {View ? <View {...state} /> : <p className="text-zinc-400">{current.label} is planned for a future Studio release.</p>}
        </div>
      </main>
    </div>
  );
}
