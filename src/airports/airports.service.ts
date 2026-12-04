import { Injectable, OnModuleInit } from '@nestjs/common';
import { readFileSync } from 'fs';
import * as path from 'path';
import { AppConfig } from '../config/app-config';

export interface Airport {
  iata: string;
  icao: string;
  name: string;
  tz: string;
  lat: number | null;
  lon: number | null;
}

/** Tabela IATA/ICAO -> aeroporto (data/airports.csv: iata,icao,name,tz,lat,lon). */
@Injectable()
export class AirportsService implements OnModuleInit {
  private table = new Map<string, Airport>();

  constructor(private readonly config: AppConfig) {}

  onModuleInit(): void {
    this.load(readFileSync(path.resolve(this.config.airportsFile), 'utf-8'));
  }

  load(csv: string): void {
    const [header, ...lines] = csv.split(/\r?\n/).filter((l) => l.trim());
    const cols = header.split(',').map((c) => c.trim().toLowerCase());
    const idx = (n: string) => cols.indexOf(n);
    this.table.clear();
    for (const line of lines) {
      const v = line.split(',').map((c) => c.trim());
      const num = (i: number) => (i >= 0 && v[i] !== '' && v[i] !== undefined ? Number(v[i]) : null);
      const ap: Airport = {
        iata: v[idx('iata')].toUpperCase(),
        icao: v[idx('icao')].toUpperCase(),
        name: v[idx('name')] ?? '',
        tz: v[idx('tz')] || 'America/Sao_Paulo',
        lat: num(idx('lat')),
        lon: num(idx('lon')),
      };
      this.table.set(ap.iata, ap);
      this.table.set(ap.icao, ap);
    }
  }

  /** Aeroporto pelo código IATA ou ICAO. */
  find(code: string): Airport | undefined {
    return this.table.get(code.trim().toUpperCase());
  }
}
