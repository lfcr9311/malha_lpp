import { promises as fs } from 'fs';
import * as path from 'path';

/**
 * Cache em disco para respostas de APIs externas (XML da AccuWeather, JSON da Tomorrow.io).
 * Sobrevive a reinícios: uma segunda execução da mesma malha não gasta requests.
 */
export class FileCache {
  constructor(private readonly dir: string) {}

  private file(key: string): string {
    return path.join(this.dir, key.replace(/[^A-Za-z0-9._-]+/g, '_'));
  }

  /** Conteúdo se existir e tiver menos de maxAgeMs (Infinity = não expira). */
  async get(key: string, maxAgeMs: number): Promise<string | null> {
    try {
      const f = this.file(key);
      const st = await fs.stat(f);
      if (st.size === 0 || Date.now() - st.mtimeMs > maxAgeMs) return null;
      return await fs.readFile(f, 'utf-8');
    } catch {
      return null;
    }
  }

  async set(key: string, content: string): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(this.file(key), content, 'utf-8');
  }
}
