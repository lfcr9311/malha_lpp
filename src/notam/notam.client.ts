import { BadGatewayException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { AppConfig } from '../config/app-config';

/**
 * Cliente da API de NOTAMs de pista (projeto notam_schedule, POST /api/runway-check).
 * Contrato: notam_schedule/contracts/notam-api.openapi.json. Sem `categories`, a API usa
 * RUNWAY_CLOSED e AERODROME_CLOSED (pista fechada / aeródromo fechado), que é o escopo deste projeto.
 */

export type Operation = 'departure' | 'arrival';

export interface LegRequest {
  id: string;
  airport: string; // ICAO
  operation: Operation;
  time: string; // ISO UTC (STD na partida, STA na chegada)
}

export interface NotamPeriod {
  start: string;
  end: string;
}

export interface LegNotam {
  id: string;
  number: string;
  category: string;
  description: string;
  severity: string;
  runways: string[];
  closure: { type: 'total' | 'conditional'; operations: 'both' | 'landing' | 'takeoff'; exception?: string | null } | null;
  active_periods: NotamPeriod[]; // períodos ativos que se sobrepõem à janela da perna
  confidence: { level: string; reasons?: string[] };
}

export interface LegResult {
  id: string | null;
  airport: string;
  operation: Operation;
  time: string;
  status: 'ok' | 'error' | 'out_of_coverage';
  error: string | null;
  restricted: boolean;
  severity: string | null;
  no_runway: boolean;
  open_runways: string[] | null;
  notams: LegNotam[];
}

/** Dados completos de um NOTAM (GET /api/notams): texto (item E) e horários (itens B, C, D). */
export interface NotamDetail {
  id: string; // ICAO|número
  number: string;
  airport: string;
  category: string;
  description: string;
  runways: string[];
  conditional: boolean;
  activePeriods: NotamPeriod[]; // períodos ativos dentro da janela pedida
  text: string;
  schedule: string; // item D como publicado ("" = sem item D)
  scheduleUnderstood: boolean;
  validFrom: string | null; // item B
  validTo: string | null; // item C (null = permanente)
  permanent: boolean;
  validToEstimated: boolean;
}

/** /api/notams aceita janela de no máximo 62 dias. */
const NOTAMS_WINDOW_MS = 60 * 86_400_000;

@Injectable()
export class NotamClient {
  private readonly log = new Logger(NotamClient.name);

  constructor(private readonly config: AppConfig) {}

  /** A API de NOTAMs responde? (GET /api/health, 5 s) */
  async ping(): Promise<{ ok: boolean; detail: string }> {
    const { url } = this.config.notam;
    if (!url) return { ok: false, detail: 'NOTAM_API_URL não configurada' };
    try {
      const resp = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(5000) });
      return resp.ok ? { ok: true, detail: 'ok' } : { ok: false, detail: `HTTP ${resp.status} em ${url}/api/health` };
    } catch (e) {
      return { ok: false, detail: `sem resposta de ${url} (${(e as Error).message})` };
    }
  }

  /** Resultado de cada perna, na mesma ordem do pedido (chamadas em lotes de NOTAM_BATCH). */
  async runwayCheck(legs: LegRequest[]): Promise<LegResult[]> {
    const { url, key, batch, marginMinutes, timeoutMs } = this.config.notam;
    if (!url) throw new ServiceUnavailableException('NOTAM_API_URL não configurada.');
    const results: LegResult[] = [];
    for (let i = 0; i < legs.length; i += batch) {
      const chunk = legs.slice(i, i + batch);
      results.push(...(await this.call(`${url}/api/runway-check`, key, chunk, marginMinutes, timeoutMs)));
      this.log.log(`runway-check: ${Math.min(i + batch, legs.length)}/${legs.length} pernas`);
    }
    return results;
  }

  /**
   * Texto completo e horários dos NOTAMs de pista dos aeroportos na janela, por id (ICAO|número).
   * Janelas maiores que 60 dias viram várias chamadas.
   */
  async details(icaos: string[], from: Date, to: Date): Promise<Map<string, NotamDetail>> {
    const { url, key, timeoutMs } = this.config.notam;
    const out = new Map<string, NotamDetail>();
    if (!url || !icaos.length) return out;
    for (let a = from.getTime(); a < to.getTime(); a += NOTAMS_WINDOW_MS) {
      const b = Math.min(a + NOTAMS_WINDOW_MS, to.getTime());
      const qs = new URLSearchParams({ icao: icaos.join(','), from: new Date(a).toISOString(), to: new Date(b).toISOString() });
      const resp = await fetch(`${url}/api/notams?${qs}`, {
        headers: key ? { 'x-api-key': key } : {},
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) throw new Error(`GET /api/notams respondeu ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
      const data = (await resp.json()) as { airports?: { notams?: Record<string, unknown>[] }[] };
      for (const ap of data.airports ?? []) {
        for (const n of ap.notams ?? []) {
          out.set(String(n.id), {
            id: String(n.id),
            number: String(n.number ?? ''),
            airport: String(n.airport ?? ''),
            category: String(n.category ?? ''),
            description: String(n.description ?? ''),
            runways: (n.runways as string[] | undefined) ?? [],
            conditional: (n.closure as { type?: string } | null | undefined)?.type === 'conditional',
            activePeriods: [...(out.get(String(n.id))?.activePeriods ?? []), ...((n.active_periods as NotamPeriod[] | undefined) ?? [])],
            text: String(n.text ?? ''),
            schedule: String(n.schedule ?? ''),
            scheduleUnderstood: n.schedule_understood !== false,
            validFrom: (n.valid_from as string | null) ?? null,
            validTo: (n.valid_to as string | null) ?? null,
            permanent: !!n.permanent,
            validToEstimated: !!n.valid_to_estimated,
          });
        }
      }
    }
    return out;
  }

  private async call(url: string, key: string, legs: LegRequest[], margin: number, timeoutMs: number) {
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
        body: JSON.stringify({ legs, margin_minutes: margin }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      this.log.error(`API de NOTAMs inacessível: ${(e as Error).message}`);
      throw new BadGatewayException('Não foi possível consultar os NOTAMs de pista (API inacessível).');
    }
    if (!resp.ok) {
      const body = (await resp.text()).slice(0, 500);
      this.log.error(`API de NOTAMs ${resp.status}: ${body}`);
      if (resp.status === 401) throw new BadGatewayException('API de NOTAMs recusou a chave (NOTAM_API_KEY).');
      throw new BadGatewayException(`API de NOTAMs respondeu ${resp.status}.`);
    }
    const data = (await resp.json()) as { legs?: LegResult[] };
    if (!Array.isArray(data.legs) || data.legs.length !== legs.length) {
      throw new BadGatewayException('Resposta inesperada da API de NOTAMs.');
    }
    return data.legs;
  }
}
