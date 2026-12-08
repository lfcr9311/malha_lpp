import { BadRequestException } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { Airport } from '../airports/airports.service';
import { DAY, zonedToUtc } from '../common/time';
import { TimeBasis } from '../config/app-config';

/**
 * Malha (SSIM / por período) -> voos datados em UTC.
 *
 *   Flt Desg | Eff Date | Dis Date | Freq | Dept Arp | Dept Time | Arvl Arp | Arrv Time | Subfleet | Block Time | ...
 *
 * Freq: 1 = segunda ... 7 = domingo ("1234567", ".2.4567"). O Excel costuma converter frequências em número:
 * ".234567" vira 0.234567 e "123456." vira 123456; por isso só os dígitos 1-7 contam (o "0" do 0.xxx é ignorado).
 * Horários em UTC (padrão) ou locais (fuso do aeroporto). STA menor que STD = chegada no dia seguinte.
 */

export interface Flight {
  flight: string; // AD4455
  date: string; // YYYY-MM-DD de operação (dia do STD na base de horário da malha)
  origin: Airport;
  destination: Airport;
  std: Date;
  sta: Date;
  aircraft: string;
}

export interface ParsedSchedule {
  flights: Flight[];
  warnings: string[];
  rows: number;
}

type Lookup = (code: string) => Airport | undefined;

const COLUMNS: Record<string, string[]> = {
  airline: ['aln', 'airline', 'cia'],
  flight: ['flt_desg', 'flt_nr', 'flight', 'voo'],
  start: ['eff_date', 'effdt', 'start', 'inicio'],
  end: ['dis_date', 'disdt', 'end', 'fim'],
  freq: ['freq', 'frequency', 'frequencia'],
  origin: ['dept_arp', 'dep', 'origin', 'origem'],
  std: ['dept_time', 'deptm', 'std'],
  destination: ['arvl_arp', 'arv', 'destination', 'destino'],
  sta: ['arrv_time', 'arvtm', 'sta'],
  aircraft: ['subfleet', 'eqp', 'aircraft', 'aeronave'],
};
const REQUIRED = ['flight', 'start', 'end', 'origin', 'std', 'destination', 'sta'];

export class ScheduleError extends BadRequestException {}

// ---------- leitura do arquivo ----------

export async function readRows(data: Buffer, filename: string): Promise<string[][]> {
  const name = filename.toLowerCase();
  if (name.endsWith('.xls')) {
    throw new ScheduleError('Formato .xls (Excel 97-2003) não suportado: salve a malha como .xlsx.');
  }
  if (name.endsWith('.csv') || name.endsWith('.txt')) return readCsv(data);
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(data as unknown as ArrayBuffer);
  } catch {
    throw new ScheduleError('Não foi possível abrir o arquivo .xlsx.');
  }
  const ws = wb.worksheets[0];
  if (!ws) throw new ScheduleError('O arquivo .xlsx não tem abas.');
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const values = row.values as unknown[]; // índice 0 vazio (exceljs é 1-based)
    rows.push(values.slice(1).map(cellText));
  });
  return rows;
}

