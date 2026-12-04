/** Utilitários de data/hora. Todas as datas internas são instantes UTC (Date). */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface Interval {
  start: Date;
  end: Date;
}

/** Início da hora UTC que contém o instante. */
export function floorHour(d: Date): Date {
  return new Date(Math.floor(d.getTime() / HOUR) * HOUR);
}

/** Chave numérica da hora UTC (para indexar previsões horárias). */
export function hourKey(d: Date): number {
  return Math.floor(d.getTime() / HOUR);
}

/** 2026-12-01T10:00:00Z (sem milissegundos). */
export function isoUtc(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** 01/12 10:00 (UTC). */
export function fmtUtc(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** YYYY-MM-DD da data UTC. */
export function ymdUtc(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Meia-noite UTC da data. */
export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * DAY);
}

/** Interseção de dois intervalos fechados; null se não se tocam. */
export function intersect(a: Interval, b: Interval): Interval | null {
  const start = Math.max(a.start.getTime(), b.start.getTime());
  const end = Math.min(a.end.getTime(), b.end.getTime());
  return start <= end ? { start: new Date(start), end: new Date(end) } : null;
}

/** Une intervalos que se sobrepõem ou se tocam (resultado ordenado). */
export function mergeIntervals(list: Interval[]): Interval[] {
  const sorted = [...list].sort((x, y) => x.start.getTime() - y.start.getTime());
  const out: Interval[] = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.start.getTime() <= last.end.getTime()) {
      if (iv.end.getTime() > last.end.getTime()) last.end = iv.end;
    } else {
      out.push({ start: iv.start, end: iv.end });
    }
  }
  return out;
}

/**
 * Horas UTC (chaves de hourKey) tocadas pelos intervalos. Um instante (start = end) pega a hora que o contém;
 * um intervalo que termina exatamente na virada da hora não pega a hora seguinte.
 */
export function hoursTouched(list: Interval[]): number[] {
  const keys = new Set<number>();
  for (const iv of list) {
    const first = hourKey(iv.start);
    const endMs = iv.end.getTime();
    const last = endMs > iv.start.getTime() && endMs % HOUR === 0 ? endMs / HOUR - 1 : hourKey(iv.end);
    for (let k = first; k <= last; k++) keys.add(k);
  }
  return [...keys].sort((a, b) => a - b);
}

/** Converte data/hora "de parede" num fuso IANA para o instante UTC. */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offset = tzOffsetMs(new Date(guess), tz);
  const first = guess - offset;
  // segunda passada corrige quando o palpite cai do outro lado de uma mudança de horário
  const offset2 = tzOffsetMs(new Date(first), tz);
  return new Date(guess - offset2);
}

/** Deslocamento (ms) do fuso em relação ao UTC no instante dado. */
export function tzOffsetMs(at: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** "MM-DD" da data local no fuso (dia climatológico do aeroporto). */
export function localMonthDay(at: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: '2-digit', day: '2-digit' }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('month')}-${get('day')}`;
}

/** Parse de ISO vindo de APIs: sem offset = UTC. */
export function parseIsoUtc(s: string): Date {
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s.trim());
  return new Date(hasZone ? s : `${s.trim()}Z`);
}

/** Executa fn em cada item com no máximo `limit` em paralelo, preservando a ordem do resultado. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
