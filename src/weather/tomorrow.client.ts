import { Injectable, Logger } from '@nestjs/common';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';
import { FileCache } from '../common/file-cache';
import { addDays, hourKey, MINUTE, parseIsoUtc } from '../common/time';
import { AppConfig } from '../config/app-config';

/**
 * Tomorrow.io (chave em TOMORROW_API_KEY, enviada como ?apikey=).
 *  - Previsão horária: POST /v4/timelines (passo 1h, de agora até nowPlus{TOMORROW_FORECAST_HOURS}h),
 *    campos rainIntensity (mm/h) e precipitationProbability (%). Mesma chamada do notam_tw/sources.py.
 *  - Climate normals: POST /v4/historical/normals (só passo 1d, datas MM-DD, até 365 dias por pedido).
 *    Chuva: precipitationAccumulationSum (média do total diário) e os percentis P5/P50/P95 do total diário.
 */

const BASE = 'https://api.tomorrow.io/v4';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NORMAL_FIELDS = [
  'precipitationAccumulationSum',
  'precipitationAccumulationSumP5',
  'precipitationAccumulationSumP50',
  'precipitationAccumulationSumP95',
];

export interface TomorrowHour {
  time: Date;
  rainIntensity: number | null;
  precipitationProbability: number | null; // 0-100
}

export interface DailyNormal {
  monthDay: string; // MM-DD
  mean: number | null;
  p5: number | null;
  p50: number | null;
  p95: number | null;
}

export class TomorrowError extends Error {}

/** Contagem de requests à Tomorrow.io (limites do plano: 2000/hora e 10000/dia). */
export interface TomorrowStats {
  requests: number; // HTTP feitos desde que a API subiu
  cacheHits: number;
  errors: number;
  rateLimited: number; // respostas 429
  lastHour: number;
  last24h: number;
}

export const TOMORROW_LIMITS = { hour: 2000, day: 10000 };

type Timelines = { data?: { timelines?: { timestep?: string; intervals?: { startTime: string; values: Record<string, unknown> }[] }[] } };

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function parseTimelines(raw: Timelines): TomorrowHour[] {
  const tls = raw.data?.timelines ?? [];
  const tl = tls.find((t) => t.timestep === '1h') ?? tls[0];
  return (tl?.intervals ?? []).map((i) => ({
    time: parseIsoUtc(i.startTime),
    rainIntensity: num(i.values?.rainIntensity),
    precipitationProbability: num(i.values?.precipitationProbability),
  }));
}

export function parseNormals(raw: Timelines): DailyNormal[] {
  const tl = raw.data?.timelines?.[0];
  return (tl?.intervals ?? []).map((i) => ({
    monthDay: String(i.startTime).slice(-5), // "MM-DD" (ou ISO terminado em MM-DD)
    mean: num(i.values?.precipitationAccumulationSum),
    p5: num(i.values?.precipitationAccumulationSumP5),
    p50: num(i.values?.precipitationAccumulationSumP50),
    p95: num(i.values?.precipitationAccumulationSumP95),
  }));
}

/** Pedidos MM-DD que cobrem os dias pedidos, sem atravessar a virada do ano (cada pedido <= 365 dias). */
export function normalsRanges(monthDays: string[]): [string, string][] {
  const uniq = [...new Set(monthDays)].sort();
  if (!uniq.length) return [];
  // dezembro e janeiro na mesma malha: um pedido para cada lado da virada do ano
  const hasDec = uniq.some((d) => d.startsWith('12-'));
  const hasJan = uniq.some((d) => d.startsWith('01-'));
  if (hasDec && hasJan && uniq.length < 200) {
    const late = uniq.filter((d) => d >= '07-01');
    const early = uniq.filter((d) => d < '07-01');
    return [
      [late[0], late[late.length - 1]],
      [early[0], early[early.length - 1]],
    ];
  }
  return [[uniq[0], uniq[uniq.length - 1]]];
}

@Injectable()
export class TomorrowClient {
  private readonly log = new Logger(TomorrowClient.name);
  private readonly cache: FileCache;
  private nextSlot = 0;
  /** horários (ms) das requests das últimas 24 h; gravados em disco para sobreviver a reinício/deploy */
  private calls: number[] = [];
  private readonly callsFile: string;
  private counters = { requests: 0, cacheHits: 0, errors: 0, rateLimited: 0 };

  constructor(private readonly config: AppConfig) {
    this.cache = new FileCache(`${config.cacheDir}/tomorrow`);
    this.callsFile = path.join(config.cacheDir, 'tomorrow', 'requests.log');
    this.loadCalls();
  }

  stats(now = Date.now()): TomorrowStats {
    this.prune(now);
    return {
      ...this.counters,
      lastHour: this.calls.filter((t) => t > now - 3_600_000).length,
      last24h: this.calls.length,
    };
  }

  private prune(now: number): void {
    const cut = now - 86_400_000;
    if (this.calls.length && this.calls[0] <= cut) this.calls = this.calls.filter((t) => t > cut);
  }

  private loadCalls(): void {
    try {
      if (!existsSync(this.callsFile)) return;
      const cut = Date.now() - 86_400_000;
      this.calls = readFileSync(this.callsFile, 'utf-8')
        .split('\n')
        .map(Number)
        .filter((t) => Number.isFinite(t) && t > cut);
      writeFileSync(this.callsFile, this.calls.map((t) => `${t}\n`).join('')); // compacta: só as últimas 24 h
      this.log.log(`Tomorrow.io: ${this.stats().lastHour} requests na última hora, ${this.calls.length} nas últimas 24 h (de ${this.callsFile})`);
    } catch (e) {
      this.log.warn(`não consegui ler ${this.callsFile}: ${(e as Error).message}`);
    }
  }

