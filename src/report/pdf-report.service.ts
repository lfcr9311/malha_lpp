import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { fmtUtc, ymdUtc } from '../common/time';
import { AnalysisResult, LegAssessment, LegNotamInfo, PeriodNotam, STATUS_LABEL, WeatherStatus } from '../analysis/analysis.types';
import { RAIN_LABEL } from '../weather/rain-rules';

/**
 * Relatório em PDF (A4 paisagem): lista corrida, em ordem de horário, de todas as pernas do relatório
 * (res.all: com MAIN_RUNWAYS, todos os voos dos aeroportos listados) com a condição de chuva, uma faixa por dia.
 * Perna com pista fechada: linha colorida pela situação e, logo abaixo, cada NOTAM com horários (B, C, D,
 * período ativo no voo) e o texto completo (item E).
 * Marcadores do PDF: um por dia. Fonte Helvetica padrão (WinAnsi): nada de "≥", "→" etc. no texto.
 */

type Doc = PDFKit.PDFDocument;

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
  /** quadro em largura total abaixo da perna com os NOTAMs completos */
  notams?: NotamBlock[];
  /** colunas em negrito (padrão: só a primeira) */
  bold?: number[];
}

interface NotamBlock {
  title: string;
  meta: string;
  text: string;
}

const COLORS = {
  text: '#1f2933',
  muted: '#616e7c',
  line: '#cbd2d9',
  headerBg: '#243b53',
  headerText: '#ffffff',
  bandBg: '#d9e2ec',
  detailBg: '#f4f6f8',
  cardBorder: '#9aa5b1',
  cardAccent: '#c81e1e',
  status: {
    wet: '#fde2e1',
    rain: '#feecd6',
    light: '#fff8d6',
    dry: null,
    no_forecast: '#eef2f6',
  } as Record<WeatherStatus, string | null>,
};

const MARGIN = 32;
const STATUSES: WeatherStatus[] = ['wet', 'rain', 'light', 'no_forecast', 'dry'];
const SHORT: Record<WeatherStatus, string> = { wet: 'Pista molhada', rain: 'Chuva', light: 'Chuva leve', dry: 'Sem chuva', no_forecast: 'Sem previsão' };
const WEEKDAY = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

const pct = (p: number | null | undefined, scale = 1) => (p === null || p === undefined ? '-' : `${Math.round(p * scale)}%`);
const mm = (v: number | null | undefined) => (v === null || v === undefined ? '-' : `${v.toFixed(1)} mm`);
const hm = (d: Date) => fmtUtc(d).slice(6);
const full = (d: Date) => `${fmtUtc(d).slice(0, 5)}/${d.getUTCFullYear()} ${hm(d)}`;
const span = (p: { start: Date; end: Date }) =>
  ymdUtc(p.start) === ymdUtc(p.end) ? `${fmtUtc(p.start)}-${hm(p.end)}` : `${fmtUtc(p.start)} a ${fmtUtc(p.end)}`;
const rwyLabel = (n: LegNotamInfo) => (n.runways.length ? `pista ${n.runways.join(', ')}` : 'aeródromo');

/** Quadro de um NOTAM: número e pista, vigência (B/C), horário (D), período ativo no voo e texto completo (E). */
function notamBlock(n: LegNotamInfo): NotamBlock {
  const b = n.validFrom ? full(n.validFrom) : '-';
  const c = n.permanent ? 'PERM' : n.validTo ? `${full(n.validTo)}${n.validToEstimated ? ' EST' : ''}` : '-';
  return {
    title: `NOTAM ${n.number}  -  ${rwyLabel(n).toUpperCase()} FECHADA${n.conditional ? ' (CONDICIONAL)' : ''}`,
    meta:
      `Ativo no voo: ${n.activePeriods.map(span).join(', ') || '-'} UTC     B) ${b}     C) ${c}     ` +
      `D) ${n.schedule || 'sem item D (o dia todo)'}`,
    text: n.text || n.description || '(texto indisponível)',
  };
}

