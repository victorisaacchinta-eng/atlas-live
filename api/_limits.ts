import { createHmac } from 'node:crypto';
import postgres from 'postgres';
import { HttpError, notice } from './_errors.js';

/**
 * Daily limits for everything that uses a model, a search or a voice: a share per person and a total for everyone.
 *
 * The counts live in Postgres (DATABASE_URL), so all server instances see the same number. Without a
 * database, or while it can't be reached, each instance counts for itself, so the desk keeps working.
 * A person is a keyed hash of the network address, never the address itself. Rows older than a week go.
 *
 *   LIMITS   override, "name=per person/everyone", e.g. LIMITS=ai=120/600,search=20/40,voice=8/30
 *   AI_OFF   1 switches all of it off (redeploy to apply). Alerts, guidance and crew messages use no AI.
 */
type Name = 'ai' | 'search' | 'voice';
const DAILY: Record<Name, [person: number, everyone: number]> = { ai: [120, 600], search: [20, 40], voice: [8, 30] };
for (const [, name, person, everyone] of (process.env.LIMITS ?? '').matchAll(/(ai|search|voice)=(\d+)\/(\d+)/g)) DAILY[name as Name] = [+person, +everyone];
const OFF = /^(1|on|true|yes)$/i.test(process.env.AI_OFF ?? '');

const STILL = 'Alerts, guidance and crew messages still work.';
const USED: Record<Name, string> = {
  ai: `Today's AI limit is used up. ${STILL} AI is back after midnight (IST).`,
  search: "Today's web searches are used up. They are back after midnight (IST).",
  voice: "Today's voice notes are used up. Read the message aloud for now. They are back after midnight (IST).",
};

const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

/** Vercel sets x-forwarded-for itself, so a caller can't choose it. An IPv6 home (a /64) is one person. */
export function person(req: unknown) {
  const h = (req as { headers?: Record<string, string | string[] | undefined> }).headers?.['x-forwarded-for'];
  let ip = String(Array.isArray(h) ? h[0] : h ?? '').split(',')[0].trim() || 'local';
  if (ip.includes(':') && !ip.includes('.')) {
    const [head, tail] = ip.split('::');
    const a = head.split(':').filter(Boolean), b = (tail ?? '').split(':').filter(Boolean);
    ip = [...a, ...Array(tail === undefined ? 0 : Math.max(0, 8 - a.length - b.length)).fill('0'), ...b].slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':');
  }
  return createHmac('sha256', process.env.DATABASE_URL || 'local').update(ip).digest('hex').slice(0, 20);
}

let sql: ReturnType<typeof postgres> | undefined;
let ready: Promise<unknown> | undefined;
let retryAt = 0;

function connect() {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.delete('channel_binding'); // a libpq setting; this client would send it on as a server setting
  sql = postgres(url.href, { max: 2, prepare: false, connect_timeout: 4, idle_timeout: 20, onnotice: () => {} });
  ready = sql`create table if not exists usage_counts (day date not null, name text not null, n integer not null, primary key (day, name))`;
}

/** Adds one to the person, and to the total only while the person is inside their share. */
async function countInDatabase(day: string, name: string, who: string, share: number) {
  if (!sql) connect();
  await ready;
  const [r] = await sql!<{ mine: number; all: number | null }[]>`
    with p as (
      insert into usage_counts values (${day}, ${`${name}:${who}`}, 1)
      on conflict (day, name) do update set n = usage_counts.n + 1 returning n
    ), t as (
      insert into usage_counts select ${day}::date, ${name}, 1 from p where p.n <= ${share}
      on conflict (day, name) do update set n = usage_counts.n + 1 returning n
    )
    select p.n as mine, (select n from t) as all from p`;
  if (r.all === 1) await sql!`delete from usage_counts where day < ${day}::date - 7`;
  return r;
}

const memory = new Map<string, number>();
function countHere(day: string, name: string, who: string, share: number) {
  for (const k of memory.keys()) if (!k.startsWith(day)) memory.delete(k);
  const add = (k: string) => { const n = (memory.get(k) ?? 0) + 1; memory.set(k, n); return n; };
  const mine = add(`${day}:${name}:${who}`);
  return { mine, all: mine <= share ? add(`${day}:${name}`) : null };
}

/** Counts one use, or throws the friendly text when today's share or total is used up. */
export async function use(name: Name, who: string) {
  if (OFF) throw new HttpError(429, `The AI part is switched off right now. ${STILL}`);
  const [share, everyone] = DAILY[name];
  // Previews count apart from the live site.
  const key = `nayan-${process.env.VERCEL_ENV ?? 'local'}:${name}`;
  let r: { mine: number; all: number | null } | undefined;
  if (process.env.DATABASE_URL && Date.now() >= retryAt) {
    try { r = await countInDatabase(today(), key, who, share); }
    catch (err) {
      console.error(JSON.stringify({ evt: 'limits_database', error: err instanceof Error ? err.name : 'error', code: (err as { code?: string }).code }));
      retryAt = Date.now() + 60_000;
      void sql?.end({ timeout: 0 }).catch(() => {});
      sql = undefined;
    }
  }
  r ??= countHere(today(), key, who, share);
  if (r.all === everyone + 1) await notice(`today's total for ${name} is used up`);
  if (r.all === null || r.all > everyone) throw new HttpError(429, USED[name]);
}