  private recordCall(): void {
    const now = Date.now();
    this.calls.push(now);
    this.counters.requests++;
    try {
      mkdirSync(path.dirname(this.callsFile), { recursive: true });
      appendFileSync(this.callsFile, `${now}\n`);
    } catch {
      /* contagem em memória continua valendo */
    }
  }

  get enabled(): boolean {
    return !!this.config.tomorrow.key;
  }

  /** Fim da previsão horária da Tomorrow.io (agora + TOMORROW_FORECAST_HOURS). */
  horizon(now = new Date()): Date {
    return new Date(now.getTime() + this.config.tomorrow.forecastHours * 60 * MINUTE);
  }

  /** Previsão horária (hourKey -> hora). Cache de TOMORROW_CACHE_MIN minutos por aeroporto. */
  async forecast(icao: string, lat: number, lon: number): Promise<Map<number, TomorrowHour>> {
    const { forecastHours, cacheMinutes } = this.config.tomorrow;
    const key = `timelines_${icao}.json`;
    let raw = await this.cache.get(key, cacheMinutes * MINUTE);
    if (raw) this.counters.cacheHits++;
    if (!raw) {
      raw = await this.post(`/timelines ${icao}`, '/timelines', {
        location: `${lat},${lon}`,
        fields: ['rainIntensity', 'precipitationProbability'],
        units: 'metric',
        timesteps: ['1h'],
        startTime: 'now',
        endTime: `nowPlus${forecastHours}h`,
      });
      await this.cache.set(key, raw);
    }
    return new Map(parseTimelines(JSON.parse(raw)).map((h) => [hourKey(h.time), h]));
  }

  /** Normais diárias de chuva (MM-DD -> normal). Não mudam: cache em disco sem validade. */
  async normals(icao: string, lat: number, lon: number, monthDays: string[]): Promise<Map<string, DailyNormal>> {
    const out = new Map<string, DailyNormal>();
    for (const [start, end] of normalsRanges(monthDays)) {
      const key = `normals_${icao}_${start}_${end}.json`;
      let raw = await this.cache.get(key, Infinity);
      if (raw) this.counters.cacheHits++;
      if (!raw) {
        raw = await this.post(`/historical/normals ${icao} ${start}..${end}`, '/historical/normals', {
          location: `${lat},${lon}`,
          fields: NORMAL_FIELDS,
          timesteps: ['1d'],
          startDate: start,
          endDate: end,
          units: 'metric',
        });
        await this.cache.set(key, raw);
      }
      for (const n of parseNormals(JSON.parse(raw))) out.set(n.monthDay, n);
    }
    return out;
  }

  /** Espaça as chamadas para no máximo TOMORROW_RPS por segundo (vale para todas as chamadas em paralelo). */
  private async throttle(): Promise<void> {
    const gap = 1000 / Math.max(0.1, this.config.tomorrow.rps);
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + gap;
    if (slot > now) await sleep(slot - now);
  }

  private async post(label: string, path: string, body: unknown): Promise<string> {
    if (!this.enabled) throw new TomorrowError('TOMORROW_API_KEY não configurada');
    const url = `${BASE}${path}?apikey=${encodeURIComponent(this.config.tomorrow.key)}`;
    let resp: Response;
    let text: string;
    for (let attempt = 0; ; attempt++) {
      await this.throttle();
      resp = await fetch(url, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'accept-encoding': 'gzip, deflate' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      text = await resp.text();
      this.recordCall();
      if (resp.status === 429) this.counters.rateLimited++;
      const st = this.stats();
      this.log.log(
        `Tomorrow.io ${label} -> HTTP ${resp.status} | request #${st.requests} desde o início | ` +
          `última hora ${st.lastHour}/${TOMORROW_LIMITS.hour} | 24 h ${st.last24h}/${TOMORROW_LIMITS.day}`,
      );
      // 429 por segundo: espera (Retry-After ou 1s, 2s, 4s) e tenta de novo; limite por hora/dia não adianta insistir
      if (resp.status !== 429 || attempt >= 3) break;
      const retryAfter = Number(resp.headers.get('retry-after'));
      if (retryAfter > 10) break; // espera longa = limite por hora/dia
      const wait = retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
      this.log.warn(`Tomorrow.io ${path} 429, nova tentativa em ${wait} ms`);
      await sleep(wait);
    }
    if (!resp.ok) {
      this.counters.errors++;
      this.log.error(`Tomorrow.io ${path} ${resp.status}: ${text.slice(0, 300)}`);
      throw new TomorrowError(resp.status === 429 ? 'limite de requests da Tomorrow.io atingido' : `HTTP ${resp.status}`);
    }
    return text;
  }
}

/** Normal do dia; se faltar (ex.: 02-29 ou fim de intervalo exclusivo), usa o dia vizinho mais próximo. */
export function normalFor(normals: Map<string, DailyNormal>, monthDay: string): DailyNormal | null {
  const exact = normals.get(monthDay);
  if (exact) return exact;
  const base = new Date(Date.UTC(2001, +monthDay.slice(0, 2) - 1, +monthDay.slice(3, 5)));
  for (let d = 1; d <= 3; d++) {
    for (const s of [-d, d]) {
      const x = addDays(base, s);
      const md = `${String(x.getUTCMonth() + 1).padStart(2, '0')}-${String(x.getUTCDate()).padStart(2, '0')}`;
      const n = normals.get(md);
      if (n) return n;
    }
  }
  return null;
}