/** Quadro de um NOTAM do período: aeroporto, voos afetados, vigência, horários ativos (até 12) e texto completo. */
function periodBlock(n: PeriodNotam): NotamBlock {
  const b = n.validFrom ? full(n.validFrom) : '-';
  const c = n.permanent ? 'PERM' : n.validTo ? `${full(n.validTo)}${n.validToEstimated ? ' EST' : ''}` : '-';
  const ps = n.activePeriods;
  const active = ps.length ? `${ps.slice(0, 12).map(span).join(', ')}${ps.length > 12 ? ` (+${ps.length - 12})` : ''} UTC` : '-';
  const hit = n.affectedLegs ? `${n.affectedLegs} perna${n.affectedLegs > 1 ? 's' : ''} afetada${n.affectedLegs > 1 ? 's' : ''}` : 'nenhum voo no horário';
  return {
    title: `${n.airport}  -  NOTAM ${n.number}  -  ${rwyLabel(n).toUpperCase()} FECHADA${n.conditional ? ' (CONDICIONAL)' : ''}  -  ${hit}`,
    meta: `B) ${b}     C) ${c}     D) ${n.schedule || 'sem item D (o dia todo)'}\nAtivo no período da malha: ${active}`,
    text: n.text || n.description || '(texto indisponível)',
  };
}

/** "10:35" ou "00:35 (02/12)" quando cai em outro dia UTC que o da faixa. */
const hmDay = (d: Date, day: string) => (ymdUtc(d) === day ? hm(d) : `${hm(d)} (${fmtUtc(d).slice(0, 5)})`);

/** "12:15\n09:15 malha": UTC e o horário como está na malha (fuso fixo), para conferir. */
const hmBoth = (d: Date, day: string, off: number | null) =>
  off === null ? hmDay(d, day) : `${hmDay(d, day)}\n${hm(new Date(d.getTime() + off * 3_600_000))} malha`;

