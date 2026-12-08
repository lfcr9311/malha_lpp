import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { fmtUtc, Interval, ymdUtc } from '../common/time';
import { AnalysisResult, LegAssessment, LegNotamInfo, STATUS_LABEL, WeatherStatus } from '../analysis/analysis.types';
import { RAIN_LABEL } from '../weather/rain-rules';

/**
 * Relatório em PDF (A4 paisagem), organizado por NOTAM de fechamento da pista principal:
 * para cada NOTAM, cabeçalho com vigência (B/C), horários (D) e texto completo (E), e em seguida os voos
 * afetados (horário do voo, em UTC, dentro do período ativo) numa lista por dia, com a condição de chuva.
 * Marcadores do PDF: NOTAM > dia. Fonte Helvetica padrão (WinAnsi): nada de "≥", "→" etc. no texto.
 */

type Doc = PDFKit.PDFDocument;
type Outline = PDFKit.PDFOutline;

interface Column {
  header: string;
  width: number;
  align?: 'left' | 'right' | 'center';
}

interface Row {
  cells: string[];
  fill: string | null;
  /** faixa que ocupa a largura toda (separador de dia) */
  band?: boolean;
  /** marcador do PDF criado na faixa, abaixo deste pai */
  outline?: Outline;
  /** faixa de dia sem voo (texto apagado) */
  muted?: boolean;
  /** colunas em negrito (padrão: só a primeira) */
  bold?: number[];
}

/** Um NOTAM e os voos que ele afeta. */
interface NotamGroup {
  airport: string;
  notam: LegNotamInfo;
  legs: LegAssessment[];
}

const COLORS = {
  text: '#1f2933',
  muted: '#616e7c',
  line: '#cbd2d9',
  headerBg: '#243b53',
  headerText: '#ffffff',
  bandBg: '#d9e2ec',
  bandEmpty: '#f4f6f8',
  notamBg: '#9b1c1c',
  textBox: '#fbfbfb',
  cardBorder: '#9aa5b1',
  status: {
    wet: '#fde2e1',
    rain: '#feecd6',
    light: '#fff8d6',
    dry: null,
    no_forecast: '#eef2f6',
  } as Record<WeatherStatus, string | null>,
};

const MARGIN = 32;
const DAY = 86_400_000;
const STATUSES: WeatherStatus[] = ['wet', 'rain', 'light', 'no_forecast', 'dry'];
const SHORT: Record<WeatherStatus, string> = { wet: 'Pista molhada', rain: 'Chuva', light: 'Chuva leve', dry: 'Sem chuva', no_forecast: 'Sem previsão' };
const WEEKDAY = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

const COLUMNS: Column[] = [
  { header: 'Voo', width: 60 },
  { header: 'Op', width: 34, align: 'center' },
  { header: 'Origem', width: 50, align: 'center' },
  { header: 'Destino', width: 50, align: 'center' },
  { header: 'Saída UTC / malha', width: 80, align: 'center' },
  { header: 'Chegada UTC / malha', width: 80, align: 'center' },
  { header: 'Equip.', width: 44, align: 'center' },
  { header: 'Previsão AccuWeather', width: 120 },
  { header: 'Tomorrow.io (prob. / chuva)', width: 90, align: 'right' },
  { header: 'Prob. hist. dia chuvoso', width: 70, align: 'right' },
  { header: 'Situação', width: 99 },
];

