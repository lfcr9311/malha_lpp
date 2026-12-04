/**
 * Critérios de chuva e pista molhada, em mm/h de precipitação (mesmos do notam_tw/impact.py).
 *   chuvisco >= 0,1 (informativo) | chuva leve >= 0,5 | chuva >= 2,6 | chuva forte >= 10
 *   possibilidade de pista molhada: > 3 mm/h
 */
export const DRIZZLE = 0.1;
export const LIGHT_RAIN = 0.5;
export const RAIN = 2.6;
export const HEAVY_RAIN = 10;
export const WET_RUNWAY = 3;

export type RainClass = 'none' | 'drizzle' | 'light' | 'rain' | 'heavy';

export const RAIN_LABEL: Record<RainClass, string> = {
  none: 'Sem chuva',
  drizzle: 'Chuvisco',
  light: 'Chuva leve',
  rain: 'Chuva',
  heavy: 'Chuva forte',
};

export function rainClass(mmPerHour: number | null | undefined): RainClass {
  const i = mmPerHour ?? 0;
  if (i >= HEAVY_RAIN) return 'heavy';
  if (i >= RAIN) return 'rain';
  if (i >= LIGHT_RAIN) return 'light';
  if (i >= DRIZZLE) return 'drizzle';
  return 'none';
}

export function isWetRunway(mmPerHour: number | null | undefined): boolean {
  return (mmPerHour ?? 0) > WET_RUNWAY;
}