function readCsv(data: Buffer): string[][] {
  let text = data.toString('utf-8').replace(/^﻿/, '');
  if (text.includes('�')) text = data.toString('latin1');
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const delim = (lines[0].match(/;/g)?.length ?? 0) >= (lines[0].match(/,/g)?.length ?? 0) ? ';' : ',';
  return lines.map((l) => l.split(delim).map((c) => c.replace(/^"|"$/g, '').trim()));
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Valor da célula do exceljs -> texto ("2026-12-01", "00:05", "0.234567"...). */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    // exceljs devolve datas/horas como Date em UTC; hora pura vem com a data base de 1899-12-30
    const hm = `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}`;
    if (v.getUTCFullYear() < 1900) return hm;
    const ymd = `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
    return hm === '00:00' ? ymd : `${ymd} ${hm}`;
  }
  if (typeof v === 'object') {
    const o = v as { result?: unknown; richText?: { text: string }[]; text?: string };
    if (o.richText) return o.richText.map((t) => t.text).join('').trim();
    if ('result' in o) return cellText(o.result);
    if (o.text !== undefined) return String(o.text).trim();
  }
  return String(v).trim();
}

// ---------- valores ----------

export function normKey(s: string): string {
  return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

export function mapColumns(header: string[]): Record<string, number> | null {
  const keys = header.map(normKey);
  const cols: Record<string, number> = {};
  for (const [field, aliases] of Object.entries(COLUMNS)) {
    const i = aliases.map((a) => keys.indexOf(a)).find((x) => x >= 0);
    if (i !== undefined) cols[field] = i;
  }
  return REQUIRED.every((f) => f in cols) ? cols : null;
}

/** Data -> [ano, mês, dia]. Aceita 2026-12-01, 01/12/2026, 01/12/26, 01DEC26. */
export function parseDate(v: string): [number, number, number] {
  const s = v.trim().replace(/[ T]\d{1,2}:\d{2}(:\d{2})?$/, '');
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return [+m[1], +m[2], +m[3]];
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) return [m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1]];
  m = s.toUpperCase().match(/^(\d{1,2})([A-Z]{3})(\d{2,4})$/);
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  if (m && months.includes(m[2])) {
    return [m[3].length === 2 ? 2000 + +m[3] : +m[3], months.indexOf(m[2]) + 1, +m[1]];
  }
  throw new Error(`data inválida '${v}'`);
}

/** "HH:MM[:SS]" / "HHMM" com sufixo opcional "+1" -> [hora, minuto, dias a mais]. */
export function parseTime(v: string): [number, number, number] {
  let s = v.trim();
  let extra = 0;
  const plus = s.match(/\+\s*(\d)$/);
  if (plus) {
    extra = +plus[1];
    s = s.slice(0, plus.index).trim();
  }
  const m = s.match(/^(\d{1,2}):?(\d{2})(?::\d{2})?$/);
  if (!m) throw new Error(`horário inválido '${v}'`);
  const h = +m[1];
  const mi = +m[2];
  if (h === 24 && mi === 0) return [0, 0, extra + 1];
  if (h > 23 || mi > 59) throw new Error(`horário inválido '${v}'`);
  return [h, mi, extra];
}

/** Dias da semana operados, no padrão do JS getUTCDay() (0 = domingo). Vazio = todos. */
export function parseFreq(v: string): Set<number> {
  const s = v.trim();
  if (!s) return new Set([0, 1, 2, 3, 4, 5, 6]);
  const days = new Set<number>();
  for (const ch of s) if (ch >= '1' && ch <= '7') days.add(+ch % 7); // 7 = domingo = 0
  if (!days.size) throw new Error(`frequência inválida '${v}'`);
  return days;
}

/** "AD  4455" -> "AD4455". */
export function flightNumber(v: string, airline = ''): string {
  const n = v.replace(/\s+/g, '').toUpperCase();
  return airline && /^\d+$/.test(n) ? airline.toUpperCase() + n : n;
}

// ---------- malha -> voos ----------

export interface ParseOptions {
  basis: TimeBasis;
  /** fuso fixo da malha em horas (ex.: -3); quando definido, vale no lugar de basis */
  utcOffsetHours?: number | null;
  from?: Date; // só voos com STD ou STA em [from, to); cada limite é opcional
  to?: Date;
}

export function parseSchedule(raw: string[][], airports: Lookup, opts: ParseOptions): ParsedSchedule {
  const rows = raw.filter((r) => r.some((c) => c && c.trim()));
  if (rows.length < 2) throw new ScheduleError('O arquivo da malha está vazio.');

  let h = -1;
  let cols: Record<string, number> | null = null;
  for (let i = 0; i < Math.min(15, rows.length) && !cols; i++) {
    cols = mapColumns(rows[i]);
    h = i;
  }
  if (!cols) {
    throw new ScheduleError(
      'Arquivo não reconhecido como malha. Colunas esperadas: Flt Desg, Eff Date, Dis Date, Freq, Dept Arp, ' +
        'Dept Time, Arvl Arp, Arrv Time.',
    );
  }
  const c = cols;
  const get = (row: string[], f: string) => (c[f] !== undefined ? (row[c[f]] ?? '').trim() : '');

  const flights: Flight[] = [];
  const errors: string[] = [];
  const unknown = new Set<string>();
  const seen = new Set<string>();

  rows.slice(h + 1).forEach((row, n) => {
    const line = h + n + 2;
    if (!get(row, 'flight') || !get(row, 'origin')) return;
    let d0: [number, number, number], d1: [number, number, number];
    let std: [number, number, number], sta: [number, number, number];
    let freq: Set<number>;
    try {
      d0 = parseDate(get(row, 'start'));
      d1 = parseDate(get(row, 'end'));
      freq = parseFreq(get(row, 'freq'));
      std = parseTime(get(row, 'std'));
      sta = parseTime(get(row, 'sta'));
    } catch (e) {
      errors.push(`linha ${line}: ${(e as Error).message}`);
      return;
    }
    const origin = airports(get(row, 'origin'));
    const destination = airports(get(row, 'destination'));
    if (!origin || !destination) {
      if (!origin) unknown.add(get(row, 'origin'));
      if (!destination) unknown.add(get(row, 'destination'));
      return;
    }
    const flight = flightNumber(get(row, 'flight'), get(row, 'airline'));
    const aircraft = get(row, 'aircraft').replace(/^[A-Z0-9]{2}\s+/, '');

    const first = Date.UTC(d0[0], d0[1] - 1, d0[2]);
    const last = Date.UTC(d1[0], d1[1] - 1, d1[2]);
    for (let t = first; t <= last; t += DAY) {
      const day = new Date(t);
      if (!freq.has(day.getUTCDay())) continue;
      const [y, mo, d] = [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()];
      const at = (hm: [number, number, number], tz: string) => {
        const off = opts.utcOffsetHours;
        const base =
          off !== null && off !== undefined
            ? new Date(Date.UTC(y, mo - 1, d, hm[0], hm[1]) - off * 3_600_000)
            : opts.basis === 'utc'
              ? new Date(Date.UTC(y, mo - 1, d, hm[0], hm[1]))
              : zonedToUtc(y, mo, d, hm[0], hm[1], tz);
        return new Date(base.getTime() + hm[2] * DAY);
      };
      const stdUtc = at(std, origin.tz);
      let staUtc = at(sta, destination.tz);
      if (staUtc.getTime() <= stdUtc.getTime() && !sta[2]) staUtc = new Date(staUtc.getTime() + DAY);
      if (opts.from || opts.to) {
        const inWin = (x: Date) => (!opts.from || x >= opts.from) && (!opts.to || x < opts.to);
        if (!inWin(stdUtc) && !inWin(staUtc)) continue;
      }
      const key = `${flight}|${origin.icao}|${destination.icao}|${stdUtc.getTime()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      flights.push({
        flight,
        date: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        origin,
        destination,
        std: stdUtc,
        sta: staUtc,
        aircraft,
      });
    }
  });

  const warnings = errors.slice(0, 20);
  if (errors.length > 20) warnings.push(`... e mais ${errors.length - 20} linhas com erro.`);
  if (unknown.size) warnings.push(`Aeroportos não cadastrados (voos ignorados): ${[...unknown].sort().join(', ')}.`);
  flights.sort((a, b) => a.std.getTime() - b.std.getTime() || a.flight.localeCompare(b.flight));
  return { flights, warnings, rows: rows.length - h - 1 };
}
