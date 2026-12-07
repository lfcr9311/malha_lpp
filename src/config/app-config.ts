import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type TimeBasis = 'utc' | 'local';

/** Leitura tipada das variáveis de ambiente (ver .env.example). */
@Injectable()
export class AppConfig {
  constructor(private readonly env: ConfigService) {}

  private str(key: string, fallback = ''): string {
    return (this.env.get<string>(key) ?? fallback).toString().trim();
  }

  private num(key: string, fallback: number): number {
    const raw = this.str(key);
    const n = raw === '' ? fallback : Number(raw);
    return Number.isFinite(n) ? n : fallback;
  }

  get apiKey(): string {
    return this.str('API_KEY');
  }

  /** Sem from/to na chamada, o relatório começa em hoje (UTC) + estes dias e vai até o fim da malha. */
  get startOffsetDays(): number {
    return this.num('REPORT_START_OFFSET_DAYS', 7);
  }

  get timeBasis(): TimeBasis {
    return this.str('SCHEDULE_TIME_BASIS', 'utc').toLowerCase() === 'local' ? 'local' : 'utc';
  }

  get notam() {
    return {
      url: this.str('NOTAM_API_URL').replace(/\/+$/, ''),
      key: this.str('NOTAM_API_KEY'),
      marginMinutes: this.num('NOTAM_MARGIN_MIN', 0),
      batch: Math.min(5000, Math.max(1, this.num('NOTAM_BATCH', 2000))),
      timeoutMs: this.num('NOTAM_TIMEOUT_S', 180) * 1000,
    };
  }

  get efas() {
    return {
      url: this.str('ACCUWEATHER_EFAS_URL', 'https://xml.efas.aes.accuweather.com').replace(/\/+$/, ''),
      windowDays: Math.max(1, this.num('EFAS_WINDOW_DAYS', 30)),
      maxDays: this.num('EFAS_MAX_DAYS', 60),
      cacheHours: this.num('EFAS_CACHE_HOURS', 12),
      timeoutMs: this.num('EFAS_TIMEOUT_S', 120) * 1000,
    };
  }

  get tomorrow() {
    return {
      key: this.str('TOMORROW_API_KEY'),
      forecastHours: this.num('TOMORROW_FORECAST_HOURS', 360),
      cacheMinutes: this.num('TOMORROW_CACHE_MIN', 60),
      rps: this.num('TOMORROW_RPS', 8),
      normalsThresholdMm: this.num('NORMALS_THRESHOLD_MM', 1),
    };
  }

  /**
   * Aeroportos analisados e a pista que interessa em cada um (AUX_RUNWAYS="SBSV:17/35,SBBE:03/21").
   * Só entram pernas nesses aeroportos e só NOTAMs de fechamento dessa pista. AUX_RUNWAYS vazio = todos.
   */
  get auxRunways(): Map<string, string> {
    const raw = this.env.get<string>('AUX_RUNWAYS') ?? 'SBSV:17/35,SBBE:03/21';
    const map = new Map<string, string>();
    for (const item of raw.split(',')) {
      const [icao, rwy] = item.split(':').map((s) => s?.trim().toUpperCase());
      if (icao && rwy) map.set(icao, rwy);
    }
    return map;
  }

  get airportsFile(): string {
    return this.str('AIRPORTS_FILE', 'data/airports.csv');
  }

  get cacheDir(): string {
    return this.str('CACHE_DIR', 'data/cache');
  }
}
