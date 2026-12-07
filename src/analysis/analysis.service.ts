import { Injectable, Logger } from '@nestjs/common';
import { Airport, AirportsService } from '../airports/airports.service';
import { isoUtc, localMonthDay, mapLimit, parseIsoUtc } from '../common/time';
import { AppConfig } from '../config/app-config';
import { LegRequest, LegResult, NotamClient } from '../notam/notam.client';
import { Flight, parseSchedule, readRows } from '../schedule/schedule.parser';
import { AccuWeatherEfasClient, EfasHour } from '../weather/accuweather-efas.client';
import { WET_RUNWAY } from '../weather/rain-rules';
import { DailyNormal, normalFor, TOMORROW_LIMITS, TomorrowClient, TomorrowHour } from '../weather/tomorrow.client';
import { AirportGap, AnalysisResult, LegAssessment } from './analysis.types';
import { climatologyFor, forecastIn, probabilityIn, weatherStatus } from './assess';
import { closureWindows } from './windows';

/** Cabeceiras de uma pista sem sufixo L/R/C: "17L/35R" -> ["17", "35"]. */
function ends(rwy: string): string[] {
  return rwy.toUpperCase().replace(/^RWY\s*/, '').split('/').map((e) => e.trim().replace(/[LRC]$/, '')).filter(Boolean);
}

/**
 * Mantém só os NOTAMs de pista fechada (RUNWAY_CLOSED) que citam a pista `rwy` (qualquer cabeceira).
 * Aeródromo fechado e fechamento sem pista identificada ficam de fora. Sem NOTAM restante, a perna não é afetada.
 */
function onlyRunway(r: LegResult, rwy: string | undefined): LegResult {
  if (!rwy || r.status !== 'ok') return r;
  const want = ends(rwy);
  const notams = r.notams.filter((n) => n.category === 'RUNWAY_CLOSED' && n.runways.some((x) => ends(x).some((e) => want.includes(e))));
  return { ...r, notams, restricted: notams.length > 0, no_runway: notams.length > 0 && r.no_runway };
}

interface Leg extends LegRequest {
  flight: Flight;
  at: Airport;
  otherAt: Airport;
}

interface AirportWeather {
  efas?: Map<number, EfasHour>;
  tomorrow?: Map<number, TomorrowHour>;
  normals?: Map<string, DailyNormal>;
}

export interface AnalyzeOptions {
  from?: Date;
  to?: Date;
  now?: Date;
}

/**
 * Malha -> pernas (decolagem na origem no STD, pouso no destino no STA) -> NOTAMs de pista fechada
 * (notam_schedule) -> nas pernas afetadas, chuva na interseção NOTAM x voo: previsão AccuWeather (mm/h),
 * probabilidade Tomorrow.io (até 15 dias) e probabilidade histórica (climate normals).
 * Meteorologia só é consultada para os aeroportos com perna afetada.
 */
@Injectable()
export class AnalysisService {
  private readonly log = new Logger(AnalysisService.name);

  constructor(
    private readonly config: AppConfig,
    private readonly airports: AirportsService,
    private readonly notams: NotamClient,
    private readonly efas: AccuWeatherEfasClient,
    private readonly tomorrow: TomorrowClient,
  ) {}