@Injectable()
export class PdfReportService {
  render(res: AnalysisResult): Promise<Buffer> {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: MARGIN,
      bufferPages: true,
      info: { Title: 'Malha x NOTAM x pista molhada' },
      displayTitle: true,
    });
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    const legs = [...res.all].sort((a, b) => a.time.getTime() - b.time.getTime() || a.flight.localeCompare(b.flight));

    this.header(doc, res, legs);
    this.periodNotams(doc, res);
    this.list(doc, res, legs);
    this.footer(doc, res);
    doc.end();
    return done;
  }

  private header(doc: Doc, res: AnalysisResult, legs: LegAssessment[]): void {
    const where = res.params.mainRunways.length ? ` - ${res.params.mainRunways.join(', ')}` : '';
    doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(16).text(`Voos x pista principal fechada x chuva${where}`);
    doc.moveDown(0.2).font('Helvetica').fontSize(9).fillColor(COLORS.muted);
    const period = res.period ? `${fmtUtc(res.period.from)} a ${fmtUtc(res.period.to)} UTC` : '-';
    doc.text(`Arquivo: ${res.filename}   |   Período da malha: ${period}   |   Gerado em ${fmtUtc(res.generatedAt)} UTC   |   Horários em UTC`);
    const summary = (ls: LegAssessment[]) => {
      const n = (s: WeatherStatus) => ls.filter((l) => l.status === s).length;
      return `${n('wet')} pista molhada prevista, ${n('rain')} chuva, ${n('light')} chuva leve, ${n('dry')} sem chuva, ${n('no_forecast')} sem previsão`;
    };
    const off = res.params.scheduleUtcOffset;
    if (off !== null) doc.text(`Malha em UTC${off >= 0 ? '+' : ''}${off}, convertida para UTC antes de cruzar com o NOTAM (que é UTC).`);
    doc.moveDown(0.3).fillColor(COLORS.text).font('Helvetica-Bold')
      .text(`${legs.length} pernas com o horário do voo dentro do período ativo do NOTAM: ${summary(legs)}.`).font('Helvetica');
    if (res.warnings.length) {
      doc.fillColor('#b42318').fontSize(8).text(`Avisos: ${res.warnings.slice(0, 8).join(' | ')}${res.warnings.length > 8 ? ` (+${res.warnings.length - 8})` : ''}`).fontSize(9);
    }
    if (res.notamGaps.length) {
      doc.fillColor(COLORS.muted).text(`Sem dados de NOTAM (não dá para afirmar que a pista está aberta): ${res.notamGaps.map((g) => `${g.airport} (${g.legs} pernas)`).join(', ')}.`);
    }
    this.legend(doc);
  }

  /** Todos os NOTAMs de fechamento da pista principal no período, com texto completo, mesmo sem voo afetado. */
  private periodNotams(doc: Doc, res: AnalysisResult): void {
    if (!res.params.mainRunways.length) return;
    const total = doc.page.width - 2 * MARGIN;
    doc.moveDown(0.6).font('Helvetica-Bold').fontSize(11).fillColor(COLORS.text)
      .text(`NOTAMs de fechamento da pista principal no período (${res.periodNotams.length})`, MARGIN, doc.y);
    if (!res.periodNotams.length) {
      doc.moveDown(0.2).font('Helvetica-Oblique').fontSize(9).fillColor(COLORS.muted)
        .text(`Nenhum NOTAM fechando ${res.params.mainRunways.join(', ')} no período da malha.`);
      return;
    }
    doc.moveDown(0.2);
    for (const n of res.periodNotams) {
      const block = [periodBlock(n)];
      const h = this.notamsHeight(doc, block, total);
      if (doc.y + h > doc.page.height - MARGIN - 14) doc.addPage();
      const y = doc.y;
      this.drawNotams(doc, block, y, total);
      doc.x = MARGIN;
      doc.y = y + h;
    }
  }

  private list(doc: Doc, res: AnalysisResult, legs: LegAssessment[]): void {
    if (!legs.length) {
      doc.moveDown().font('Helvetica-Oblique').fontSize(9).fillColor(COLORS.muted).text('Nenhum voo dentro do horário de NOTAM de fechamento da pista principal.');
      return;
    }
    const perDay = new Map<string, number>();
    for (const l of legs) perDay.set(ymdUtc(l.time), (perDay.get(ymdUtc(l.time)) ?? 0) + 1);
    const rows: Row[] = [];
    let day = '';
    for (const l of legs) {
      const d = ymdUtc(l.time);
      if (d !== day) {
        day = d;
        rows.push({ cells: [`${WEEKDAY[l.time.getUTCDay()]}, ${fmtUtc(l.time).slice(0, 5)}   (${perDay.get(d)} pernas)`], fill: COLORS.bandBg, band: true });
      }
      const dep = l.operation === 'departure';
      rows.push({
        cells: [
          l.flight,
          dep ? 'DEP' : 'ARR',
          l.origin,
          l.destination,
          hmBoth(l.std, d, res.params.scheduleUtcOffset),
          hmBoth(l.sta, d, res.params.scheduleUtcOffset),
          l.aircraft || '-',
          l.airport,
          l.closed
            ? l.notams.map((n) => `${n.number}${n.conditional ? ' (c)' : ''}\n${n.activePeriods.map(span).join(', ')}`).join('\n')
            : '-',
          !l.closed ? '-' : l.noRunway ? 'nenhuma *' : l.openRunways.join(', ') || '-',
          l.forecast ? `${RAIN_LABEL[l.forecast.rainClass]} (${mm(l.forecast.maxMm)}/h)` : '-',
          l.probability ? `${pct(l.probability.probability)}${l.probability.rainIntensity ? ` / ${mm(l.probability.rainIntensity)}/h` : ''}` : '-',
          l.climatology ? pct(l.climatology.probability, 100) : '-',
          SHORT[l.status],
        ],
        fill: l.closed ? COLORS.status[l.status] : null,
        // destaca o horário que importa: saída na decolagem, chegada no pouso
        bold: [0, dep ? 4 : 5, 7],
      });
      if (l.closed && l.notams.length) rows.push({ cells: [''], fill: COLORS.detailBg, notams: l.notams.map(notamBlock) });
    }
    doc.moveDown(0.4);
    this.table(
      doc,
      [
        { header: 'Voo', width: 46 },
        { header: 'Op', width: 28, align: 'center' },
        { header: 'Origem', width: 40, align: 'center' },
        { header: 'Destino', width: 40, align: 'center' },
        { header: 'Saída (UTC)', width: 44, align: 'center' },
        { header: 'Chegada (UTC)', width: 44, align: 'center' },
        { header: 'Equip.', width: 36, align: 'center' },
        { header: 'Aeroporto', width: 46, align: 'center' },
        { header: 'NOTAM (ativo no voo)', width: 100 },
        { header: 'Pistas abertas', width: 50, align: 'center' },
        { header: 'Previsão AccuWeather', width: 96 },
        { header: 'Tomorrow.io (prob. / chuva)', width: 78, align: 'right' },
        { header: `Prob. hist. dia >= ${res.params.normalsThresholdMm} mm`, width: 48, align: 'right' },
        { header: 'Situação', width: 82 },
      ],
      rows,
    );
    doc.moveDown(0.4).font('Helvetica-Oblique').fontSize(7.5).fillColor(COLORS.muted).text(
      (res.params.mainRunways.length
        ? `Só fechamento da pista principal: ${res.params.mainRunways.join(', ')} (outras pistas e aeródromo fechado não entram).  `
        : '') +
        'Só voos com o horário (saída na decolagem, chegada no pouso, em UTC) dentro do período ativo do NOTAM; NOTAM completo logo abaixo de cada voo.  ' +
        'Em negrito o horário da operação analisada (saída na decolagem, chegada no pouso).  B) início e C) fim da vigência, D) horários do NOTAM.  ' +
        '* nenhuma pista disponível no horário.  (c) NOTAM condicional (fechamento com exceções).  ' +
        `Pista molhada prevista: mais de ${res.params.wetRunwayMmH} mm/h na AccuWeather ou na Tomorrow.io; chuva: >= 2,6 mm/h; chuva leve: >= 0,5 mm/h. ` +
        'Sem previsão: horário além do alcance das previsões (use a probabilidade histórica, que é a chance do dia ser chuvoso).',
      MARGIN,
      doc.y,
      { width: doc.page.width - 2 * MARGIN },
    );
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
    const fontSize = 7.5;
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
      const setFont = () => doc.font(row.band ? 'Helvetica-Bold' : 'Helvetica').fontSize(row.band ? 9 : fontSize);
      setFont();
      const h = row.notams
        ? this.notamsHeight(doc, row.notams, total)
        : row.band
          ? doc.heightOfString(row.cells[0], { width: total - 2 * pad }) + 2 * pad + 2
          : Math.max(...row.cells.map((t, i) => doc.heightOfString(t || ' ', { width: cols[i].width - 2 * pad }))) + 2 * pad;
      // a faixa do dia não fica sozinha no pé da página
      const need = row.band && rows[idx + 1] ? h + 24 : h;
      if (doc.y + need > bottom()) {
        doc.addPage();
        header();
        setFont();
      }
      const y = doc.y;
      if (row.fill) doc.rect(MARGIN, y, total, h).fill(row.fill);
      doc.moveTo(MARGIN, y + h).lineTo(MARGIN + total, y + h).lineWidth(0.4).strokeColor(COLORS.line).stroke();
      if (row.band) {
        doc.outline.addItem(row.cells[0]);
        doc.fillColor(COLORS.text).text(row.cells[0], MARGIN + pad, y + pad + 1, { width: total - 2 * pad });
      } else if (row.notams) {
        this.drawNotams(doc, row.notams, y, total);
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

  /** Quadro dos NOTAMs: centralizado na largura da tabela, um cartão por NOTAM. */
  private static readonly CARD = { side: 70, gap: 4, pad: 6, outer: 5 };

  private cardWidth(total: number): number {
    return total - 2 * PdfReportService.CARD.side;
  }

  private cardHeight(doc: Doc, n: NotamBlock, w: number): number {
    const { pad } = PdfReportService.CARD;
    const inner = { width: w - 2 * pad };
    doc.font('Helvetica-Bold').fontSize(8);
    let h = doc.heightOfString(n.title, { ...inner, align: 'center' }) + 2;
    doc.font('Helvetica').fontSize(7);
    h += doc.heightOfString(n.meta, { ...inner, align: 'center' }) + 4;
    doc.font('Courier').fontSize(7.5);
    h += doc.heightOfString(n.text, inner);
    return h + 2 * pad;
  }

  private notamsHeight(doc: Doc, notams: NotamBlock[], total: number): number {
    const { gap, outer } = PdfReportService.CARD;
    const w = this.cardWidth(total);
    return notams.reduce((s, n) => s + this.cardHeight(doc, n, w), 0) + gap * (notams.length - 1) + 2 * outer;
  }

  private drawNotams(doc: Doc, notams: NotamBlock[], y: number, total: number): void {
    const { side, gap, pad, outer } = PdfReportService.CARD;
    const w = this.cardWidth(total);
    const x = MARGIN + side;
    let cy = y + outer;
    for (const n of notams) {
      const h = this.cardHeight(doc, n, w);
      doc.rect(x, cy, w, h).fillAndStroke('#ffffff', COLORS.cardBorder);
      doc.rect(x, cy, 3, h).fill(COLORS.cardAccent);
      const inner = { width: w - 2 * pad };
      let ty = cy + pad;
      doc.font('Helvetica-Bold').fontSize(8).fillColor(COLORS.cardAccent).text(n.title, x + pad, ty, { ...inner, align: 'center' });
      ty = doc.y + 2;
      doc.font('Helvetica').fontSize(7).fillColor(COLORS.muted).text(n.meta, x + pad, ty, { ...inner, align: 'center' });
      ty = doc.y + 4;
      doc.font('Courier').fontSize(7.5).fillColor(COLORS.text).text(n.text, x + pad, ty, inner);
      cy += h + gap;
    }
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
