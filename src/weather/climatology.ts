import { DailyNormal } from './tomorrow.client';

/**
 * Probabilidade histórica de "dia chuvoso" a partir das normais da Tomorrow.io.
 *
 * As normais não trazem probabilidade, só a distribuição do total diário de chuva em ~20 anos:
 * média e percentis P5, P50 e P95. Com eles a curva de distribuição acumulada F(x) = P(chuva do dia <= x)
 * tem três pontos conhecidos: F(P5) = 0,05, F(P50) = 0,50 e F(P95) = 0,95. A chance de o dia ter chuva >= limiar
 * é 1 - F(limiar), estimada assim:
 *   - limiar <= P5:        >= 95% (interpolado entre 0 e P5)
 *   - P5 < limiar <= P95:  interpolação linear entre os percentis
 *   - limiar > P95:        cauda exponencial a partir do P95, com a escala que leva P50 -> P95
 *                          (5% * exp(-(limiar - P95) / escala), escala = (P95 - P50) / ln 10)
 * Percentis iguais a zero (muitos dias secos) são tratados como "pelo menos X% dos dias sem chuva".
 * É uma estimativa: a probabilidade é do DIA (total diário), não da hora do voo.
 */
export function rainyDayProbability(n: DailyNormal, thresholdMm: number): number | null {
  const { p5, p50, p95 } = n;
  if (p5 === null || p50 === null || p95 === null) return null;
  const t = Math.max(thresholdMm, 0);

  // pontos (x, F(x)) da distribuição acumulada; com percentis repetidos fica o de maior F
  const pts: [number, number][] = [];
  for (const [x, f] of [
    [p5, 0.05],
    [p50, 0.5],
    [p95, 0.95],
  ] as [number, number][]) {
    const last = pts[pts.length - 1];
    if (last && x <= last[0]) last[1] = f; // P5 = P50 = 0 => F(0) >= 0,5
    else pts.push([x, f]);
  }

  // abaixo do primeiro ponto: interpola a partir de (0, 0) — conservador (superestima chuva)
  const [x0, f0] = pts[0];
  if (t <= x0) {
    if (x0 === 0) return clamp(1 - f0);
    return clamp(1 - (f0 * t) / x0);
  }
  for (let i = 1; i < pts.length; i++) {
    const [xa, fa] = pts[i - 1];
    const [xb, fb] = pts[i];
    if (t <= xb) return clamp(1 - (fa + ((fb - fa) * (t - xa)) / (xb - xa)));
  }
  // acima do P95
  const scale = p95 > p50 ? (p95 - p50) / Math.LN10 : Math.max(p95, 1) / Math.LN10;
  return clamp(0.05 * Math.exp(-(t - p95) / scale));
}

const clamp = (p: number) => Math.round(Math.min(1, Math.max(0, p)) * 1000) / 1000;
