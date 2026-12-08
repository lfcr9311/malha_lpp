import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import * as path from 'path';
import { AirportsService } from '../src/airports/airports.service';
import { AnalysisService } from '../src/analysis/analysis.service';
import { hourKey } from '../src/common/time';
import { AppConfig } from '../src/config/app-config';
import { LegRequest, LegResult, NotamClient } from '../src/notam/notam.client';
import { PdfReportService } from '../src/report/pdf-report.service';
import { parseSchedule, readRows } from '../src/schedule/schedule.parser';
import { AccuWeatherEfasClient, EfasHour } from '../src/weather/accuweather-efas.client';
import { DailyNormal, TomorrowClient } from '../src/weather/tomorrow.client';

/**
 * Teste de ponta a ponta SEM rede: malha real (malha.xlsx), NOTAMs, AccuWeather e Tomorrow.io simulados.
 * Gera o PDF em test/output/relatorio-exemplo.pdf para conferência visual.
 */

const ROOT = path.join(__dirname, '..');
const MALHA = path.join(ROOT, 'malha.xlsx');

const env: Record<string, string> = { NOTAM_API_URL: 'http://notam.invalid', NOTAM_MARGIN_MIN: '0', TOMORROW_API_KEY: 'fake', MAIN_RUNWAYS: '', SCHEDULE_UTC_OFFSET: '' };
const config = new AppConfig({ get: (k: string) => env[k] } as never);
const airports = new AirportsService(config);
airports.load(readFileSync(path.join(ROOT, 'data/airports.csv'), 'utf-8'));

