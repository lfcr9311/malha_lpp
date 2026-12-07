import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { fmtUtc, ymdUtc } from '../common/time';
import { AnalysisResult, LegAssessment, STATUS_LABEL, WeatherStatus } from '../analysis/analysis.types';
import { RAIN_LABEL } from '../weather/rain-rules';

/**
 * Relatório em PDF (A4 paisagem): lista corrida, em ordem de horário, de todas as pernas com pista
 * fechada e chuva possível, do primeiro ao último dia da malha, com uma faixa por dia.
 * Pernas "sem chuva prevista" ficam de fora (só a contagem aparece no topo).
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
}

const COLORS = {
  text: '#1f2933',
  muted: '#616e7c',
  line: '#cbd2d9',
  headerBg: '#243b53',
  headerText: '#ffffff',
  bandBg: '#d9e2ec',
  status: {
    wet: '#fde2e1',
    rain: '#feecd6',
    light: '#fff8d6',
    dry: null,
    no_forecast: '#eef2f6',
  } as Record<WeatherStatus, string | null>,
};

const MARGIN = 32;
/** Situações que entram no relatório: "sem chuva prevista" é omitida. */
const SHOWN: WeatherStatus[] = ['wet', 'rain', 'light', 'no_forecast'];
const SHORT: Record<WeatherStatus, string> = { wet: 'Pista molhada', rain: 'Chuva', light: 'Chuva leve', dry: 'Sem chuva', no_forecast: 'Sem previsão' };
const WEEKDAY = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

const pct = (p: number | null | undefined, scale = 1) => (p === null || p === undefined ? '-' : `${Math.round(p * scale)}%`);
const mm = (v: number | null | undefined) => (v === null || v === undefined ? '-' : `${v.toFixed(1)} mm`);
const hm = (d: Date) => fmtUtc(d).slice(6);
const route = (l: LegAssessment) => (l.operation === 'departure' ? `${l.airport} > ${l.other}` : `${l.other} > ${l.airport}`);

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

    const legs = res.restricted.filter((l) => SHOWN.includes(l.status)).sort((a, b) => a.time.getTime() - b.time.getTime() || a.flight.localeCompare(b.flight));
    const omitted = res.restricted.length - legs.length;

    this.header(doc, res, legs, omitted);
    this.list(doc, res, legs);
    this.footer(doc, res);
    doc.end();
    return done;
  }

  private header(doc: Doc, res: AnalysisResult, legs: LegAssessment[], omitted: number): void {
    doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(16).text('Voos com pista fechada e chuva possível');
    doc.moveDown(0.2).font('Helvetica').fontSize(9).fillColor(COLORS.muted);
    const period = res.period ? `${fmtUtc(res.period.from)} a ${fmtUtc(res.period.to)} UTC` : '-';
    doc.text(`Arquivo: ${res.filename}   |   Período da malha: ${period}   |   Gerado em ${fmtUtc(res.generatedAt)} UTC   |   Horários em UTC`);
    const count = (s: WeatherStatus) => legs.filter((l) => l.status === s).length;
    doc.moveDown(0.3).fillColor(COLORS.text).text(
      `${legs.length} pernas: ${count('wet')} pista molhada prevista, ${count('rain')} chuva prevista, ${count('light')} chuva leve, ` +
        `${count('no_forecast')} sem previsão.   ${omitted} pernas com pista fechada e sem chuva prevista ficaram de fora.`,
    );
    if (res.notamGaps.length) {
      doc.fillColor(COLORS.muted).text(`Sem dados de NOTAM (não dá para afirmar que a pista está aberta): ${res.notamGaps.map((g) => `${g.airport} (${g.legs} pernas)`).join(', ')}.`);
    }
    this.legend(doc);
  }

  private list(doc: Doc, res: AnalysisResult, legs: LegAssessment[]): void {
    if (!legs.length) {
      doc.moveDown().font('Helvetica-Oblique').fontSize(9).fillColor(COLORS.muted).text('Nenhuma perna com pista fechada tem chuva prevista ou fica sem previsão.');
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
      rows.push({
        cells: [
          hm(l.time),
          l.flight,
          l.operation === 'departure' ? 'DEP' : 'ARR',
          route(l),
          `${l.airport}${l.noRunway ? ' *' : ''}`,
          l.notams.map((n) => `${n.number} ${n.runways.length ? `pista ${n.runways.join(', ')}` : 'aeródromo'} fechada${n.conditional ? ' (c)' : ''}`).join('\n'),
          l.noRunway ? 'nenhuma' : l.openRunways.join(', ') || '-',
          l.forecast ? `${RAIN_LABEL[l.forecast.rainClass]} (${mm(l.forecast.maxMm)}/h)` : '-',
          l.probability ? `${pct(l.probability.probability)}${l.probability.rainIntensity ? ` / ${mm(l.probability.rainIntensity)}/h` : ''}` : '-',
          l.climatology ? pct(l.climatology.probability, 100) : '-',
          SHORT[l.status],
        ],
        fill: COLORS.status[l.status],
      });
    }
    doc.moveDown(0.4);
    this.table(
      doc,
      [
        { header: 'Hora', width: 34 },
        { header: 'Voo', width: 48 },
        { header: 'Op', width: 26 },
        { header: 'Trecho', width: 74 },
        { header: 'Pista fechada em', width: 50 },
        { header: 'NOTAM', width: 150 },
        { header: 'Pistas abertas', width: 58 },
        { header: 'Previsão AccuWeather', width: 104 },
        { header: 'Tomorrow.io (prob. / chuva)', width: 92, align: 'right' },
        { header: `Prob. hist. dia >= ${res.params.normalsThresholdMm} mm`, width: 52, align: 'right' },
        { header: 'Situação', width: 90 },
      ],
      rows,
    );
    doc.moveDown(0.4).font('Helvetica-Oblique').fontSize(7.5).fillColor(COLORS.muted).text(
      (res.params.auxRunways.length ? `Só fechamento das pistas ${res.params.auxRunways.join(', ')} (aeródromo fechado não entra).  ` : '') +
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
    for (const s of SHOWN) {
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
      doc.font(row.band ? 'Helvetica-Bold' : 'Helvetica').fontSize(row.band ? 9 : fontSize);
      const h = row.band
        ? doc.heightOfString(row.cells[0], { width: total - 2 * pad }) + 2 * pad + 2
        : Math.max(...row.cells.map((t, i) => doc.heightOfString(t || ' ', { width: cols[i].width - 2 * pad }))) + 2 * pad;
      // a faixa do dia não fica sozinha no pé da página
      const need = row.band && rows[idx + 1] ? h + 24 : h;
      if (doc.y + need > bottom()) {
        doc.addPage();
        header();
        doc.font(row.band ? 'Helvetica-Bold' : 'Helvetica').fontSize(row.band ? 9 : fontSize);
      }
      const y = doc.y;
      if (row.fill) doc.rect(MARGIN, y, total, h).fill(row.fill);
      doc.moveTo(MARGIN, y + h).lineTo(MARGIN + total, y + h).lineWidth(0.4).strokeColor(COLORS.line).stroke();
      if (row.band) {
        doc.outline.addItem(row.cells[0]);
        doc.fillColor(COLORS.text).text(row.cells[0], MARGIN + pad, y + pad + 1, { width: total - 2 * pad });
      } else {
        let x = MARGIN;
        row.cells.forEach((t, i) => {
          doc.font(i <= 1 ? 'Helvetica-Bold' : 'Helvetica').fillColor(COLORS.text);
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
