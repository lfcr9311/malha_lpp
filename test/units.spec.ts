import { readFileSync } from 'fs';
import * as path from 'path';
import { climatologyFor, forecastIn, probabilityIn, weatherStatus } from '../src/analysis/assess';
import { closureWindows } from '../src/analysis/windows';
import { hourKey, hoursTouched, localMonthDay, zonedToUtc } from '../src/common/time';
import { LegNotam } from '../src/notam/notam.client';
import { cellText, flightNumber, parseDate, parseFreq, parseTime } from '../src/schedule/schedule.parser';
import { dateWindows, efasUrl, EfasStationNotFound, parseEfasXml } from '../src/weather/accuweather-efas.client';
import { rainyDayProbability } from '../src/weather/climatology';
import { isWetRunway, rainClass } from '../src/weather/rain-rules';
import { normalFor, normalsRanges, parseNormals, parseTimelines } from '../src/weather/tomorrow.client';

const D = (s: string) => new Date(s);

describe('malha: valores', () => {
  it('frequência corrompida pelo Excel', () => {
    // ".234567" -> 0.234567 (ter a dom) e "123456." -> 123456 (seg a sáb)
    expect([...parseFreq('0.234567')].sort()).toEqual([0, 2, 3, 4, 5, 6]);
    expect([...parseFreq('123456')].sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect([...parseFreq('.2....7')].sort()).toEqual([0, 2]);
    expect(parseFreq('').size).toBe(7);
  });

  it('datas e horários', () => {
    expect(parseDate('2026-12-01')).toEqual([2026, 12, 1]);
    expect(parseDate('01/12/2026')).toEqual([2026, 12, 1]);
    expect(parseDate('01DEC26')).toEqual([2026, 12, 1]);
    expect(parseTime('00:05:00')).toEqual([0, 5, 0]);
    expect(parseTime('0145')).toEqual([1, 45, 0]);
    expect(parseTime('23:30+1')).toEqual([23, 30, 1]);
    expect(parseTime('24:00')).toEqual([0, 0, 1]);
    expect(() => parseTime('25:00')).toThrow();
  });

  it('células do exceljs', () => {
    expect(cellText(new Date(Date.UTC(1899, 11, 30, 13, 45)))).toBe('13:45');
    expect(cellText(new Date(Date.UTC(2026, 11, 1)))).toBe('2026-12-01');
    expect(cellText(0.234567)).toBe('0.234567');
    expect(cellText({ richText: [{ text: 'AD ' }, { text: '4455' }] })).toBe('AD 4455');
  });

  it('número do voo', () => {
    expect(flightNumber('AD  4455')).toBe('AD4455');
    expect(flightNumber('4787', 'AD')).toBe('AD4787');
  });

  it('horário local -> UTC', () => {
    expect(zonedToUtc(2026, 12, 1, 10, 0, 'America/Sao_Paulo').toISOString()).toBe('2026-12-01T13:00:00.000Z');
    expect(zonedToUtc(2026, 12, 1, 10, 0, 'America/New_York').toISOString()).toBe('2026-12-01T15:00:00.000Z');
    expect(localMonthDay(D('2026-12-02T02:00:00Z'), 'America/Sao_Paulo')).toBe('12-01');
  });
});

describe('janela NOTAM x voo', () => {
  const notam = (periods: [string, string][]): LegNotam => ({
    id: 'x',
    number: 'A1234/26',
    category: 'RUNWAY_CLOSED',
    description: 'RWY 15/33 fechada',
    severity: 'HIGH',
    runways: ['15/33'],
    closure: null,
    active_periods: periods.map(([start, end]) => ({ start, end })),
    confidence: { level: 'ALTA' },
  });

  it('margem 0: só o instante do voo, e só se o NOTAM estiver ativo', () => {
    const t = D('2026-12-10T05:20:00Z');
    expect(closureWindows(t, 0, [notam([['2026-12-10T03:00:00Z', '2026-12-10T08:00:00Z']])])).toEqual([{ start: t, end: t }]);
    expect(closureWindows(t, 0, [notam([['2026-12-10T06:00:00Z', '2026-12-10T08:00:00Z']])])).toEqual([]);
  });

  it('margem 60: interseção com o período do NOTAM; períodos de NOTAMs diferentes unidos', () => {
    const t = D('2026-12-10T05:20:00Z');
    const w = closureWindows(t, 60, [
      notam([['2026-12-10T05:00:00Z', '2026-12-10T05:30:00Z']]),
      notam([['2026-12-10T05:30:00', '2026-12-10T09:00:00']]), // sem offset = UTC
    ]);
    expect(w).toEqual([{ start: D('2026-12-10T05:00:00Z'), end: D('2026-12-10T06:20:00Z') }]);
    expect(hoursTouched(w)).toEqual([hourKey(D('2026-12-10T05:00:00Z')), hourKey(D('2026-12-10T06:00:00Z'))]);
  });

  it('horas tocadas: instante pega a hora dele; fim na virada não pega a hora seguinte', () => {
    expect(hoursTouched([{ start: D('2026-12-10T05:20:00Z'), end: D('2026-12-10T05:20:00Z') }])).toEqual([hourKey(D('2026-12-10T05:00:00Z'))]);
    expect(hoursTouched([{ start: D('2026-12-10T05:00:00Z'), end: D('2026-12-10T07:00:00Z') }])).toHaveLength(2);
  });
});

describe('chuva', () => {
  it('critérios do notam_tw', () => {
    expect(rainClass(0.05)).toBe('none');
    expect(rainClass(0.1)).toBe('drizzle');
    expect(rainClass(0.5)).toBe('light');
    expect(rainClass(2.6)).toBe('rain');
    expect(rainClass(10)).toBe('heavy');
    expect(isWetRunway(3)).toBe(false);
    expect(isWetRunway(3.1)).toBe(true);
  });

  it('XML da AccuWeather EFAS (trecho real de SBGL)', () => {
    const xml = readFileSync(path.join(__dirname, 'fixtures/efas_SBGL.xml'), 'latin1');
    const hours = parseEfasXml(xml);
    expect(hours).toHaveLength(4);
    expect(hours[0].time.toISOString()).toBe('2026-12-31T01:00:00.000Z');
    expect(hours[0].precipMm).toBe(0);
    expect(hours[3].precipMm).toBe(4.2);

    const efas = new Map(hours.map((h) => [hourKey(h.time), h]));
    const t = D('2026-12-31T04:10:00Z');
    const f = forecastIn([{ start: t, end: t }], efas)!;
    expect(f.wetRunway).toBe(true);
    expect(f.rainClass).toBe('rain');
    expect(weatherStatus(f, null)).toBe('wet');
    expect(forecastIn([{ start: D('2027-01-15T10:00:00Z'), end: D('2027-01-15T10:00:00Z') }], efas)).toBeNull();
  });

  it('EFAS: estação desconhecida, janelas de 30 dias e URL', () => {
    expect(() => parseEfasXml('<?xml version="1.0"?><AccuWeather><CreatedDate>x</CreatedDate></AccuWeather>')).toThrow(EfasStationNotFound);
    const w = dateWindows(D('2026-12-01T10:00:00Z'), D('2026-12-31T00:00:00Z'), 30);
    expect(w.map(([a, b]) => [a.toISOString().slice(0, 10), b.toISOString().slice(0, 10)])).toEqual([
      ['2026-12-01', '2026-12-30'],
      ['2026-12-31', '2026-12-31'],
    ]);
    expect(efasUrl('https://xml.efas.aes.accuweather.com', 'SBKP', D('2026-09-22T00:00:00Z'), D('2026-09-23T00:00:00Z'))).toBe(
      'https://xml.efas.aes.accuweather.com/[09/22/2026-09/23/2026]:ABAHM:SBKP',
    );
  });

  it('Tomorrow.io timelines -> probabilidade na janela', () => {
    const hours = parseTimelines({
      data: {
        timelines: [
          {
            timestep: '1h',
            intervals: [
              { startTime: '2026-12-10T05:00:00Z', values: { rainIntensity: 0.4, precipitationProbability: 35 } },
              { startTime: '2026-12-10T06:00:00Z', values: { rainIntensity: 3.5, precipitationProbability: 80 } },
            ],
          },
        ],
      },
    });
    const map = new Map(hours.map((h) => [hourKey(h.time), h]));
    const p = probabilityIn([{ start: D('2026-12-10T05:30:00Z'), end: D('2026-12-10T05:30:00Z') }], map)!;
    expect(p).toEqual({ source: 'Tomorrow.io', probability: 35, rainIntensity: 0.4 });
    const p2 = probabilityIn([{ start: D('2026-12-10T05:30:00Z'), end: D('2026-12-10T06:30:00Z') }], map)!;
    expect(p2.probability).toBe(80);
    expect(weatherStatus(null, p2)).toBe('wet'); // sem AccuWeather, intensidade da Tomorrow.io acima do limite
    expect(weatherStatus(null, p)).toBe('no_forecast');
  });
});

describe('climatologia (normais da Tomorrow.io)', () => {
  const n = (p5: number, p50: number, p95: number) => ({ monthDay: '12-10', mean: null, p5, p50, p95 });

  it('interpola os percentis do total diário', () => {
    expect(rainyDayProbability(n(0, 0, 10), 0)).toBe(0.5); // metade dos dias secos
    expect(rainyDayProbability(n(0, 2, 20), 2)).toBe(0.5); // limiar = mediana
    expect(rainyDayProbability(n(0, 2, 20), 20)).toBe(0.05); // limiar = P95
    expect(rainyDayProbability(n(0, 0, 5), 1)).toBeCloseTo(0.41, 2); // entre F(0)=0,5 e F(5)=0,95
    expect(rainyDayProbability(n(1, 4, 12), 0.5)).toBeCloseTo(0.975, 3); // abaixo do P5
  });

  it('acima do P95: cauda que decai', () => {
    const p = rainyDayProbability(n(0, 2, 20), 30)!;
    expect(p).toBeLessThan(0.05);
    expect(p).toBeGreaterThan(0);
    expect(rainyDayProbability(n(0, 0, 0), 1)).toBeLessThan(0.05); // mês seco
  });

  it('percentis faltando -> sem probabilidade', () => {
    expect(rainyDayProbability({ monthDay: '12-10', mean: 1, p5: null, p50: 1, p95: 3 }, 1)).toBeNull();
  });

  it('resposta das normais e dia vizinho quando falta', () => {
    const normals = parseNormals({
      data: {
        timelines: [
          {
            timestep: '1d',
            intervals: [
              {
                startTime: '12-30',
                values: { precipitationAccumulationSum: 6, precipitationAccumulationSumP5: 0, precipitationAccumulationSumP50: 2, precipitationAccumulationSumP95: 25 },
              },
            ],
          },
        ],
      },
    });
    const map = new Map(normals.map((x) => [x.monthDay, x]));
    expect(normalFor(map, '12-30')?.p95).toBe(25);
    expect(normalFor(map, '12-31')?.p95).toBe(25); // 12-31 faltando -> 12-30
    expect(climatologyFor(normalFor(map, '12-30'), '12-30', 1)?.probability).toBeGreaterThan(0.5);
  });

  it('pedidos MM-DD sem atravessar a virada do ano', () => {
    expect(normalsRanges(['12-03', '12-01', '12-31'])).toEqual([['12-01', '12-31']]);
    expect(normalsRanges(['12-20', '12-31', '01-02', '01-15'])).toEqual([
      ['12-20', '12-31'],
      ['01-02', '01-15'],
    ]);
  });
});
