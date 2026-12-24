import { HttpError, notice, providerDetail } from './_errors.js';
import { use } from './_limits.js';

export { HttpError, send } from './_errors.js';

// Server-side helpers. Keys live in Vercel env vars and never reach the browser.
//
// Any OpenAI-compatible provider works. The first one with a key set wins:
//   Nebius Token Factory (required for the Nebius x NVIDIA submission) -> NVIDIA API catalog -> Gemini -> Groq.
// Model ids per provider can be overridden with ATLAS_VISION_MODEL / ATLAS_AGENT_MODEL / ATLAS_FAST_MODEL.

interface Provider { id: string; label: string; base: string; key?: string; vision: string; agent: string; fast: string; prefer?: Record<'vision' | 'agent' | 'fast', RegExp[]> }

// Providers retire model ids (Gemini 2.5 shut down on 16 Oct 2026). When the configured id is not
// in the provider's live model list, the first id matching these patterns, in order, is used.
const GEMINI_PREFER = [/^gemini-3(\.\d)?-flash$/, /^gemini-flash-latest$/, /^gemini-3(\.\d)?-flash-preview$/, /^gemini-flash-lite-latest$/, /^gemini-3(\.\d)?-flash-lite$/, /^gemini-[\d.]+-flash$/];
const NEMOTRON_PREFER = {
  vision: [/nemotron.*vl/i, /vl/i],
  agent: [/nemotron.*super/i, /nemotron.*ultra/i, /nemotron/i],
  fast: [/nemotron.*lightning/i, /nemotron.*nano/i, /nemotron/i],
};

const PROVIDERS: Provider[] = [
  { id: 'nebius', label: 'Nebius Token Factory', base: process.env.TOKEN_FACTORY_URL || 'https://api.tokenfactory.nebius.com/v1', key: process.env.NEBIUS_API_KEY,
    vision: 'nvidia/Nemotron-3.5-Super-VL', agent: 'nvidia/nemotron-3-super-120b-a12b', fast: 'nvidia/Nemotron-3-Nano-30B-A3B', prefer: NEMOTRON_PREFER },
  { id: 'nvidia', label: 'NVIDIA API catalog', base: 'https://integrate.api.nvidia.com/v1', key: process.env.NVIDIA_API_KEY,
    vision: 'nvidia/nemotron-3.5-super-vl-120b-a12b', agent: 'nvidia/nemotron-3.5-super-vl-120b-a12b', fast: 'nvidia/nemotron-3.5-lightning-30b-a3b', prefer: NEMOTRON_PREFER },
  { id: 'gemini', label: 'Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai', key: process.env.GEMINI_API_KEY,
    vision: 'gemini-flash-latest', agent: 'gemini-flash-latest', fast: 'gemini-flash-lite-latest', prefer: { vision: GEMINI_PREFER, agent: GEMINI_PREFER, fast: GEMINI_PREFER } },
  { id: 'groq', label: 'Groq', base: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY,
    vision: 'meta-llama/llama-4-scout-17b-16e-instruct', agent: 'openai/gpt-oss-120b', fast: 'openai/gpt-oss-20b' },
];

// ATLAS_PROVIDER picks the primary when several keys are set; the others stay as cross-provider failover.
export const PROVIDER: Provider | undefined = PROVIDERS.find((p) => p.key && p.id === process.env.ATLAS_PROVIDER) ?? PROVIDERS.find((p) => p.key);

export const MODELS = {
  vision: process.env.ATLAS_VISION_MODEL || PROVIDER?.vision || 'unset',
  agent: process.env.ATLAS_AGENT_MODEL || PROVIDER?.agent || 'unset',
  fast: process.env.ATLAS_FAST_MODEL || PROVIDER?.fast || 'unset',
};

const configured = { ...MODELS };
/** Live ids that match each role's preferences, best first: fallbacks when one is overloaded. */
/** Model ids the provider lists right now (Nemotron / Gemini only), for /api/status. */
export const LIVE_IDS: string[] = [];
/** Every chat model id the provider lists (used to find a model that writes Indian languages well). */
export const ALL_IDS: string[] = [];
export const ALTS: Record<'vision' | 'agent' | 'fast', string[]> = { vision: [], agent: [], fast: [] };
let checked: Promise<void> | null = null;

/**
 * Check the configured ids against the provider's live model list once per instance and swap any
 * retired id for the best available match. Explicit ATLAS_*_MODEL overrides are never replaced.
 */
