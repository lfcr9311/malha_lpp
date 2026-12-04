import { Interval, intersect, mergeIntervals, MINUTE, parseIsoUtc } from '../common/time';
import { LegNotam } from '../notam/notam.client';

/**
 * Janela em que a chuva importa: interseção entre o período ativo do NOTAM de pista fechada e a janela do voo
 * (STD/STA ± margem). Com margem 0 a janela do voo é o próprio instante do STD/STA.
 * Vários NOTAMs (ou vários períodos do mesmo NOTAM) na mesma perna: as interseções são unidas.
 */
export function closureWindows(time: Date, marginMinutes: number, notams: LegNotam[]): Interval[] {
  const flight: Interval = {
    start: new Date(time.getTime() - marginMinutes * MINUTE),
    end: new Date(time.getTime() + marginMinutes * MINUTE),
  };
  const parts: Interval[] = [];
  for (const n of notams) {
    for (const p of n.active_periods ?? []) {
      const iv = intersect(flight, { start: parseIsoUtc(p.start), end: parseIsoUtc(p.end) });
      if (iv) parts.push(iv);
    }
  }
  return mergeIntervals(parts);
}
