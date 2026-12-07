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
  time: Date;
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
  restricted: LegAssessment[];
  notamGaps: AirportGap[]; // aeroportos sem dados de NOTAM (erro ou fora da cobertura)
  warnings: string[];
  /** requests à Tomorrow.io feitas nesta análise e consumo da cota (2000/hora, 10000/dia) */
  tomorrowUsage: { requests: number; cacheHits: number; errors: number; rateLimited: number; lastHour: number; last24h: number };
  params: {
    marginMinutes: number;
    timeBasis: string;
    wetRunwayMmH: number;
    normalsThresholdMm: number;
    auxRunways: string[]; // "SBSV 17/35": só fechamentos destas pistas (vazio = todas)
    efasHorizon: Date;
    tomorrowHorizon: Date | null;
  };
}