  async analyze(data: Buffer, filename: string, opts: AnalyzeOptions = {}): Promise<AnalysisResult> {
    const now = opts.now ?? new Date();
    const schedule = parseSchedule(await readRows(data, filename), (c) => this.airports.find(c), {
      basis: this.config.timeBasis,
      from: opts.from,
      to: opts.to,
    });
    const warnings = [...schedule.warnings];
    const aux = this.config.auxRunways;
    const legs = this.legs(schedule.flights).filter((l) => !aux.size || aux.has(l.airport));
    this.log.log(`${schedule.flights.length} voos, ${legs.length} pernas -> runway-check`);

    const raw = legs.length ? await this.notams.runwayCheck(legs.map(({ id, airport, operation, time }) => ({ id, airport, operation, time }))) : [];
    const results = aux.size ? raw.map((r) => onlyRunway(r, aux.get(r.airport))) : raw;
    const margin = this.config.notam.marginMinutes;
    const affected = legs
      .map((leg, i) => ({ leg, r: results[i] }))
      .filter(({ r }) => r.status === 'ok' && r.restricted)
      .map(({ leg, r }) => ({ leg, r, windows: closureWindows(parseIsoUtc(leg.time), margin, r.notams) }))
      .map((x) => (x.windows.length ? x : { ...x, windows: [{ start: parseIsoUtc(x.leg.time), end: parseIsoUtc(x.leg.time) }] }));

    const t0 = this.tomorrow.stats();
    const weather = await this.weather(affected, now, warnings);
    const t1 = this.tomorrow.stats();
    this.log.log(
      `Tomorrow.io nesta análise: ${t1.requests - t0.requests} requests, ${t1.cacheHits - t0.cacheHits} do cache, ` +
        `${t1.errors - t0.errors} erros (${t1.rateLimited - t0.rateLimited} por limite 429) | ` +
        `última hora ${t1.lastHour}/${TOMORROW_LIMITS.hour} | 24 h ${t1.last24h}/${TOMORROW_LIMITS.day}`,
    );
    const threshold = this.config.tomorrow.normalsThresholdMm;

    const restricted: LegAssessment[] = affected.map(({ leg, r, windows }) => {
      const w = weather.get(leg.airport) ?? {};
      const time = parseIsoUtc(leg.time);
      const md = localMonthDay(time, leg.at.tz);
      const forecast = forecastIn(windows, w.efas);
      const probability = probabilityIn(windows, w.tomorrow);
      return {
        flight: leg.flight.flight,
        date: leg.flight.date,
        operation: leg.operation,
        airport: leg.airport,
        iata: leg.at.iata,
        other: leg.otherAt.icao,
        time,
        severity: r.severity,
        noRunway: r.no_runway,
        openRunways: r.open_runways ?? [],
        notams: r.notams.map((n) => ({
          number: n.number,
          category: n.category,
          description: n.description,
          severity: n.severity,
          runways: n.runways,
          conditional: n.closure?.type === 'conditional',
          operations: n.closure?.operations ?? null,
        })),
        windows,
        forecast,
        probability,
        climatology: climatologyFor(w.normals ? normalFor(w.normals, md) : null, md, threshold),
        status: weatherStatus(forecast, probability),
      };
    });
    restricted.sort((a, b) => a.time.getTime() - b.time.getTime() || a.flight.localeCompare(b.flight));

    // reduce em vez de Math.min(...): a malha tem dezenas de milhares de horários
    let first = Infinity;
    let last = -Infinity;
    for (const f of schedule.flights) {
      first = Math.min(first, f.std.getTime());
      last = Math.max(last, f.sta.getTime());
    }
    return {
      filename,
      tomorrowUsage: {
        requests: t1.requests - t0.requests,
        cacheHits: t1.cacheHits - t0.cacheHits,
        errors: t1.errors - t0.errors,
        rateLimited: t1.rateLimited - t0.rateLimited,
        lastHour: t1.lastHour,
        last24h: t1.last24h,
      },
      generatedAt: now,
      period: schedule.flights.length ? { from: new Date(first), to: new Date(last) } : null,
      flights: schedule.flights.length,
      legs: legs.length,
      restricted,
      notamGaps: this.gaps(results),
      warnings,
      params: {
        marginMinutes: margin,
        timeBasis: this.config.timeBasis.toUpperCase(),
        wetRunwayMmH: WET_RUNWAY,
        normalsThresholdMm: threshold,
        auxRunways: [...aux].map(([icao, rwy]) => `${icao} ${rwy}`),
        efasHorizon: this.efas.horizon(now),
        tomorrowHorizon: this.tomorrow.enabled ? this.tomorrow.horizon(now) : null,
      },
    };
  }

