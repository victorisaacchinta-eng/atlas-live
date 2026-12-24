/**
 * What a visitor sees when something fails, and what we hear about it.
 *
 * HttpError.message is written for the visitor. `detail` (provider, status, code) goes to the log.
 * Neither the log nor an alert holds what a person typed, pasted or photographed: messages of unexpected
 * errors can quote their input, so only the error type and the place in our code are kept.
 */
export class HttpError extends Error {
  status: number;
  detail?: string;
  constructor(status: number, msg: string, detail?: string) { super(msg); this.status = status; this.detail = detail; }
}

const QUIET = 60 * 60 * 1000;
const sent = new Map<string, number>();

/** One line to ALERT_URL (an ntfy topic, or anything that takes a plain text POST). The same line at most once an hour. */
export async function notice(text: string) {
  const line = `Nayan (${process.env.VERCEL_ENV || 'local'}): ${text}`;
  console.error(JSON.stringify({ evt: 'alert', line }));
  const url = process.env.ALERT_URL;
  if (!url || Date.now() - (sent.get(line) ?? 0) < QUIET) return;
  sent.set(line, Date.now());
  try { await fetch(url, { method: 'POST', body: line, signal: AbortSignal.timeout(2500) }); }
  catch { console.error(JSON.stringify({ evt: 'alert_not_sent' })); }
}

function crash(err: unknown) {
  const e = err instanceof Error ? err : new Error();
  const stack = (e.stack ?? '').replace(e.message, '');
  const at = /[\\/]api[\\/]([\w-]+\.[cm]?[jt]s):(\d+)/.exec(stack);
  return notice(`${e.name} at ${at ? `${at[1]}:${at[2]}` : 'unknown place'}`);
}

/** The provider's status and error code. Its message only where it is about the key, the quota or an outage, never about the input. */
export function providerDetail(who: string, status: number, body: string) {
  let e: { code?: unknown; type?: unknown; status?: unknown; message?: unknown } = {};
  try { const j = JSON.parse(body); e = (Array.isArray(j) ? j[0] : j)?.error ?? {}; } catch { /* not JSON */ }
  const code = [e.code, e.type, e.status].filter((x) => x !== undefined && x !== null && x !== status).join(' ').slice(0, 80);
  const about = [401, 402, 403, 404, 429].includes(status) || status >= 500;
  return `${who} ${status} ${code}${about && typeof e.message === 'string' ? `: ${e.message.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`.trim();
}

export async function send(res: { status: (n: number) => { json: (b: unknown) => void } }, err: unknown) {
  if (err instanceof HttpError) {
    if (err.detail) console.error(JSON.stringify({ evt: 'error', status: err.status, detail: err.detail }));
    res.status(err.status).json({ error: err.message });
    return;
  }
  // Vercel's body parser throws its own 400 when the body is not JSON.
  if ((err as { statusCode?: number } | null)?.statusCode === 400) { res.status(400).json({ error: 'The request is not valid JSON.' }); return; }
  await crash(err);
  res.status(500).json({ error: 'Something went wrong on our side. Try again in a minute.' });
}
