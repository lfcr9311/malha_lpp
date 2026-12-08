import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ApiKeyGuard } from '../common/api-key.guard';
import { addDays, startOfUtcDay } from '../common/time';
import { AppConfig } from '../config/app-config';
import { PdfReportService } from '../report/pdf-report.service';
import { AnalysisService } from './analysis.service';

const MAX_UPLOAD = 20 * 1024 * 1024;

/** "2026-12-01" -> meia-noite UTC. */
function parseDay(v: string | undefined, name: string): Date | undefined {
  if (!v) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new BadRequestException(`${name} deve ser AAAA-MM-DD`);
  return new Date(`${v}T00:00:00Z`);
}

@Controller('api')
export class AnalysisController {
  constructor(
    private readonly analysis: AnalysisService,
    private readonly pdf: PdfReportService,
    private readonly config: AppConfig,
  ) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  /**
   * Recebe a malha (multipart, campo "file", .xlsx ou .csv) e devolve o relatório em PDF.
   * Query opcional: from / to (AAAA-MM-DD, UTC) para restringir os voos; `to` é inclusivo.
   * Sem from/to: de hoje (UTC) + REPORT_START_OFFSET_DAYS (padrão 7) até o fim da malha.
   * airport (ICAO ou IATA, pode repetir separando por vírgula): PDF só com esses aeroportos.
   */
  @Post('malha/relatorio')
  @HttpCode(200)
  @UseGuards(ApiKeyGuard)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD } }))
  async report(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('airport') airport?: string,
  ) {
    let result = await this.analysis.analyze(...this.input(file, from, to));
    const codes = (airport ?? '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);
    if (codes.length) {
      const keep = (icao: string, iata?: string) => codes.includes(icao) || (!!iata && codes.includes(iata.toUpperCase()));
      const all = result.all.filter((l) => keep(l.airport, l.iata));
      result = {
        ...result,
        all,
        periodNotams: result.periodNotams.filter((n) => keep(n.airport) || all.some((l) => l.airport === n.airport)),
        restricted: result.restricted.filter((l) => keep(l.airport, l.iata)),
        notamGaps: result.notamGaps.filter((g) => keep(g.airport)),
      };
    }
    const pdf = await this.pdf.render(result);
    const stamp = `${codes.length ? `${codes.join('-')}-` : ''}${result.period ? result.period.from.toISOString().slice(0, 7) : 'malha'}`;
    res
      .status(200)
      .set({
        'content-type': 'application/pdf',
        'content-disposition': `attachment; filename="malha-pista-molhada-${stamp}.pdf"`,
        'content-length': String(pdf.length),
        // consumo da Tomorrow.io nesta análise (o cliente registra no log dele)
        'x-tomorrow-requests': String(result.tomorrowUsage.requests),
        'x-tomorrow-cache-hits': String(result.tomorrowUsage.cacheHits),
        'x-tomorrow-errors': String(result.tomorrowUsage.errors),
        'x-tomorrow-last-hour': String(result.tomorrowUsage.lastHour),
        'x-tomorrow-last-24h': String(result.tomorrowUsage.last24h),
      })
      .end(pdf);
  }

  /** Mesma análise em JSON (diagnóstico / integração). */
  @Post('malha/analise')
  @HttpCode(200)
  @UseGuards(ApiKeyGuard)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD } }))
  async analyze(@UploadedFile() file: Express.Multer.File | undefined, @Query('from') from?: string, @Query('to') to?: string) {
    return this.analysis.analyze(...this.input(file, from, to));
  }

  private input(file: Express.Multer.File | undefined, from?: string, to?: string) {
    if (!file?.buffer?.length) throw new BadRequestException('Envie a malha no campo "file" (multipart/form-data).');
    const f = parseDay(from, 'from');
    const t = parseDay(to, 'to');
    const end = t ? new Date(t.getTime() + 86_400_000) : undefined;
    if ((f && !end) || (!f && end)) throw new BadRequestException('Informe from e to juntos.');
    // padrão: de hoje (UTC) + REPORT_START_OFFSET_DAYS até o fim da malha
    const start = f ?? addDays(startOfUtcDay(new Date()), this.config.startOffsetDays);
    return [file.buffer, file.originalname || 'malha.xlsx', { from: start, to: end }] as const;
  }
}