  private legs(flights: Flight[]): Leg[] {
    return flights.flatMap((f, i) => [
      { id: `${i}|D`, airport: f.origin.icao, operation: 'departure' as const, time: isoUtc(f.std), flight: f, at: f.origin, otherAt: f.destination },
      { id: `${i}|A`, airport: f.destination.icao, operation: 'arrival' as const, time: isoUtc(f.sta), flight: f, at: f.destination, otherAt: f.origin },
    ]);
  }

  /** Meteorologia dos aeroportos com perna afetada (até 4 aeroportos em paralelo). Falhas viram avisos. */
  private async weather(
    affected: { leg: Leg; windows: { start: Date; end: Date }[] }[],
    now: Date,
    warnings: string[],
  ): Promise<Map<string, AirportWeather>> {
    const byAirport = new Map<string, { at: Airport; starts: number[]; ends: number[]; monthDays: string[] }>();
    for (const { leg, windows } of affected) {
      const e = byAirport.get(leg.airport) ?? { at: leg.at, starts: [], ends: [], monthDays: [] };
      e.starts.push(...windows.map((w) => w.start.getTime()));
      e.ends.push(...windows.map((w) => w.end.getTime()));
      e.monthDays.push(localMonthDay(parseIsoUtc(leg.time), leg.at.tz));
      byAirport.set(leg.airport, e);
    }
    const tomorrowEnd = this.tomorrow.horizon(now).getTime();
    if (!this.tomorrow.enabled && byAirport.size) {
      warnings.push('TOMORROW_API_KEY não configurada: sem probabilidade de previsão nem probabilidade histórica.');
    }

    const entries = [...byAirport.entries()];
    const out = new Map<string, AirportWeather>();
    await mapLimit(entries, 4, async ([icao, e]) => {
      const from = new Date(e.starts.reduce((a, b) => Math.min(a, b), Infinity));
      const to = new Date(e.ends.reduce((a, b) => Math.max(a, b), -Infinity));
      const w: AirportWeather = {};
      const coords = e.at.lat !== null && e.at.lon !== null ? { lat: e.at.lat, lon: e.at.lon } : null;

      try {
        const f = await this.efas.forecast(icao, from, to, now);
        w.efas = f.hours;
        if (f.errors.length) warnings.push(`AccuWeather ${f.errors.join('; ')}`);
      } catch (err) {
        warnings.push(`AccuWeather ${icao}: ${(err as Error).message}`);
      }

      if (this.tomorrow.enabled && coords) {
        if (from.getTime() < tomorrowEnd && to.getTime() >= now.getTime()) {
          try {
            w.tomorrow = await this.tomorrow.forecast(icao, coords.lat, coords.lon);
          } catch (err) {
            warnings.push(`Tomorrow.io previsão ${icao}: ${(err as Error).message}`);
          }
        }
        try {
          w.normals = await this.tomorrow.normals(icao, coords.lat, coords.lon, e.monthDays);
        } catch (err) {
          warnings.push(`Tomorrow.io normais ${icao}: ${(err as Error).message}`);
        }
      } else if (this.tomorrow.enabled) {
        warnings.push(`${icao}: sem coordenadas no airports.csv (sem dados da Tomorrow.io).`);
      }
      out.set(icao, w);
    });
    return out;
  }

  /** Aeroportos sem dados de NOTAM: o relatório não pode afirmar que estão livres. */
  private gaps(results: LegResult[]): AirportGap[] {
    const map = new Map<string, AirportGap>();
    for (const r of results) {
      if (r.status === 'ok') continue;
      const g = map.get(r.airport) ?? { airport: r.airport, status: r.status, error: r.error ?? 'sem dados de NOTAM', legs: 0 };
      g.legs++;
      map.set(r.airport, g);
    }
    return [...map.values()].sort((a, b) => b.legs - a.legs);
  }
}
