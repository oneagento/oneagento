// Mirrors the backend's provider dispatch and
// default key variables.
// "custom" is UI-only: it saves as provider "openai" with a base URL, since
// the OpenAI builder accepts any OpenAI-compatible endpoint.
export interface ProviderInfo {
  id: string;
  label: string;
  backend: string;
  keyEnv: string | null;
  urlHint: string;
  urlRequired?: boolean;
  aws?: boolean;
  suggestions: string[];
  note: string;
}

export const PROVIDERS: ProviderInfo[] = [
  { id: "ollama", label: "Ollama", backend: "ollama", keyEnv: null, urlHint: "http://localhost:11434", suggestions: ["qwen2.5:7b-instruct", "llama3.2", "gpt-oss:20b"], note: "Runs on your machine. A remote URL uses OLLAMA_API_KEY if set." },
  { id: "openai", label: "OpenAI", backend: "openai", keyEnv: "OPENAI_API_KEY", urlHint: "Leave empty for api.openai.com", suggestions: ["gpt-4.1", "gpt-4.1-mini", "gpt-4o-mini"], note: "Hosted. Needs an API key." },
  { id: "anthropic", label: "Anthropic", backend: "anthropic", keyEnv: "ANTHROPIC_API_KEY", urlHint: "Provider default", suggestions: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-4-5-20251001"], note: "Hosted. Needs an API key." },
  { id: "gemini", label: "Google Gemini", backend: "gemini", keyEnv: "GEMINI_API_KEY", urlHint: "Provider default", suggestions: ["gemini-2.5-pro", "gemini-2.5-flash"], note: "Hosted. Needs an API key." },
  { id: "openrouter", label: "OpenRouter", backend: "openrouter", keyEnv: "OPENROUTER_API_KEY", urlHint: "Provider default", suggestions: ["openrouter/auto"], note: "One key for many hosted models." },
  { id: "groq", label: "Groq", backend: "groq", keyEnv: "GROQ_API_KEY", urlHint: "Provider default", suggestions: ["llama-3.3-70b-versatile"], note: "Hosted. Needs an API key." },
  { id: "xai", label: "xAI Grok", backend: "xai", keyEnv: "XAI_API_KEY", urlHint: "Provider default", suggestions: ["grok-4"], note: "Hosted. Needs an API key." },
  { id: "nvidia", label: "NVIDIA", backend: "nvidia", keyEnv: "NVIDIA_API_KEY", urlHint: "Provider default", suggestions: ["meta/llama-3.1-70b-instruct"], note: "Hosted. Needs an API key." },
  { id: "bedrock", label: "AWS Bedrock", backend: "bedrock", keyEnv: null, urlHint: "", aws: true, suggestions: ["anthropic.claude-3-5-sonnet-20240620-v1:0"], note: "Uses AWS credentials and a region." },
  { id: "custom", label: "Custom (OpenAI-compatible)", backend: "openai", keyEnv: "CUSTOM_LLM_API_KEY", urlHint: "https://your-endpoint/v1", urlRequired: true, suggestions: [], note: "Any server that speaks the OpenAI API: vLLM, LM Studio, a gateway." },
];

const OLLAMA_SENTINEL = "http://localhost:11434";

export function providerFor(entry: { provider?: string; base_url?: string | null }): ProviderInfo {
  const p = (entry.provider ?? "").toLowerCase();
  if (p === "openai" && entry.base_url && entry.base_url !== OLLAMA_SENTINEL && !entry.base_url.includes("api.openai.com")) {
    return PROVIDERS.find(x => x.id === "custom")!;
  }
  if (p === "grok") return PROVIDERS.find(x => x.id === "xai")!;
  if (p === "open router") return PROVIDERS.find(x => x.id === "openrouter")!;
  return PROVIDERS.find(x => x.id === p) ?? { ...PROVIDERS[0], id: p, label: entry.provider || "Unknown", backend: p };
}

// The registry stores "secret:NAME" references; returns NAME or null.
export function secretRefName(v: string | null | undefined): string | null {
  const m = /^secret:([A-Za-z_][A-Za-z0-9_]*)$/.exec((v ?? "").trim());
  return m ? m[1] : null;
}

// POST /engine/models defaults base_url to the local Ollama URL, which every
// builder treats as "not set" — so an empty field is simply left out.
export function baseUrlForSave(provider: ProviderInfo, url: string): string | undefined {
  const u = url.trim();
  if (u) return u;
  return provider.id === "ollama" ? OLLAMA_SENTINEL : undefined;
}

export function displayBaseUrl(url: string | null | undefined, provider: ProviderInfo): string {
  if (!url || (url === OLLAMA_SENTINEL && provider.id !== "ollama")) return "";
  return url;
}