// malha.xlsx não vai para o Git (dado da empresa): no CI este bloco é pulado
(existsSync(MALHA) ? describe : describe.skip)('malha.xlsx real', () => {
  it('expande os períodos em voos datados (UTC)', async () => {
    const rows = await readRows(readFileSync(MALHA), 'malha.xlsx');
    const { flights, warnings } = parseSchedule(rows, (c) => airports.find(c), { basis: 'utc' });
    expect(warnings).toEqual([]);
    expect(flights).toHaveLength(24765);
    const f = flights.find((x) => x.flight === 'AD4455' && x.date === '2026-12-01')!;
    expect(f.origin.icao).toBe('SBCF');
    expect(f.destination.icao).toBe('SBSP');
    expect(f.std.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(f.sta.toISOString()).toBe('2026-12-01T01:25:00.000Z');
    // "0.234567" (ter a dom) às 00:45; às segundas o AD4978 vem de outra linha ("1......", 01:10)
    const mon = flights.filter((x) => x.flight === 'AD4978' && x.date === '2026-12-07');
    expect(mon.map((x) => x.std.toISOString())).toEqual(['2026-12-07T01:10:00.000Z']);
    expect(flights.some((x) => x.flight === 'AD4978' && x.date === '2026-12-08' && x.std.getUTCHours() === 0)).toBe(true);
    // chegada no dia seguinte: REC 21:05 -> CGH 00:35
    const late = flights.find((x) => x.flight === 'AD6085' && x.date === '2026-12-01')!;
    expect(late.sta.toISOString()).toBe('2026-12-02T00:35:00.000Z');
  });
});

(existsSync(MALHA) ? describe : describe.skip)('análise ponta a ponta (simulada)', () => {
  // NOTAM: pista fechada em SBKP (VCP) todo dia 10:00-16:00Z de 10 a 12/12; SBGL sem dados de NOTAM
  const notams = {
    details: jest.fn(async () => new Map()),
    runwayCheck: jest.fn(async (legs: LegRequest[]): Promise<LegResult[]> =>
      legs.map((l) => {
        const base = { id: l.id, airport: l.airport, operation: l.operation, time: l.time, error: null, severity: null, no_runway: false, open_runways: null, notams: [], restricted: false };
        if (l.airport === 'SBGL') return { ...base, status: 'error', error: 'AISWEB indisponível' };
        const t = new Date(l.time);
        const day = t.getUTCDate();
        const h = t.getUTCHours() + t.getUTCMinutes() / 60;
        if (l.airport === 'SBKP' && day >= 10 && day <= 12 && h >= 10 && h <= 16) {
          const d = l.time.slice(0, 10);
          return {
            ...base,
            status: 'ok',
            restricted: true,
            severity: 'CRITICAL',
            no_runway: true,
            open_runways: [],
            notams: [
              {
                id: 'SBKP|C1234/26',
                number: 'C1234/26',
                category: 'RUNWAY_CLOSED',
                description: 'RWY 15/33 fechada (obras)',
                severity: 'CRITICAL',
                runways: ['15/33'],
                closure: { type: 'total', operations: 'both' },
                active_periods: [{ start: `${d}T10:00:00Z`, end: `${d}T16:00:00Z` }],
                confidence: { level: 'ALTA' },
              },
            ],
          };
        }
        return { ...base, status: 'ok' };
      }),
    ),
  } as unknown as NotamClient;

  // AccuWeather: chuva (4,5 mm/h) às 12Z do dia 11, chuva leve às 13Z; resto seco; dia 12 fora da previsão
  const efas = {
    horizon: () => new Date('2027-01-31T00:00:00Z'),
    forecast: jest.fn(async (icao: string) => {
      const hours = new Map<number, EfasHour>();
      for (let d = 10; d <= 11; d++) {
        for (let h = 0; h < 24; h++) {
          const time = new Date(Date.UTC(2026, 11, d, h));
          const precipMm = d === 11 && h === 12 ? 4.5 : d === 11 && h === 13 ? 1.2 : 0;
          hours.set(hourKey(time), { time, precipMm, text: precipMm ? 'Rain' : 'Cloudy', code: null });
        }
      }
      return { icao, hours, errors: [] };
    }),
  } as unknown as AccuWeatherEfasClient;

  const tomorrow = {
    enabled: true,
    horizon: () => new Date('2026-12-17T00:00:00Z'),
    forecast: jest.fn(async () => {
      const m = new Map();
      for (let h = 0; h < 24; h++) {
        const time = new Date(Date.UTC(2026, 11, 11, h));
        m.set(hourKey(time), { time, rainIntensity: h === 12 ? 4.1 : 0, precipitationProbability: h === 12 ? 85 : 10 });
      }
      return m;
    }),
    normals: jest.fn(async () => {
      const m = new Map<string, DailyNormal>();
      for (let d = 1; d <= 31; d++) {
        const md = `12-${String(d).padStart(2, '0')}`;
        m.set(md, { monthDay: md, mean: 6.5, p5: 0, p50: 1.8, p95: 28 });
      }
      return m;
    }),
  } as unknown as TomorrowClient;

  it('cruza NOTAM x chuva só na interseção e gera o PDF', async () => {
    const svc = new AnalysisService(config, airports, notams, efas, tomorrow);
    const res = await svc.analyze(readFileSync(MALHA), 'malha.xlsx', { now: new Date('2026-12-02T12:00:00Z') });

    expect(res.flights).toBe(24765);
    expect(res.legs).toBe(49530);
    expect(res.restricted.length).toBeGreaterThan(0);
    expect(res.restricted.every((l) => l.airport === 'SBKP')).toBe(true);
    expect(res.notamGaps[0].airport).toBe('SBGL');

    // meteorologia só para o aeroporto afetado
    expect((efas.forecast as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['SBKP']);

    const at = (iso: string) => {
      const legs = res.restricted.filter((l) => l.time.toISOString().startsWith(iso));
      expect(legs.length).toBeGreaterThan(0); // a malha tem voos nesse horário
      return legs;
    };
    expect(at('2026-12-11T12').every((l) => l.status === 'wet')).toBe(true);
    expect(at('2026-12-11T12')[0].probability?.probability).toBe(85);
    expect(at('2026-12-11T13').every((l) => l.status === 'light')).toBe(true);
    expect(at('2026-12-10').every((l) => l.status === 'dry')).toBe(true);
    expect(at('2026-12-12').every((l) => l.status === 'no_forecast')).toBe(true);
    expect(res.restricted.every((l) => l.climatology?.probability !== null)).toBe(true);

    const pdf = await new PdfReportService().render(res);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    mkdirSync(path.join(__dirname, 'output'), { recursive: true });
    writeFileSync(path.join(__dirname, 'output/relatorio-exemplo.pdf'), pdf);
  }, 60_000);
});