const pct = (p: number | null | undefined, scale = 1) => (p === null || p === undefined ? '-' : `${Math.round(p * scale)}%`);
const mm = (v: number | null | undefined) => (v === null || v === undefined ? '-' : `${v.toFixed(1)} mm`);
const hm = (d: Date) => fmtUtc(d).slice(6);
const full = (d: Date) => `${fmtUtc(d).slice(0, 5)}/${d.getUTCFullYear()} ${hm(d)}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const rwyLabel = (n: LegNotamInfo) => (n.runways.length ? `pista ${n.runways.join(', ')}` : 'aeródromo');
const dayStart = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/** "HH:MM" do horário UTC, com o dia quando cai em outro dia que o da faixa. */
const hmDay = (d: Date, day: string) => (ymdUtc(d) === day ? hm(d) : `${hm(d)} (${fmtUtc(d).slice(0, 5)})`);

/** "09:35 / 06:35": UTC e o horário como está na malha (fuso fixo), para conferir. */
const hmBoth = (d: Date, day: string, off: number | null) =>
  off === null ? hmDay(d, day) : `${hmDay(d, day)} / ${hm(new Date(d.getTime() + off * 3_600_000))}`;

/** Horário ativo do NOTAM no dia (UTC): "o dia todo" ou "09:20-10:20, 15:00-16:00". */
function activeInDay(periods: Interval[], day: number): string {
  const parts: string[] = [];
  for (const p of periods) {
    const s = Math.max(p.start.getTime(), day);
    const e = Math.min(p.end.getTime(), day + DAY);
    if (e <= s) continue;
    if (s === day && e === day + DAY) return 'o dia todo';
    parts.push(`${hm(new Date(s))}-${e === day + DAY ? '24:00' : hm(new Date(e))}`);
  }
  return parts.join(', ');
}

@Injectable()
export class PdfReportService {
  render(res: AnalysisResult): Promise<Buffer> {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: MARGIN,
      bufferPages: true,
      info: { Title: 'Voos x NOTAM de fechamento da pista principal x chuva' },
      displayTitle: true,
    });
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    const groups = this.groups(res);
    this.header(doc, res, groups);
    groups.forEach((g, i) => this.notamSection(doc, res, g, i > 0));
    this.footnote(doc, res);
    this.footer(doc, res);
    doc.end();
    return done;
  }

  /**
   * Um grupo por NOTAM (aeroporto + número): os da lista do período (com os períodos ativos na malha inteira)
   * e os que só aparecem nos voos (se a lista do período falhou). Voo com dois NOTAMs entra nos dois.
   */
  private groups(res: AnalysisResult): NotamGroup[] {
    const map = new Map<string, NotamGroup>();
    for (const n of res.periodNotams) map.set(`${n.airport}|${n.number}`, { airport: n.airport, notam: n, legs: [] });
    for (const l of res.all) {
      if (!l.closed) continue;
      for (const n of l.notams) {
        const key = `${l.airport}|${n.number}`;
        const g = map.get(key) ?? { airport: l.airport, notam: n, legs: [] };
        if (!map.has(key)) map.set(key, g);
        if (g.notam !== n && !g.notam.text && n.text) g.notam = { ...n, activePeriods: g.notam.activePeriods };
        g.legs.push(l);
      }
    }
    const order = res.params.mainRunways.map((m) => m.split(' ')[0]);
    const rank = (a: string) => (order.includes(a) ? order.indexOf(a) : order.length);
    return [...map.values()]
      .map((g) => ({ ...g, legs: g.legs.sort((a, b) => a.time.getTime() - b.time.getTime() || a.flight.localeCompare(b.flight)) }))
      .sort(
        (a, b) =>
          rank(a.airport) - rank(b.airport) ||
          a.airport.localeCompare(b.airport) ||
          (a.notam.validFrom?.getTime() ?? 0) - (b.notam.validFrom?.getTime() ?? 0) ||
          a.notam.number.localeCompare(b.notam.number),
      );
  }

  private header(doc: Doc, res: AnalysisResult, groups: NotamGroup[]): void {
    const where = res.params.mainRunways.length ? ` - ${res.params.mainRunways.join(', ')}` : '';
    doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(16).text(`Voos afetados por fechamento da pista principal${where}`);
    doc.moveDown(0.2).font('Helvetica').fontSize(9).fillColor(COLORS.muted);
    const period = res.period ? `${fmtUtc(res.period.from)} a ${fmtUtc(res.period.to)} UTC` : '-';
    const off = res.params.scheduleUtcOffset;
    const basis = off !== null ? `   |   Malha em UTC${off >= 0 ? '+' : ''}${off}, convertida para UTC (o NOTAM é UTC)` : '';
    doc.text(`Arquivo: ${res.filename}   |   Período da malha: ${period}   |   Gerado em ${fmtUtc(res.generatedAt)} UTC${basis}`);

    const legs = [...new Set(groups.flatMap((g) => g.legs))];
    const n = (s: WeatherStatus) => legs.filter((l) => l.status === s).length;
    doc.moveDown(0.3).fillColor(COLORS.text).font('Helvetica-Bold').text(
      `${plural(groups.length, 'NOTAM', 'NOTAMs')}, ${plural(legs.length, 'voo afetado', 'voos afetados')}: ` +
        `${n('wet')} pista molhada prevista, ${n('rain')} chuva, ${n('light')} chuva leve, ${n('dry')} sem chuva, ${n('no_forecast')} sem previsão.`,
    );
    doc.font('Helvetica');
    for (const g of groups) {
      doc.text(`   ${g.airport}  NOTAM ${g.notam.number}  -  ${rwyLabel(g.notam)} fechada  -  ${plural(g.legs.length, 'voo afetado', 'voos afetados')}`);
    }
    const without = res.params.mainRunways.filter((m) => !groups.some((g) => g.airport === m.split(' ')[0]));
    for (const m of without) doc.fillColor(COLORS.muted).text(`   ${m}: nenhum NOTAM fechando a pista principal no período.`);
    if (res.warnings.length) {
      doc.moveDown(0.2).fillColor('#b42318').fontSize(8)
        .text(`Avisos: ${res.warnings.slice(0, 8).join(' | ')}${res.warnings.length > 8 ? ` (+${res.warnings.length - 8})` : ''}`).fontSize(9);
    }
    if (res.notamGaps.length) {
      doc.fillColor(COLORS.muted).text(`Sem dados de NOTAM (não dá para afirmar que a pista está aberta): ${res.notamGaps.map((g) => `${g.airport} (${g.legs} pernas)`).join(', ')}.`);
    }
    this.legend(doc);
  }

  /** Bloco de um NOTAM: faixa de título, B/C/D, texto completo e os voos afetados por dia. */
  private notamSection(doc: Doc, res: AnalysisResult, g: NotamGroup, newPage: boolean): void {
    const n = g.notam;
    const total = COLUMNS.reduce((s, c) => s + c.width, 0);
    const inner = total - 16;
    if (newPage) doc.addPage();
    else doc.moveDown(0.8);

    // cabeçalho + texto + 1ª faixa precisam caber; senão, página nova
    doc.font('Courier').fontSize(8);
    const textH = doc.heightOfString(n.text || n.description || '-', { width: inner - 12 }) + 12;
    if (doc.y + 60 + textH + 40 > doc.page.height - MARGIN - 14) doc.addPage();

    const title = `${g.airport}  -  NOTAM ${n.number}  -  ${rwyLabel(n).toUpperCase()} FECHADA${n.conditional ? ' (CONDICIONAL)' : ''}`;
    const count = plural(g.legs.length, 'voo afetado', 'voos afetados');
    const outline = doc.outline.addItem(`${g.airport} ${n.number} (${count})`);
    let y = doc.y;
    doc.rect(MARGIN, y, total, 22).fill(COLORS.notamBg);
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#ffffff').text(title, MARGIN + 8, y + 6, { lineBreak: false });
    doc.text(count, MARGIN, y + 6, { width: total - 8, align: 'right', lineBreak: false });
    y += 28;

    const b = n.validFrom ? full(n.validFrom) : '-';
    const c = n.permanent ? 'PERM' : n.validTo ? `${full(n.validTo)}${n.validToEstimated ? ' EST' : ''}` : '-';
    doc.font('Helvetica-Bold').fontSize(9).fillColor(COLORS.text)
      .text(`B) ${b} UTC      C) ${c}${n.permanent ? '' : ' UTC'}      D) ${n.schedule || 'sem item D (o dia todo)'}`, MARGIN + 8, y, { width: inner });
    y = doc.y + 4;

    doc.rect(MARGIN + 8, y, inner, textH).fillAndStroke(COLORS.textBox, COLORS.cardBorder);
    doc.font('Courier').fontSize(8).fillColor(COLORS.text).text(n.text || n.description || '(texto indisponível)', MARGIN + 14, y + 6, { width: inner - 12 });
    doc.x = MARGIN;
    doc.y = y + textH + 8;

    this.table(doc, COLUMNS, this.dayRows(res, g, outline));
  }

  /** Uma faixa por dia em que o NOTAM fica ativo (ou tem voo), seguida dos voos do dia. */
  private dayRows(res: AnalysisResult, g: NotamGroup, outline: Outline): Row[] {
    const periods = g.notam.activePeriods;
    const days = new Set<number>();
    for (const p of periods) {
      for (let d = dayStart(p.start); d < p.end.getTime(); d += DAY) days.add(d);
    }
    for (const l of g.legs) days.add(dayStart(l.time));
    const rows: Row[] = [];
    for (const day of [...days].sort((a, b) => a - b)) {
      const date = new Date(day);
      const ymd = ymdUtc(date);
      const legs = g.legs.filter((l) => ymdUtc(l.time) === ymd);
      const active = activeInDay(periods, day);
      const label =
        `${WEEKDAY[date.getUTCDay()]}, ${fmtUtc(date).slice(0, 5)}` +
        (active ? `   -   NOTAM ativo ${active === 'o dia todo' ? active : `${active} UTC`}` : '') +
        `   (${legs.length ? plural(legs.length, 'voo', 'voos') : 'nenhum voo no horário'})`;
      rows.push({ cells: [label], fill: legs.length ? COLORS.bandBg : COLORS.bandEmpty, band: true, muted: !legs.length, outline: legs.length ? outline : undefined });
      for (const l of legs) rows.push(this.legRow(res, l, ymd));
    }
    return rows;
  }

  private legRow(res: AnalysisResult, l: LegAssessment, day: string): Row {
    const dep = l.operation === 'departure';
    const off = res.params.scheduleUtcOffset;
    return {
      cells: [
        l.flight,
        dep ? 'DEP' : 'ARR',
        l.origin,
        l.destination,
        hmBoth(l.std, day, off),
        hmBoth(l.sta, day, off),
        l.aircraft || '-',
        l.forecast ? `${RAIN_LABEL[l.forecast.rainClass]} (${mm(l.forecast.maxMm)}/h)` : '-',
        l.probability ? `${pct(l.probability.probability)}${l.probability.rainIntensity ? ` / ${mm(l.probability.rainIntensity)}/h` : ''}` : '-',
        l.climatology ? pct(l.climatology.probability, 100) : '-',
        SHORT[l.status] + (l.noRunway ? ' *' : ''),
      ],
      fill: COLORS.status[l.status],
      // destaca o horário que importa: saída na decolagem, chegada no pouso
      bold: [0, dep ? 4 : 5],
    };
  }

  private footnote(doc: Doc, res: AnalysisResult): void {
    const text =
      (res.params.mainRunways.length
        ? `Só fechamento da pista principal: ${res.params.mainRunways.join(', ')} (outras pistas e aeródromo fechado não entram).  `
        : '') +
      'Voo afetado: horário da operação no aeroporto (saída na decolagem, chegada no pouso, em negrito) dentro do período ativo do NOTAM, em UTC.  ' +
      'B) início e C) fim da vigência, D) horários do NOTAM.  * nenhuma pista disponível no horário.  ' +
      `Pista molhada prevista: mais de ${res.params.wetRunwayMmH} mm/h na AccuWeather ou na Tomorrow.io; chuva: >= 2,6 mm/h; chuva leve: >= 0,5 mm/h.  ` +
      `Prob. hist.: chance do dia ter chuva >= ${res.params.normalsThresholdMm} mm (climate normals); use quando não houver previsão.`;
    doc.font('Helvetica-Oblique').fontSize(7.5);
    const w = doc.page.width - 2 * MARGIN;
    if (doc.y + 12 + doc.heightOfString(text, { width: w }) > doc.page.height - MARGIN - 14) doc.addPage();
    doc.moveDown(0.6).fillColor(COLORS.muted).text(text, MARGIN, doc.y, { width: w });
  }

  private legend(doc: Doc): void {
    doc.moveDown(0.4);
    const y = doc.y;
    let x = MARGIN;
    doc.font('Helvetica').fontSize(8);
    for (const s of STATUSES) {
      doc.rect(x, y, 10, 10).fillAndStroke(COLORS.status[s] ?? '#ffffff', COLORS.line);
      doc.fillColor(COLORS.text).text(STATUS_LABEL[s], x + 14, y + 1, { lineBreak: false });
      x += 14 + doc.widthOfString(STATUS_LABEL[s]) + 16;
    }
    doc.x = MARGIN;
    doc.y = y + 14;
  }

  /** Tabela com quebra de página (repete o cabeçalho), linhas coloridas e faixas de dia (com marcador). */
  private table(doc: Doc, cols: Column[], rows: Row[]): void {
    const pad = 3;
    const fontSize = 8;
    const bottom = () => doc.page.height - MARGIN - 14;
    const total = cols.reduce((s, c) => s + c.width, 0);

    const header = () => {
      doc.font('Helvetica-Bold').fontSize(fontSize);
      const h = Math.max(...cols.map((c) => doc.heightOfString(c.header, { width: c.width - 2 * pad }))) + 2 * pad;
      let x = MARGIN;
      const y = doc.y;
      doc.rect(MARGIN, y, total, h).fill(COLORS.headerBg);
      for (const c of cols) {
        doc.fillColor(COLORS.headerText).text(c.header, x + pad, y + pad, { width: c.width - 2 * pad, align: c.align ?? 'left' });
        x += c.width;
      }
      doc.y = y + h;
    };

    header();
    rows.forEach((row, idx) => {
      const setFont = () => doc.font(row.band ? 'Helvetica-Bold' : 'Helvetica').fontSize(row.band ? 8.5 : fontSize);
      setFont();
      const h = row.band
        ? doc.heightOfString(row.cells[0], { width: total - 2 * pad }) + 2 * pad + 2
        : Math.max(...row.cells.map((t, i) => doc.heightOfString(t || ' ', { width: cols[i].width - 2 * pad }))) + 2 * pad;
      // a faixa do dia com voos não fica sozinha no pé da página
      const need = row.band && !row.muted && rows[idx + 1] ? h + 24 : h;
      if (doc.y + need > bottom()) {
        doc.addPage();
        header();
        setFont();
      }
      const y = doc.y;
      if (row.fill) doc.rect(MARGIN, y, total, h).fill(row.fill);
      doc.moveTo(MARGIN, y + h).lineTo(MARGIN + total, y + h).lineWidth(0.4).strokeColor(COLORS.line).stroke();
      if (row.band) {
        if (row.outline) row.outline.addItem(row.cells[0].split('   ')[0]);
        doc.fillColor(row.muted ? COLORS.muted : COLORS.text).font(row.muted ? 'Helvetica' : 'Helvetica-Bold')
          .text(row.cells[0], MARGIN + pad, y + pad + 1, { width: total - 2 * pad });
      } else {
        let x = MARGIN;
        const bold = row.bold ?? [0];
        row.cells.forEach((t, i) => {
          doc.font(bold.includes(i) ? 'Helvetica-Bold' : 'Helvetica').fillColor(COLORS.text);
          doc.text(t, x + pad, y + pad, { width: cols[i].width - 2 * pad, align: cols[i].align ?? 'left' });
          x += cols[i].width;
        });
      }
      doc.y = y + h;
    });
    doc.x = MARGIN;
  }

  private footer(doc: Doc, res: AnalysisResult): void {
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0; // escrever no rodapé sem o pdfkit abrir página nova
      const y = doc.page.height - MARGIN + 6;
      doc.font('Helvetica').fontSize(7).fillColor(COLORS.muted);
      doc.text(`${res.filename} - gerado em ${fmtUtc(res.generatedAt)} UTC`, MARGIN, y, { lineBreak: false });
      doc.text(`Página ${i + 1} de ${range.count}`, MARGIN, y, { width: doc.page.width - 2 * MARGIN, align: 'right', lineBreak: false });
    }
  }
}
