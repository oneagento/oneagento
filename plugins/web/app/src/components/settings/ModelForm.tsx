import React, { useEffect, useMemo, useState } from "react";
import { createApiClient, ApiError, CatalogModel } from "../../lib/apiClient";
import { PROVIDERS, ProviderInfo, baseUrlForSave, displayBaseUrl, providerFor, secretRefName } from "../../lib/providers";
import { Icon, Spinner } from "../ui/Icon";
import { formatTokens } from "../../lib/format";
import { ModelCatalogPicker } from "./ModelCatalogPicker";

export interface RegistryEntry {
  id: string;
  provider: string;
  model_name?: string;
  base_url?: string | null;
  temperature?: number;
  api_key?: string | null;
  aws_access_key_id?: string | null;
  aws_secret_access_key?: string | null;
  aws_region?: string | null;
  context_length?: number | null;
}

// "anthropic/claude-sonnet-4.5" → "claude-sonnet-4.5": a registry name
// suggestion from the picked model, valid for the Name field's pattern.
function suggestId(modelId: string): string {
  const last = modelId.split("/").pop() ?? modelId;
  return last.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}

interface ModelFormProps {
  apiBaseUrl: string;
  adminToken: string;
  editing: RegistryEntry | null;
  existingIds: string[];
  envKeys: string[];
  onEnvKeysChange: () => void;
  onSaved: (id: string) => void;
  onCancel: () => void;
}

const label: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 500, minWidth: 0 };
const hint: React.CSSProperties = { fontSize: 12, fontWeight: 400, color: "var(--text-muted)" };

// Label names the control; the hint is linked via aria-describedby so a
// screen reader announces "Model" rather than the whole help sentence.
const Field: React.FC<{ id: string; title: React.ReactNode; hintText: React.ReactNode; warn?: boolean; children: (describedBy: string) => React.ReactNode }> = ({ id, title, hintText, warn, children }) => (
  <div style={label}>
    <label htmlFor={id}>{title}</label>
    {children(`${id}-hint`)}
    <span id={`${id}-hint`} style={{ ...hint, color: warn ? "var(--warning)" : hint.color }}>{hintText}</span>
  </div>
);

