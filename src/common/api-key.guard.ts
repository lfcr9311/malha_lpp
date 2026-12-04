import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { AppConfig } from '../config/app-config';

/** Com API_KEY configurada, exige o cabeçalho X-API-Key igual a ela. Sem API_KEY, libera. */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(ctx: ExecutionContext): boolean {
    const expected = this.config.apiKey;
    if (!expected) return true;
    const got = ctx.switchToHttp().getRequest<Request>().header('x-api-key') ?? '';
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException('X-API-Key inválida.');
    return true;
  }
}
