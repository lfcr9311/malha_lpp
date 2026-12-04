import { Controller, Get, HttpException, HttpStatus } from '@nestjs/common';
import { AppConfig } from '../config/app-config';
import { NotamClient } from '../notam/notam.client';
import { TOMORROW_LIMITS, TomorrowClient } from '../weather/tomorrow.client';

/**
 * GET /health: checagem antes de mandar a malha.
 * 200 quando a API está no ar e a API de NOTAMs (notam_schedule) responde; 503 caso contrário.
 * A Tomorrow.io é opcional (sem ela o relatório sai sem as probabilidades): só informa.
 */
@Controller()
export class HealthController {
  constructor(
    private readonly notams: NotamClient,
    private readonly config: AppConfig,
    private readonly tomorrow: TomorrowClient,
  ) {}

  @Get('health')
  async health() {
    const notam = await this.notams.ping();
    const body = {
      status: notam.ok ? 'ok' : 'unavailable',
      checks: {
        notam_schedule: notam.detail,
        tomorrow: this.config.tomorrow.key ? 'configurada' : 'sem TOMORROW_API_KEY (relatório sai sem probabilidades)',
      },
      tomorrow_requests: (() => {
        const st = this.tomorrow.stats();
        return {
          ultima_hora: `${st.lastHour}/${TOMORROW_LIMITS.hour}`,
          ultimas_24h: `${st.last24h}/${TOMORROW_LIMITS.day}`,
          desde_o_inicio: st.requests,
          do_cache: st.cacheHits,
          erros: st.errors,
          limite_429: st.rateLimited,
        };
      })(),
    };
    if (!notam.ok) throw new HttpException(body, HttpStatus.SERVICE_UNAVAILABLE);
    return body;
  }
}
