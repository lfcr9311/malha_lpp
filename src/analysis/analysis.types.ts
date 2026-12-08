import { Interval } from '../common/time';
import { Operation } from '../notam/notam.client';
import { RainClass } from '../weather/rain-rules';

export type WeatherStatus = 'wet' | 'rain' | 'light' | 'dry' | 'no_forecast';

export const STATUS_LABEL: Record<WeatherStatus, string> = {
  wet: 'Pista molhada prevista',
  rain: 'Chuva prevista',
  light: 'Chuva leve / chuvisco',
  dry: 'Sem chuva prevista',
  no_forecast: 'Sem previsão (ver histórico)',
};

export interface LegNotamInfo {
  number: string;
  category: string;
  description: string;
  severity: string;
  runways: string[];
  conditional: boolean;
  operations: string | null;
  /** item E completo (vazio se GET /api/notams falhou) */
  text: string;
  /** item D como publicado ("" = sem item D) */
  schedule: string;
  validFrom: Date | null; // item B
  validTo: Date | null; // item C (null = permanente)
  permanent: boolean;
  validToEstimated: boolean;
  /** períodos ativos do NOTAM que tocam a janela do voo */
  activePeriods: Interval[];
}

export interface PeriodNotam extends LegNotamInfo {
  airport: string;
  /** pernas do relatório com este NOTAM ativo no horário */
  affectedLegs: number;
}

export interface ForecastInfo {
  source: 'AccuWeather';
  maxMm: number; // maior precipitação horária na janela (mm/h)
  rainClass: RainClass;
  wetRunway: boolean;
  hours: { time: Date; mm: number | null; text: string }[];
}

export interface ProbabilityInfo {
  source: 'Tomorrow.io';
  probability: number | null; // % (maior da janela)
  rainIntensity: number | null; // mm/h (maior da janela)
}

export interface ClimatologyInfo {
  source: 'Tomorrow.io normals';
  monthDay: string;
  meanMm: number | null;
  p50: number | null;
  p95: number | null;
  thresholdMm: number;
  probability: number | null; // 0-1: chance de o dia ter chuva >= limiar
}

export interface LegAssessment {
  flight: string;
  date: string;
  operation: Operation;
  airport: string; // ICAO
  iata: string;
  other: string; // ICAO do outro aeroporto do voo
  origin: string; // ICAO
  destination: string; // ICAO
  std: Date; // saída (UTC)
  sta: Date; // chegada (UTC)
  aircraft: string;
  time: Date;
  /** há NOTAM de pista fechada (a principal, com MAIN_RUNWAYS) no horário do voo */
  closed: boolean;
  severity: string | null;
  noRunway: boolean;
  openRunways: string[];
  notams: LegNotamInfo[];
  windows: Interval[];
  forecast: ForecastInfo | null;
  probability: ProbabilityInfo | null;
  climatology: ClimatologyInfo | null;
  status: WeatherStatus;
}

export interface AirportGap {
  airport: string;
  status: string;
  error: string;
  legs: number;
}

export interface AnalysisResult {
  filename: string;
  generatedAt: Date;
  period: { from: Date; to: Date } | null;
  flights: number;
  legs: number;
  /** pernas do relatório: só as com o horário do voo dentro do período ativo do NOTAM (pista principal fechada) */
  all: LegAssessment[];
  /** NOTAMs de fechamento da pista principal no período da malha (com ou sem voo afetado) */
  periodNotams: PeriodNotam[];
  /** só as pernas com pista fechada (subconjunto de all) */
  restricted: LegAssessment[];
  notamGaps: AirportGap[]; // aeroportos sem dados de NOTAM (erro ou fora da cobertura)
  warnings: string[];
  /** requests à Tomorrow.io feitas nesta análise e consumo da cota (2000/hora, 10000/dia) */
  tomorrowUsage: { requests: number; cacheHits: number; errors: number; rateLimited: number; lastHour: number; last24h: number };
  params: {
    marginMinutes: number;
    timeBasis: string;
    scheduleUtcOffset: number | null; // fuso fixo da malha em horas (ex.: -3)
    wetRunwayMmH: number;
    normalsThresholdMm: number;
    mainRunways: string[]; // "SBSV 10/28": só conta fechamento destas pistas principais (vazio = todas)
    efasHorizon: Date;
    tomorrowHorizon: Date | null;
  };
}