export function ensureModels() {
  if (!PROVIDER?.prefer) return Promise.resolve();
  checked ??= (async () => {
    try {
      const r = await fetch(`${PROVIDER.base}/models`, { headers: { Authorization: `Bearer ${PROVIDER.key}` }, signal: AbortSignal.timeout(5000) });
      if (!r.ok) return;
      const j = (await r.json()) as { data?: { id: string }[] };
      const ids = (j.data || []).map((m) => m.id.replace(/^models\//, ''));
      LIVE_IDS.splice(0, LIVE_IDS.length, ...ids.filter((id) => /nemotron|gemini/i.test(id)).slice(0, 60));
      ALL_IDS.splice(0, ALL_IDS.length, ...ids.filter((id) => !/parse|embed|rerank|reward|safety|guard|retriev|tts|asr|ocr|vision|vl\b/i.test(id)));
      if (!ids.length) return;
      for (const role of ['vision', 'agent', 'fast'] as const) {
        const env = { vision: process.env.ATLAS_VISION_MODEL, agent: process.env.ATLAS_AGENT_MODEL, fast: process.env.ATLAS_FAST_MODEL }[role];
        const ranked: string[] = [];
        const usable = ids.filter((id) => !/parse|embed|rerank|reward|safety|guard|retriev|tts|asr|ocr/i.test(id));
        const newest = [...usable].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const re of PROVIDER.prefer![role]) for (const id of newest) if (re.test(id) && !ranked.includes(id)) ranked.push(id);
        ALTS[role] = ranked;
        if (env || ids.includes(MODELS[role])) continue;
        if (ranked[0]) MODELS[role] = ranked[0];
      }
    } catch { /* keep the configured ids */ }
  })();
  return checked;
}

/**
 * The model that writes Hindi and Telugu. Nemotron is tuned for English, so on providers that list
 * them, models trained on Indian languages go first. Override with ATLAS_INDIC_MODEL.
 */
const INDIC_PREFER = [/sarvam-m\b/i, /sarvam/i, /^gemini-flash-latest$/, /gemini-3(\.\d)?-flash$/, /gemma-3-27b/i, /llama-4-maverick/i, /qwen3-235b/i, /llama-3\.3-70b/i];
/** Second opinions for Indian-language work when the first model is overloaded: open-weight models the provider lists. */
export async function indicFallbacks() {
  await ensureModels();
  return ALL_IDS.filter((id) => /gemma-4|gemma-3-27b|llama-4-maverick|qwen3-235b/i.test(id)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).slice(0, 2);
}

export async function indicModel() {
  if (process.env.ATLAS_INDIC_MODEL) return process.env.ATLAS_INDIC_MODEL;
  await ensureModels();
  for (const re of INDIC_PREFER) { const id = ALL_IDS.find((x) => re.test(x)); if (id) return id; }
  return MODELS.agent;
}

/** Back-compat for the old name. */
export const TOKEN_FACTORY = PROVIDERS[0].base;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
  tool_calls?: unknown[];
  tool_call_id?: string;
  name?: string;
}

export function hasModel() { return !!PROVIDER; }

const EXHAUSTED = new Map<string, number>();

/** One safe diagnostic line per model call: provider, model, operation, status, duration. Never keys or prompts. */
function trace(op: string, p: Provider, model: string, status: number | string, ms: number) {
  console.log(JSON.stringify({ evt: 'model_call', op, provider: p.id, base: new URL(p.base).host, model, status, ms }));
}

