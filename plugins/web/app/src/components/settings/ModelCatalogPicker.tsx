import React, { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, CatalogModel, CatalogResponse, apiErrorCode, createApiClient } from "../../lib/apiClient";
import { formatTokens, relativeTime } from "../../lib/format";
import { ProviderInfo } from "../../lib/providers";
import { Icon, Spinner } from "../ui/Icon";

// Live, searchable list of the models a provider offers
// (GET /engine/models/catalog). Picking one fills the form's Model and
// Context window fields; typing a name by hand always still works.

interface Props {
  apiBaseUrl: string;
  adminToken: string;
  provider: ProviderInfo;
  baseUrl: string;
  apiKeyRef: string | null;      // NAME from "secret:NAME"
  keyReady: boolean;             // flips true after "Store key" → refetch
  awsRegion: string;
  selected: string;
  onPick: (m: CatalogModel) => void;
  onLoaded?: (ids: string[]) => void;
}

const MAX_ROWS = 150;
const CAP_FILTERS = [
  { id: "tools", label: "Tools" },
  { id: "vision", label: "Vision" },
  { id: "reasoning", label: "Reasoning" },
] as const;

function formatPrice(p: CatalogModel["pricing"]): string | null {
  if (!p || (p.input === undefined && p.output === undefined)) return null;
  if (!p.input && !p.output) return "Free";
  const f = (v?: number) => (v === undefined ? "?" : v < 0.1 ? v.toFixed(3) : v < 10 ? v.toFixed(2) : v.toFixed(0));
  return `$${f(p.input)} / $${f(p.output)}`;
}

const ERROR_HELP: Record<string, string> = {
  missing_credentials: "You can paste it into the API key field below.",
  auth_failed: "Check that the stored API key is valid.",
  not_found: "Check the base URL. It should be the API root, often ending in /v1.",
  unreachable: "Check the base URL and that the server is running.",
  rate_limited: "Wait a moment, then refresh.",
  missing_dependency: "The server is missing a package for this provider.",
};

