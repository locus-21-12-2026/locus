import { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import type { ViewProps } from "../App";

type Page = Awaited<ReturnType<typeof api.blobs>>;
const limit = 20;
const control = "cursor-pointer rounded-lg border border-white/15 bg-zinc-900 px-3 py-2 hover:border-emerald-300 disabled:opacity-40";
const panel = "rounded-xl border border-white/10 bg-[#15181b] p-5";

type Media = { url: string; mime: string; text?: string; truncated: boolean };

function Preview({ id }: { id: string }) {
  const [media, setMedia] = useState<Media>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    async function load() {
      const blob = await api.blob(id);
      const mime = blob.type.split(";")[0].trim();
      const max = 128 * 1024;
      const truncated = blob.size > max;
      let text;
      if (mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json")) {
        text = await blob.slice(0, max).text();
        if (!truncated && mime.endsWith("json")) {
          try {
            text = JSON.stringify(JSON.parse(text), null, 2);
          } catch { /* Show malformed JSON as escaped text. */ }
        }
      }
      if (!active) return;
      const previewable = /^(image\/(png|jpeg|webp|gif|avif)|application\/pdf)$/.test(mime);
      url = URL.createObjectURL(previewable ? blob : blob.slice(0, blob.size, "application/octet-stream"));
      setMedia({ url, mime, text, truncated });
    }
    load().catch(err => {
      if (active) setError(err instanceof ApiError ? err.message : "Could not load blob.");
    });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id]);
  if (!media) return <p role="status">{error || "Loading preview…"}</p>;
  return <BlobMedia media={media} />;
}

export function BlobMedia({ media }: { media: Media }) {
  const pdf = media.mime === "application/pdf";
  return (
    <div className="space-y-4">
      <a className="inline-block text-emerald-300 hover:underline" download={pdf ? "vault-blob.pdf" : "vault-blob"} href={media.url}>Download original</a>
      {media.text !== undefined ? <>
        {media.truncated && <p>Showing the first 128 KiB.</p>}
        <pre className="max-h-96 overflow-auto text-xs break-all whitespace-pre-wrap">{media.text}</pre>
      </> : pdf ?
        <div className="space-y-2">
          <p className="text-zinc-300">PDF previews open outside Studio. If your browser has no PDF viewer, download the original.</p>
          <a className="text-emerald-300 hover:underline" href={media.url} target="_blank" rel="noopener noreferrer">
            Open PDF in new tab
          </a>
        </div> :
        /^image\/(png|jpeg|webp|gif|avif)$/.test(media.mime) ?
          <img alt="Blob preview" src={media.url} className="max-h-96 object-contain" /> :
          <p>No inline preview for this file type.</p>}
    </div>
  );
}

export default function BlobExplorerView({ overview }: ViewProps) {
  const [namespace, setNamespace] = useState("");
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page>();
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setPage(undefined);
    setSelected("");
    setError("");
    api.blobs({ namespace: namespace || undefined, limit, offset }).then(result => {
      if (active) setPage(result);
    }).catch(err => {
      if (active) setError(err instanceof ApiError ? err.message : "Could not load blobs.");
    });
    return () => { active = false; };
  }, [namespace, offset]);
  return (
    <div className="space-y-5">
      <section className={panel}>
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <select aria-label="Namespace" className={control} value={namespace} onChange={e => {
            setNamespace(e.target.value);
            setOffset(0);
          }}>
            <option value="">All namespaces</option>
            {overview?.namespaces.map(ns => <option key={ns.name}>{ns.name}</option>)}
          </select>
          <span className="text-zinc-400">{page && `${page.total} blobs`}</span>
        </div>
        {error || (!page ? "Loading blobs…" : !page.items.length ? "No blobs found." :
          <div className="overflow-x-auto">
            <table className="w-full text-left whitespace-nowrap">
              <thead className="text-xs text-zinc-400"><tr>
                {["Blob ID", "MIME type", "Plain bytes", "Stored bytes", "Dedup ratio"].map(h =>
                  <th className="p-3" key={h}>{h}</th>)}
              </tr></thead>
              <tbody>{page.items.map(blob => {
                const id = blob.blobId ?? blob.id;
                return <tr key={id} className="border-t border-white/10 font-mono text-xs hover:bg-white/5">
                  <td className="p-3"><button className="max-w-48 cursor-pointer truncate text-emerald-300 hover:underline"
                    title={id} onClick={() => setSelected(id)}>{id}</button></td>
                  <td className="p-3">{blob.mime}</td>
                  <td className="p-3">{blob.sizeBytes.toLocaleString()}</td>
                  <td className="p-3">{blob.storedBytes.toLocaleString()}</td>
                  <td className="p-3">{Number.isFinite(blob.dedupRatio) ? blob.dedupRatio.toFixed(2) + "×" : "—"}</td>
                </tr>;
              })}</tbody>
            </table>
          </div>)}
        <div className="mt-5 flex items-center justify-end gap-3">
          <button className={control} disabled={!offset} onClick={() => setOffset(offset - limit)}>Previous</button>
          Page {offset / limit + 1}
          <button className={control} disabled={!page || offset + limit >= page.total} onClick={() => setOffset(offset + limit)}>Next</button>
        </div>
      </section>
      {selected && <section className={panel}>
        <button className="float-right cursor-pointer text-zinc-300" onClick={() => setSelected("")}>Close</button>
        <h2 className="mb-4 font-mono break-all">{selected}</h2>
        <Preview key={selected} id={selected} />
      </section>}
    </div>
  );
}
