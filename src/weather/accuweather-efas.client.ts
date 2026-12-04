import { Injectable, Logger } from '@nestjs/common';
import { XMLParser } from 'fast-xml-parser';
import { FileCache } from '../common/file-cache';
import { addDays, HOUR, hourKey, startOfUtcDay, ymdUtc } from '../common/time';
import { AppConfig } from '../config/app-config';

/**
 * AccuWeather EFAS: previsão horária por ICAO, até 90 dias à frente.
 *   GET {ACCUWEATHER_EFAS_URL}/[MM/DD/YYYY-MM/DD/YYYY]:ABAHM:<ICAO>
 * Datas inclusivas, pedido em janelas de EFAS_WINDOW_DAYS (30) dias. Resposta em XML, horários em GMT.
 * Chuva: <Hourly_Water_Equivalent units="mm"> = precipitação na hora (mm/h).
 * Estação desconhecida: XML sem <Body> (não adianta tentar de novo).
 */

export interface EfasHour {
  time: Date; // início da hora (UTC)
  precipMm: number | null; // Hourly_Water_Equivalent
  text: string; // Hourly_Weather_Text
  code: number | null; // Hourly_Numeric_Weather_Code
}

export interface EfasForecast {
  icao: string;
  hours: Map<number, EfasHour>; // hourKey -> hora
  errors: string[];
}

export class EfasStationNotFound extends Error {}

const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true });

/** XML da EFAS -> horas. Lança EfasStationNotFound quando não há <Body>. */
export function parseEfasXml(xml: string): EfasHour[] {
  const doc = parser.parse(xml) as { AccuWeather?: { Body?: { Period?: unknown } } };
  const body = doc.AccuWeather?.Body;
  if (!body || typeof body !== 'object') throw new EfasStationNotFound('resposta sem <Body> (estação não encontrada)');
  const raw = body.Period;
  const periods = (Array.isArray(raw) ? raw : raw ? [raw] : []) as Record<string, unknown>[];
  const num = (v: unknown) => {
    const n = Number(String(v ?? '').trim());
    return String(v ?? '').trim() !== '' && Number.isFinite(n) ? n : null;
  };
  const out: EfasHour[] = [];
  for (const p of periods) {
    const time = parseEfasTime(String(p['Time_of_Weather'] ?? ''));
    if (!time) continue;
    out.push({
      time,
      precipMm: num(p['Hourly_Water_Equivalent']),
      text: String(p['Hourly_Weather_Text'] ?? ''),
      code: num(p['Hourly_Numeric_Weather_Code']),
    });
  }
  return out;
}

/** "2026-12-31 01:00 GMT" -> Date UTC. */
export function parseEfasTime(s: string): Date | null {
  const m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])) : null;
}

/** Janelas inclusivas de `step` dias cobrindo [start, end] (datas UTC). */
export function dateWindows(start: Date, end: Date, step: number): [Date, Date][] {
  const out: [Date, Date][] = [];
  let cur = startOfUtcDay(start);
  const last = startOfUtcDay(end);
  while (cur <= last) {
    const stop = new Date(Math.min(addDays(cur, step - 1).getTime(), last.getTime()));
    out.push([cur, stop]);
    cur = addDays(stop, 1);
  }
  return out;
}

const mdy = (d: Date) =>
  `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`;

export function efasUrl(base: string, icao: string, start: Date, end: Date): string {
  return `${base}/[${mdy(start)}-${mdy(end)}]:ABAHM:${icao}`;
}

@Injectable()
export class AccuWeatherEfasClient {
  private readonly log = new Logger(AccuWeatherEfasClient.name);
  private readonly cache: FileCache;

  constructor(private readonly config: AppConfig) {
    this.cache = new FileCache(`${config.cacheDir}/efas`);
  }

  /** Último dia coberto pela previsão (hoje + EFAS_MAX_DAYS). */
  horizon(now = new Date()): Date {
    return addDays(startOfUtcDay(now), this.config.efas.maxDays);
  }

  /** Previsão horária do aeroporto entre as datas (limitada de hoje até o horizonte). */
  async forecast(icao: string, from: Date, to: Date, now = new Date()): Promise<EfasForecast> {
    const { url, windowDays } = this.config.efas;
    const start = new Date(Math.max(startOfUtcDay(from).getTime(), startOfUtcDay(now).getTime()));
    const end = new Date(Math.min(startOfUtcDay(to).getTime(), this.horizon(now).getTime()));
    const hours = new Map<number, EfasHour>();
    const errors: string[] = [];
    if (start > end) return { icao, hours, errors };
    for (const [a, b] of dateWindows(start, end, windowDays)) {
      try {
        for (const h of parseEfasXml(await this.fetchXml(url, icao, a, b))) hours.set(hourKey(h.time), h);
      } catch (e) {
        const msg = `${icao} ${ymdUtc(a)}..${ymdUtc(b)}: ${(e as Error).message}`;
        this.log.warn(`AccuWeather EFAS ${msg}`);
        errors.push(msg);
        if (e instanceof EfasStationNotFound) break;
      }
    }
    return { icao, hours, errors };
  }

  private async fetchXml(base: string, icao: string, start: Date, end: Date): Promise<string> {
    const key = `${icao}_${ymdUtc(start)}_${ymdUtc(end)}.xml`;
    const maxAge = this.config.efas.cacheHours * HOUR;
    const hit = await this.cache.get(key, maxAge);
    if (hit) return hit;
    const resp = await fetch(efasUrl(base, icao, start, end), { signal: AbortSignal.timeout(this.config.efas.timeoutMs) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const xml = decodeXml(Buffer.from(await resp.arrayBuffer()));
    parseEfasXml(xml); // valida antes de gravar no cache (lança se a estação não existe)
    await this.cache.set(key, xml);
    return xml;
  }
}

/** O XML vem declarado como ISO-8859-13; só o texto do tempo usa acentos, então latin1 serve de reserva. */
function decodeXml(buf: Buffer): string {
  try {
    return new TextDecoder('iso-8859-13').decode(buf);
  } catch {
    return buf.toString('latin1');
  }
}