export const ModelCatalogPicker: React.FC<Props> = ({
  apiBaseUrl, adminToken, provider, baseUrl, apiKeyRef, keyReady, awsRegion, selected, onPick, onLoaded,
}) => {
  const [data, setData] = useState<CatalogResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ code: string | null; text: string } | null>(null);
  const [search, setSearch] = useState("");
  const [caps, setCaps] = useState<string[]>([]);
  const [allKinds, setAllKinds] = useState(false);
  const reqId = useRef(0);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  const needsUrl = !!provider.urlRequired && !baseUrl.trim();

  const load = async (refresh = false) => {
    if (needsUrl) return;
    const id = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      const d = await createApiClient(apiBaseUrl, adminToken).models.catalog({
        provider: provider.backend,
        base_url: provider.aws ? undefined : baseUrl.trim() || undefined,
        api_key_env: provider.aws ? undefined : apiKeyRef ?? undefined,
        region: provider.aws ? awsRegion.trim() || undefined : undefined,
        kind: "all",
        refresh,
      });
      if (id !== reqId.current) return;
      setData(d);
      onLoadedRef.current?.(d.models.filter(m => m.kind === "chat").map(m => m.id));
    } catch (e) {
      if (id !== reqId.current) return;
      setData(null);
      onLoadedRef.current?.([]);
      setError({ code: apiErrorCode(e), text: e instanceof ApiError ? e.message : "Couldn't load the model list." });
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  };

  // Debounced so typing a base URL doesn't fire a request per keystroke.
  useEffect(() => {
    setData(null);
    setError(null);
    if (needsUrl) { reqId.current++; setLoading(false); return; }
    const t = setTimeout(() => load(false), 450);
    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider.id, baseUrl, apiKeyRef, keyReady, awsRegion, apiBaseUrl, adminToken]);

  const shown = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.models.filter(m =>
      (allKinds || m.kind === "chat")
      && caps.every(c => m.capabilities.includes(c))
      && (!q || m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)));
  }, [data, search, caps, allKinds]);

  const toggleCap = (c: string) => setCaps(cs => (cs.includes(c) ? cs.filter(x => x !== c) : [...cs, c]));

  return (
    <section aria-labelledby="catalog-h" style={{ display: "flex", flexDirection: "column", gap: 10, padding: 14, borderRadius: 12, border: "1px solid var(--line)", background: "rgba(255,255,255,.02)" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
        <h4 id="catalog-h" style={{ margin: 0, fontSize: 13.5, fontWeight: 600 }}>Browse {provider.label} models</h4>
        <span style={{ fontSize: 12, color: "var(--text-muted)" }} aria-live="polite">
          {loading ? "Loading…"
            : data ? `${data.total} available · fetched ${relativeTime(data.fetched_at)}`
            : needsUrl ? "Enter the base URL to list this server's models"
            : ""}
        </span>
      </div>

      {data && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <div style={{ position: "relative", flex: "1 1 220px", minWidth: 0 }}>
            <Icon name="search" size={14} style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-muted)" }} />
            <label className="sr-only" htmlFor="catalog-search">Search models</label>
            <input id="catalog-search" className="inp" style={{ paddingLeft: 30, width: "100%" }} placeholder="Search by name or id"
              value={search} onChange={e => setSearch(e.target.value)} />
          </div>
          {CAP_FILTERS.map(c => (
            <button key={c.id} type="button" className="chip" aria-pressed={caps.includes(c.id)} onClick={() => toggleCap(c.id)}>{c.label}</button>
          ))}
          <button type="button" className="chip" aria-pressed={allKinds} onClick={() => setAllKinds(v => !v)}
            title="Include embedding, image, audio and other non-chat models">All types</button>
          <button type="button" className="btn btn-quiet btn-sm" onClick={() => load(true)} disabled={loading} aria-label="Refresh model list">
            <Icon name="refresh" size={14} />
          </button>
        </div>
      )}

      {loading && !data && <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, color: "var(--text-muted)" }}><Spinner /> Asking {provider.label} for its models…</div>}

      {error && (
        <div role="alert" style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", fontSize: 13 }}>
          <Icon name="alert" size={15} style={{ color: "var(--warning)" }} />
          <span style={{ flex: "1 1 240px", color: "var(--text-secondary)" }}>
            {error.text} {error.code && ERROR_HELP[error.code]} You can still type the model name above.
          </span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => load(true)} disabled={loading}>{loading && <Spinner />} Try again</button>
        </div>
      )}

      {data && (
        shown.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--text-muted)", padding: "8px 0" }}>
            {data.total === 0 ? "This provider returned no models." : "No models match. Clear the search or filters."}
          </div>
        ) : (
          <ul role="list" aria-label={`${provider.label} models`} style={{ listStyle: "none", margin: 0, padding: 0, maxHeight: 340, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
            {shown.slice(0, MAX_ROWS).map(m => {
              const active = m.id === selected;
              const price = formatPrice(m.pricing);
              return (
                <li key={m.id}>
                  <button type="button" aria-pressed={active} onClick={() => onPick(m)}
                    title={m.description ?? undefined}
                    style={{
                      width: "100%", textAlign: "left", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px",
                      padding: "9px 12px", borderRadius: 10, cursor: "pointer", color: "inherit", font: "inherit",
                      border: `1px solid ${active ? "var(--brand-line)" : "transparent"}`,
                      background: active ? "var(--brand-soft)" : "rgba(255,255,255,.025)",
                    }}>
                    <span style={{ flex: "1 1 220px", minWidth: 0, display: "flex", flexDirection: "column" }}>
                      <span style={{ fontWeight: 500, fontSize: 13.5, display: "flex", gap: 6, alignItems: "center" }}>
                        {active && <Icon name="check" size={14} strokeWidth={2.6} style={{ color: "var(--brand-400, var(--success))" }} />}
                        {m.name}
                        {m.deprecated && <span className="badge badge-yellow">Retiring</span>}
                      </span>
                      {m.name !== m.id && <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", overflowWrap: "anywhere" }}>{m.id}</span>}
                    </span>
                    <span style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", fontSize: 12 }}>
                      {m.kind !== "chat" && <span className="badge badge-gray">{m.kind}</span>}
                      {m.context_length && <span className="badge badge-blue" title={`${m.context_length.toLocaleString()} input tokens`}>{formatTokens(m.context_length)} ctx</span>}
                      {m.capabilities.includes("tools") && <span className="badge badge-violet">tools</span>}
                      {m.capabilities.includes("vision") && <span className="badge badge-cyan">vision</span>}
                      {m.capabilities.includes("reasoning") && <span className="badge badge-green">reasoning</span>}
                      {price && <span style={{ color: "var(--text-muted)", fontVariantNumeric: "tabular-nums" }} title="USD per 1M tokens, input / output">{price}</span>}
                      {typeof m.extra?.parameter_size === "string" && <span style={{ color: "var(--text-muted)" }}>{m.extra.parameter_size}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )
      )}

      {data && shown.length > MAX_ROWS && (
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Showing {MAX_ROWS} of {shown.length}. Search to narrow the list.</span>
      )}
      {data && shown.some(m => m.pricing) && (
        <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>Prices are USD per 1M tokens, input / output.</span>
      )}
    </section>
  );
};
