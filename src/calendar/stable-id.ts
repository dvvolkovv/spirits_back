import { createHash } from 'crypto';

/**
 * UUID, вычисленный из частей: тот же вход — тот же id. Повтор после обрыва попадает в ту же
 * запись (дело, встречу, напоминание), а не заводит вторую.
 */
export function stableUuid(...parts: string[]): string {
  const h = createHash('sha1').update(parts.join('|')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
