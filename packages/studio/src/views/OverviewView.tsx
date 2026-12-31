import type { Overview } from "../api";
import type { ViewProps } from "../App";

const panel = "rounded-xl border border-white/10 bg-[#15181b]";
const metrics = [
  ["memories", "Memories", "M4 4h16v16H4z M8 9h8 M8 14h5"],
  ["chunks", "Chunks", "M12 2l10 6-10 6L2 8z M2 12l10 6 10-6 M2 16l10 6 10-6"],
  ["blobs", "Blobs", "M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10"],
  ["sessions", "Sessions", "M3 12a9 9 0 1 0 2-6L3 8 M3 3v5h5 M12 7v5l4 2"],
] as const;

function bytes(value: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " " + units[i];
}

function Storage({ disk }: Pick<Overview, "disk">) {
  const files = [
    { name: "vault.db", size: disk.dbBytes, color: "#67e8ba" },
    { name: "vault.db-wal", size: disk.walBytes, color: "#a899ff" },
    { name: "blobs/", size: disk.blobsBytes, color: "#65bef8" },
  ];
  if (disk.shmBytes !== undefined) files.push({ name: "vault.db-shm", size: disk.shmBytes, color: "#ffc581" });
  const total = files.reduce((sum, file) => sum + file.size, 0);
  let end = 0;
  const stops = files.map(file => {
    const start = end;
    end += 100 * file.size / (total || 1);
    return `${file.color} ${start}% ${end}%`;
  });
  return (
    <section className={panel + " p-5"}>
      <h2 className="text-base font-semibold">Disk usage</h2>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-6">
        <div className="grid size-36 place-items-center rounded-full bg-zinc-700"
          style={{ backgroundImage: total ? `conic-gradient(${stops.join(",")})` : undefined }}>
          <div className="flex size-30 flex-col items-center justify-center rounded-full bg-[#15181b]">
            <strong className="text-lg tracking-tight">{bytes(total)}</strong>
            <span className="text-xs text-zinc-400">Total size</span>
          </div>
        </div>
        <dl className="min-w-48 flex-1 divide-y divide-white/5 font-mono text-xs">
          {files.map(file => (
            <div key={file.name} className="flex justify-between gap-1 py-3">
              <dt className="flex items-center gap-2 text-zinc-300">
                <span className="size-2 rounded-sm" style={{ background: file.color }} />{file.name}
              </dt>
              <dd>{bytes(file.size)}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

function Budgets({ budgets }: Pick<Overview, "budgets">) {
  return (
    <section className={panel + " p-5"}>
      <h2 className="text-base font-semibold">Resource budgets</h2>
      {!budgets.length && <p className="mt-6 text-zinc-400">No resource budgets configured.</p>}
      {budgets.map(({ label, usedBytes, limitBytes }) => {
        const percent = limitBytes ? Math.round(100 * usedBytes / limitBytes) : null;
        return (
          <div className="mt-5" key={label}>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <span>{label}</span>
              <span className="font-mono text-xs text-zinc-400">
                <span className="text-zinc-100">{bytes(usedBytes)}</span> / {limitBytes ? bytes(limitBytes) : "No limit"}
                {percent !== null && <span className="ml-3">{percent}%</span>}
              </span>
            </div>
            {percent !== null && <div role="meter" aria-label={label} aria-valuenow={Math.min(percent, 100)}
              aria-valuetext={`${percent}% used`} aria-valuemin={0} aria-valuemax={100}
              className="h-2 overflow-hidden rounded-full bg-white/10">
              <div className={`h-full rounded-full ${percent >= 90 ? "bg-amber-300" : "bg-emerald-300"}`} style={{ width: Math.min(100, percent) + "%" }} />
            </div>}
          </div>
        );
      })}
    </section>
  );
}

export default function OverviewView({ overview, error, refresh }: ViewProps) {
  if (error) return (
    <section role="alert" className={panel + " p-8 text-center"}>
      <h2 className="text-lg font-medium">Vault unavailable</h2>
      <p className="my-3 text-zinc-300">{error}</p>
      <button className="cursor-pointer rounded-md bg-emerald-300 px-4 py-2 font-medium text-zinc-950" onClick={refresh}>Retry</button>
    </section>
  );
  if (!overview) return <p role="status" className="text-zinc-300">Loading vault…</p>;
  const { counts, namespaces } = overview;
  return (
    <div className="space-y-5">
      {metrics.every(([key]) => counts[key] === 0) &&
        <p className="text-zinc-300">This vault is empty. Counts will update as your app writes data.</p>}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-5">
        {metrics.map(([key, title, icon]) => (
          <div key={key} className={panel + " p-4 sm:p-5"}>
            <dt className="flex items-center justify-between text-zinc-300">
              {title}
              <svg aria-hidden="true" width="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" className="text-emerald-300">
                <path d={icon} />
              </svg>
            </dt>
            <dd className="mt-2 text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl">{counts[key].toLocaleString()}</dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-5 xl:grid-cols-2">
        <Storage disk={overview.disk} />
        <Budgets budgets={overview.budgets} />
      </div>
      <section className={panel + " overflow-hidden"}>
        <h2 className="flex items-center gap-3 p-5 text-base font-semibold">
          Namespaces <span className="rounded bg-white/10 px-2 py-0.5 font-mono text-xs">{namespaces.length}</span>
        </h2>
        {!namespaces.length ? <p className="px-5 pb-6 text-zinc-400">No namespaces registered.</p> :
          <div role="region" aria-label="Namespace columns" tabIndex={0} className="overflow-x-auto">
            <table aria-label="Namespace registry" className="w-full text-left whitespace-nowrap">
              <thead className="bg-white/5 text-xs text-zinc-300">
                <tr>{["Namespace", "Embedding model", "Dimensions", "Quantization"].map(label =>
                  <th key={label} className="px-5 py-3 font-medium">{label}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-white/5 font-mono text-[13px]">
                {namespaces.map(ns => (
                  <tr key={ns.name} className="hover:bg-white/5">
                    <td className="px-5 py-4 text-emerald-300">{ns.name}</td>
                    <td className="px-5 py-4">{ns.embedding_model ?? "No embedder"}</td>
                    <td className="px-5 py-4">{ns.embedding_dim ?? "—"}</td>
                    <td className="px-5 py-4">{ns.quantization ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
      </section>
    </div>
  );
}