const SecretField: React.FC<{
  id: string; title: string; value: string; onChange: (v: string) => void; envKeys: string[];
  apiBaseUrl: string; adminToken: string; onEnvKeysChange: () => void; placeholder: string;
}> = ({ id, title, value, onChange, envKeys, apiBaseUrl, adminToken, onEnvKeysChange, placeholder }) => {
  const ref = secretRefName(value);
  const found = ref ? envKeys.includes(ref) : false;
  const literal = !!value.trim() && !ref;
  const [keyValue, setKeyValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const saveKey = async () => {
    if (!ref || !keyValue.trim()) return;
    setSaving(true);
    setErr(null);
    try {
      await createApiClient(apiBaseUrl, adminToken).env.set(ref, keyValue.trim());
      setKeyValue("");
      onEnvKeysChange();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "Couldn't save the key.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ ...label, gridColumn: "1 / -1" }}>
      <label htmlFor={id}>{title}</label>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <input id={id} aria-describedby={`${id}-hint`} className="inp mono" style={{ flex: "1 1 260px", minWidth: 0 }} value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />
        {ref && found && <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--success)" }}><Icon name="check" size={14} strokeWidth={2.6} />Set in environment</span>}
        {ref && !found && <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--warning)" }}><Icon name="alert" size={14} />Not set yet</span>}
      </div>
      {ref && !found && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <label className="sr-only" htmlFor={`${id}-value`}>Value for {ref}</label>
          <input id={`${id}-value`} type="password" autoComplete="off" className="inp" style={{ flex: "1 1 240px", minWidth: 0 }}
            placeholder={`Paste ${ref} to store it now`} value={keyValue} onChange={e => setKeyValue(e.target.value)} />
          <button type="button" className="btn btn-ghost" disabled={saving || !keyValue.trim()} onClick={saveKey}>{saving && <Spinner />} Store key</button>
        </div>
      )}
      {err && <span role="alert" style={{ fontSize: 12.5, color: "var(--error)" }}>{err}</span>}
      <span id={`${id}-hint`} style={hint}>
        {literal
          ? <span style={{ color: "var(--warning)" }}>This would be saved as plain text in runtime_config.json. Use a reference like <code>secret:NAME</code> instead.</span>
          : "A reference to an environment secret. The key itself never goes into the config file."}
      </span>
    </div>
  );
};

export const ModelForm: React.FC<ModelFormProps> = ({
  apiBaseUrl, adminToken, editing, existingIds, envKeys, onEnvKeysChange, onSaved, onCancel,
}) => {
  const initialProvider = editing ? providerFor(editing) : PROVIDERS[0];
  const [provider, setProvider] = useState<ProviderInfo>(initialProvider);
  const [id, setId] = useState(editing?.id ?? "");
  const [modelName, setModelName] = useState(editing?.model_name ?? "");
  const [baseUrl, setBaseUrl] = useState(editing ? displayBaseUrl(editing.base_url, initialProvider) : "");
  const [apiKey, setApiKey] = useState(editing?.api_key ?? (initialProvider.keyEnv ? `secret:${initialProvider.keyEnv}` : ""));
  const [awsRegion, setAwsRegion] = useState(editing?.aws_region ?? "");
  const [awsKeyId, setAwsKeyId] = useState(editing?.aws_access_key_id ?? "secret:AWS_ACCESS_KEY_ID");
  const [awsSecret, setAwsSecret] = useState(editing?.aws_secret_access_key ?? "secret:AWS_SECRET_ACCESS_KEY");
  const [temperature, setTemperature] = useState(editing?.temperature ?? 0);
  const [contextLength, setContextLength] = useState(editing?.context_length ? String(editing.context_length) : "");
  const [autoId, setAutoId] = useState(!editing);       // Name follows the picked model until typed in
  const [catalogIds, setCatalogIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (editing) return;
    setApiKey(provider.keyEnv ? `secret:${provider.keyEnv}` : "");
    const typedByUser = !!modelName && !PROVIDERS.some(p => p.suggestions.includes(modelName));
    if (!typedByUser) setModelName(provider.suggestions[0] ?? "");
    setContextLength("");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider]);

  const apiKeyRef = secretRefName(apiKey);
  const pickModel = (m: CatalogModel) => {
    setModelName(m.id);
    setContextLength(m.context_length ? String(m.context_length) : "");
    if (!editing && (autoId || !id.trim())) {
      setId(suggestId(m.id));
      setAutoId(true);
    }
  };
  const ctxError = contextLength.trim() && !/^[1-9][0-9]*$/.test(contextLength.trim()) ? "Use a whole number of tokens, or leave it empty." : null;

  const idError = useMemo(() => {
    const v = id.trim();
    if (!v) return "Give it a short name, like claude-main.";
    if (!/^[A-Za-z0-9._-]+$/.test(v)) return "Use letters, numbers, dots, dashes or underscores.";
    if (!editing && existingIds.includes(v)) return "That name is taken. Saving would replace the existing model.";
    return null;
  }, [id, editing, existingIds]);
  const urlError = provider.urlRequired && !baseUrl.trim() ? "This provider needs the server's URL." : null;
  const nameError = !modelName.trim() ? "Pick a suggestion or type the model's name." : null;
  const blocking = (idError && !idError.startsWith("That name")) || urlError || nameError || ctxError;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (blocking) return;
    setSaving(true);
    setError(null);
    const body: Record<string, unknown> = {
      id: id.trim(),
      provider: provider.backend,
      model_name: modelName.trim(),
      temperature,
      // Wins over discovered/profile limits in the context-window resolver.
      context_length: contextLength.trim() ? parseInt(contextLength.trim(), 10) : null,
    };
    const url = baseUrlForSave(provider, baseUrl);
    if (url !== undefined && !provider.aws) body.base_url = url;
    if (provider.aws) {
      body.aws_region = awsRegion.trim() || null;
      body.aws_access_key_id = awsKeyId.trim() || null;
      body.aws_secret_access_key = awsSecret.trim() || null;
    } else {
      body.api_key = apiKey.trim() || null;
    }
    try {
      await createApiClient(apiBaseUrl, adminToken).models.add(body);
      onSaved(id.trim());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't save the model.");
    } finally {
      setSaving(false);
    }
  };

  const listId = `model-suggestions-${provider.id}`;

  return (
    <form onSubmit={save} aria-label={editing ? `Edit ${editing.id}` : "Add a model"} className="animate-rise" style={{
      display: "flex", flexDirection: "column", gap: 16, padding: 18, borderRadius: 14,
      border: "1px solid var(--brand-line)", background: "rgba(139,92,246,.06)",
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>{editing ? `Edit ${editing.id}` : "Add a model"}</h3>
        <span style={hint}>Saved to the registry right away</span>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))", gap: 16 }}>
        <Field id="mf-name" title="Name" warn={!editing && !!id && !!idError}
          hintText={editing ? "Names can't change. Remove and re-add to rename." : idError && id ? idError : "How sessions and roles refer to this model"}>
          {d => <input id="mf-name" aria-describedby={d} className="inp mono" value={id} disabled={!!editing} onChange={e => { setId(e.target.value); setAutoId(false); }} placeholder="claude-main" aria-invalid={!!idError && !editing} />}
        </Field>

        <Field id="mf-provider" title="Provider" hintText={provider.note}>
          {d => (
            <select id="mf-provider" aria-describedby={d} className="inp" value={provider.id} onChange={e => setProvider(PROVIDERS.find(p => p.id === e.target.value) ?? PROVIDERS[0])}>
              {PROVIDERS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
              {!PROVIDERS.some(p => p.id === provider.id) && <option value={provider.id}>{provider.label}</option>}
            </select>
          )}
        </Field>

        <Field id="mf-model" title="Model" hintText="Pick from the list below or type any model name the provider offers">
          {d => (
            <>
              <input id="mf-model" aria-describedby={d} className="inp mono" list={listId} value={modelName} onChange={e => setModelName(e.target.value)} placeholder={provider.suggestions[0] ?? "model-name"} />
              <datalist id={listId}>{(catalogIds.length ? catalogIds : provider.suggestions).map(s => <option key={s} value={s} />)}</datalist>
            </>
          )}
        </Field>

        {!provider.aws ? (
          <Field id="mf-url" title="Base URL" warn={!!urlError} hintText={urlError ?? (provider.urlRequired ? "Required" : "Optional")}>
            {d => <input id="mf-url" aria-describedby={d} className="inp mono" value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder={provider.urlHint} aria-invalid={!!urlError} />}
          </Field>
        ) : (
          <Field id="mf-region" title="AWS region" hintText="Where your Bedrock models are enabled">
            {d => <input id="mf-region" aria-describedby={d} className="inp mono" value={awsRegion} onChange={e => setAwsRegion(e.target.value)} placeholder="us-east-1" />}
          </Field>
        )}

        {provider.aws ? (
          <>
            <SecretField id="aws-key-id" title="AWS access key ID" value={awsKeyId} onChange={setAwsKeyId} envKeys={envKeys} apiBaseUrl={apiBaseUrl} adminToken={adminToken} onEnvKeysChange={onEnvKeysChange} placeholder="secret:AWS_ACCESS_KEY_ID" />
            <SecretField id="aws-secret" title="AWS secret access key" value={awsSecret} onChange={setAwsSecret} envKeys={envKeys} apiBaseUrl={apiBaseUrl} adminToken={adminToken} onEnvKeysChange={onEnvKeysChange} placeholder="secret:AWS_SECRET_ACCESS_KEY" />
          </>
        ) : (provider.keyEnv || provider.id === "ollama") && (
          <SecretField id="api-key" title={provider.id === "ollama" ? "API key (remote Ollama only)" : "API key"} value={apiKey} onChange={setApiKey}
            envKeys={envKeys} apiBaseUrl={apiBaseUrl} adminToken={adminToken} onEnvKeysChange={onEnvKeysChange}
            placeholder={provider.keyEnv ? `secret:${provider.keyEnv}` : "secret:OLLAMA_API_KEY"} />
        )}

        <Field id="mf-temp" title={<>Temperature <span style={{ fontVariantNumeric: "tabular-nums", color: "var(--text-secondary)" }}>{temperature.toFixed(2)}</span></>}
          hintText="0 is focused and repeatable; higher is more varied">
          {d => <input id="mf-temp" aria-describedby={d} type="range" min={0} max={2} step={0.05} value={temperature} onChange={e => setTemperature(parseFloat(e.target.value))} style={{ accentColor: "var(--brand-500)" }} />}
        </Field>

        <Field id="mf-ctx" title={<>Context window {contextLength && !ctxError && <span style={{ color: "var(--text-secondary)" }}>{formatTokens(parseInt(contextLength, 10))}</span>}</>}
          warn={!!ctxError} hintText={ctxError ?? "Max input tokens. Filled in when you pick a model; empty lets the engine work it out"}>
          {d => <input id="mf-ctx" aria-describedby={d} className="inp mono" inputMode="numeric" value={contextLength} onChange={e => setContextLength(e.target.value)} placeholder="auto" aria-invalid={!!ctxError} />}
        </Field>
      </div>

      <ModelCatalogPicker
        apiBaseUrl={apiBaseUrl}
        adminToken={adminToken}
        provider={provider}
        baseUrl={baseUrl}
        apiKeyRef={apiKeyRef}
        keyReady={apiKeyRef ? envKeys.includes(apiKeyRef) : true}
        awsRegion={awsRegion}
        selected={modelName.trim()}
        onPick={pickModel}
        onLoaded={setCatalogIds}
      />

      {error && <div role="alert" style={{ fontSize: 13, color: "var(--error)" }}>{error}</div>}

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button type="button" className="btn btn-quiet" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={saving || !!blocking}>{saving && <Spinner />} {editing ? "Save model" : "Add to registry"}</button>
      </div>
    </form>
  );
};
