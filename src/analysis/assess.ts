import { Interval, hoursTouched, HOUR } from '../common/time';
import { EfasHour } from '../weather/accuweather-efas.client';
import { rainyDayProbability } from '../weather/climatology';
import { isWetRunway, rainClass, WET_RUNWAY } from '../weather/rain-rules';
import { DailyNormal, TomorrowHour } from '../weather/tomorrow.client';
import { ClimatologyInfo, ForecastInfo, ProbabilityInfo, WeatherStatus } from './analysis.types';

/** Previsão AccuWeather nas horas da janela; null quando nenhuma hora da janela tem previsão. */
export function forecastIn(windows: Interval[], efas: Map<number, EfasHour> | undefined): ForecastInfo | null {
  if (!efas) return null;
  const hours = hoursTouched(windows)
    .map((k) => efas.get(k))
    .filter((h): h is EfasHour => !!h);
  if (!hours.length) return null;
  const maxMm = Math.max(...hours.map((h) => h.precipMm ?? 0));
  return {
    source: 'AccuWeather',
    maxMm,
    rainClass: rainClass(maxMm),
    wetRunway: isWetRunway(maxMm),
    hours: hours.map((h) => ({ time: h.time, mm: h.precipMm, text: h.text })),
  };
}

/** Probabilidade da Tomorrow.io nas horas da janela (maior valor); null fora do alcance da previsão. */
export function probabilityIn(windows: Interval[], tomorrow: Map<number, TomorrowHour> | undefined): ProbabilityInfo | null {
  if (!tomorrow) return null;
  const hours = hoursTouched(windows)
    .map((k) => tomorrow.get(k))
    .filter((h): h is TomorrowHour => !!h);
  if (!hours.length) return null;
  const max = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x !== null);
    return v.length ? Math.max(...v) : null;
  };
  return {
    source: 'Tomorrow.io',
    probability: max(hours.map((h) => h.precipitationProbability)),
    rainIntensity: max(hours.map((h) => h.rainIntensity)),
  };
}

export function climatologyFor(normal: DailyNormal | null, monthDay: string, thresholdMm: number): ClimatologyInfo | null {
  if (!normal) return null;
  return {
    source: 'Tomorrow.io normals',
    monthDay,
    meanMm: normal.mean,
    p50: normal.p50,
    p95: normal.p95,
    thresholdMm,
    probability: rainyDayProbability(normal, thresholdMm),
  };
}

/**
 * Situação da perna. A previsão horária (AccuWeather) decide; a intensidade da Tomorrow.io também conta para
 * pista molhada quando passa do limite. Sem previsão na janela, o relatório se apoia no histórico.
 */
export function weatherStatus(forecast: ForecastInfo | null, probability: ProbabilityInfo | null): WeatherStatus {
  const tomorrowWet = (probability?.rainIntensity ?? 0) > WET_RUNWAY;
  if (!forecast) return tomorrowWet ? 'wet' : 'no_forecast';
  if (forecast.wetRunway || tomorrowWet) return 'wet';
  if (forecast.rainClass === 'rain' || forecast.rainClass === 'heavy') return 'rain';
  if (forecast.rainClass === 'light' || forecast.rainClass === 'drizzle') return 'light';
  return 'dry';
}

/** Duração total (h) das janelas, para o relatório. */
export function windowHours(windows: Interval[]): number {
  return windows.reduce((s, w) => s + (w.end.getTime() - w.start.getTime()) / HOUR, 0);
}