export async function chat(body: Record<string, unknown>) {
  const op = String(body.op || 'chat');
  const perModel = Number(body.timeout_ms) || 0;
  const preferred = Array.isArray(body.fallbacks) ? (body.fallbacks as string[]) : [];
  delete body.op; delete body.timeout_ms; delete body.fallbacks;
  if (!PROVIDER) throw new HttpError(503, 'No model key is set on the server');
  await ensureModels();
  // Callers pass the id they read earlier; map a retired id to its live replacement.
  for (const role of ['vision', 'agent', 'fast'] as const) if (body.model === configured[role]) body.model = MODELS[role];
  // Overloaded (503), rate-limited (429) or retired (404): try the next live model for the role.
  // Gemini 3.x thinks at length by default; structured work here needs speed more than depth.
  if (PROVIDER.id === 'gemini' && body.reasoning_effort === undefined) body.reasoning_effort = 'low';
  const role = (['agent', 'vision', 'fast'] as const).find((k) => body.model === MODELS[k]) ?? 'agent';
  // Overloaded (503), rate-limited or out of quota (429), retired (404): try the next live model,
  // then any other provider that has a key. Each model has its own quota on free tiers.
  const plan: { p: Provider; model: string }[] = [...new Set([String(body.model), ...preferred, ...ALTS[role]])].slice(0, 6).map((model) => ({ p: PROVIDER!, model }));
  for (const other of PROVIDERS) if (other.key && other !== PROVIDER) plan.push({ p: other, model: other[role] });
  let last = '', lastStatus = 0;
  // Models that just said "quota used up" are skipped for a while (per warm instance).
  const live = plan.filter((x) => (EXHAUSTED.get(`${x.p.id}:${x.model}`) ?? 0) < Date.now());
  if (live.length) plan.splice(0, plan.length, ...live);
  for (let i = 0; i < plan.length; i++) {
    const { p, model } = plan[i];
    const payload: Record<string, unknown> = { ...body, model };
    // Only Gemini's own models take reasoning_effort; Gemma on the same API rejects it.
    if (p.id !== 'gemini' || /^gemma/i.test(model)) delete payload.reasoning_effort;
    // Nemotron 3.x reasons at length by default (minutes on long JSON); Nayan needs fast, structured
    // answers, so thinking is off unless a caller asks for it. NIM / vLLM read chat_template_kwargs.
    if ((p.id === 'nvidia' || p.id === 'nebius') && payload.chat_template_kwargs === undefined) payload.chat_template_kwargs = { enable_thinking: false };
    // Free endpoints occasionally stall a request for minutes: give up on that model and try the next.
    const limit = perModel || (Number(body.max_tokens ?? 1000) <= 1200 ? 22_000 : 120_000);
    let r: Response;
    const t0 = Date.now();
    try {
      r = await fetch(`${p.base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(limit),
      });
    } catch (err) {
      lastStatus = 504;
      last = `${p.label} ${model}: no reply in ${limit / 1000} s (${err instanceof Error ? err.name : 'error'})`;
      trace(op, p, model, 'timeout', Date.now() - t0);
      // A model that stalls once is probably overloaded: skip it for a few minutes on this instance.
      EXHAUSTED.set(`${p.id}:${model}`, Date.now() + 3 * 60 * 1000);
      continue;
    }
    trace(op, p, model, r.status, Date.now() - t0);
    if (r.ok) { const j = await r.json(); j.servedBy = `${p.label} · ${model}`; j.servedMs = Date.now() - t0; j.servedProvider = p.id; return j; }
    lastStatus = r.status;
    last = providerDetail(`${p.label} ${model}`, r.status, await r.text());
    if (r.status === 429) EXHAUSTED.set(`${p.id}:${model}`, Date.now() + 15 * 60 * 1000);
    if (r.status === 503) EXHAUSTED.set(`${p.id}:${model}`, Date.now() + 3 * 60 * 1000);
    if (![404, 429, 500, 503].includes(r.status)) break;
    if (r.status !== 429 && i === 0) await new Promise((res) => setTimeout(res, 600));
  }
  // A refused input (400) says something about one request. Anything else means no model can answer.
  if (lastStatus !== 400) await notice(`no model answered, last status ${lastStatus}`);
  throw new HttpError(503, lastStatus === 429 ? 'The AI models are out of quota for now. Try again later.' : 'The AI models did not answer. Try again in a minute.', last);
}

export async function tavily(query: string, who: string, maxResults = 4) {
  const key = process.env.TAVILY_API_KEY;
  if (!key) return { results: [] as TavilyResult[], answer: null as string | null };
  await use('search', who);
  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, max_results: maxResults, search_depth: 'basic', include_answer: false }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!r.ok) throw new HttpError(502, 'The web search did not answer.', `Tavily ${r.status}`);
  const j = await r.json();
  return { results: (j.results || []) as TavilyResult[], answer: (j.answer as string) || null };
}

export interface TavilyResult { title: string; url: string; content: string; score?: number }

/** Pull the first JSON object out of a model reply, tolerating code fences and thinking text. */
export function extractJson<T>(text: string): T {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(json)?/g, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  try { return JSON.parse(cleaned.slice(start, end + 1)) as T; }
  catch { throw new HttpError(502, 'The model sent an answer that could not be read. Try again.', start < 0 ? 'no JSON in the reply' : 'broken JSON in the reply'); }
}
