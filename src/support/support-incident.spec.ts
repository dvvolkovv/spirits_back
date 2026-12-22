jest.mock('@napi-rs/canvas', () => ({
  createCanvas: jest.fn(),
  loadImage: jest.fn(),
  GlobalFonts: { register: jest.fn() },
}));
import { SupportService } from './support.service';
import { RELAY_FALLBACK_COMPONENT, RELAY_FALLBACK_LAST_SINCE, RELAY_FALLBACK_SINCE } from '../monitoring/relay-incident';

/**
 * ИИ-поддержка видит аварию ассистентов (бэклог b845f01a, решение владельца
 * 22.12.2026).
 *
 * 15.12.2026: «ассистент стал списывать в 5 раз больше и дольше отвечать».
 * Сутки шла авария — чаты отвечала запасная модель, — а поддержка видела в
 * статусе только «anthropic: healthy» (проба Claude на нашем сервере, не
 * чатов), ответила «всё работает штатно» и отправила человека в «Чистый лист».
 */

const SERVICES = [
  { service: 'anthropic', status: 'healthy', latency_ms: 40, last_error: null },
  { service: 'postgres', status: 'healthy', latency_ms: 2, last_error: null },
];

function prompt(health: any, language = 'ru'): string {
  const service = new SupportService({ query: async () => ({ rows: [] }) } as any);
  return (service as any).buildSystemPrompt({ language }, health);
}

describe('СТАТУС СЕРВИСОВ поддержки — строка об ассистентах в чатах', () => {
  it('авария идёт — сбой с начала по Москве, отвечает запасная', () => {
    const p = prompt({
      services: SERVICES,
      assistants_incident: { active: true, since: new Date('2026-12-14T09:15:00Z'), endedAt: null },
    });
    expect(p).toContain('✗ ассистенты в чатах: сбой с 14.12 12:15 МСК — основная модель недоступна, отвечает запасная');
  });

  it('авария закончилась — с какого по какое время', () => {
    const p = prompt({
      services: SERVICES,
      assistants_incident: {
        active: false, since: new Date('2026-12-14T09:15:00Z'), endedAt: new Date('2026-12-15T12:00:00Z'),
      },
    });
    expect(p).toContain('⚠ ассистенты в чатах: последний сбой с 14.12 12:15 МСК по 15.12 15:00 МСК — отвечала запасная модель');
  });

  it('аварий за неделю не было — так и сказано', () => {
    const p = prompt({ services: SERVICES, assistants_incident: null });
    expect(p).toContain('✓ ассистенты в чатах: отвечает основная модель, сбоев за неделю не было');
  });

  it('журнал аварий не прочитан — строки об ассистентах нет, а не «сбоев не было»', () => {
    const p = prompt({ services: SERVICES });
    expect(p).not.toContain('ассистенты в чатах:');
  });

  it('проб ещё нет, а авария идёт — строка об ассистентах всё равно есть', () => {
    const p = prompt({
      services: [],
      assistants_incident: { active: true, since: new Date('2026-12-14T09:15:00Z'), endedAt: null },
    });
    expect(p).toContain('✗ ассистенты в чатах: сбой с 14.12 12:15 МСК');
  });

  it('проба anthropic подписана тем, что она проверяет', () => {
    const p = prompt({ services: SERVICES, assistants_incident: null });
    expect(p).toContain('✓ anthropic (Claude на нашем сервере — Маша и служебные вызовы, не чаты ассистентов): healthy');
  });
});

describe('правило поддержки на «стало дороже и дольше»', () => {
  const p = prompt(undefined);

  it('сверить время жалобы со строкой об ассистентах', () => {
    expect(p).toContain('Жалоба «ответы стали дороже», «дольше» или «хуже» — сверь её время со строкой «ассистенты в чатах»');
  });

  it('сбой — признать, не винить длину разговора и не слать в «Чистый лист»', () => {
    expect(p).toContain('это сбой на нашей стороне');
    expect(p).toContain('длина разговора ни при чём, «Чистый лист» не предлагай');
  });

  it('эскалировать с высоким приоритетом и временем сбоя, возврат не обещать', () => {
    expect(p).toContain('escalate_to_owner с urgency high и временем сбоя в summary');
    expect(p).toContain('команда проверит списания за это время');
    expect(p).not.toMatch(/вернём (лишнее|токены)/);
  });

  it('подпись кнопки — на языке пользователя', () => {
    expect(prompt(undefined, 'en')).toContain('«Fresh start» не предлагай');
  });
});

describe('getServiceHealth — авария релея из журнала сторожа', () => {
  it('отдаёт строки проб и аварию', async () => {
    const since = new Date('2026-12-14T09:15:00Z');
    const pg = {
      query: jest.fn(async (sql: string) => {
        if (/FROM service_health/.test(sql)) return { rows: SERVICES };
        if (/FROM monitor_alert_state/.test(sql)) {
          return {
            rows: [
              { component: RELAY_FALLBACK_COMPONENT, alerted: true, updated_at: new Date() },
              { component: RELAY_FALLBACK_SINCE, alerted: true, updated_at: since },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const h = await new SupportService(pg as any).getServiceHealth();
    expect(h.services).toEqual(SERVICES);
    expect(h.assistants_incident).toEqual({ active: true, since, endedAt: null });
  });

  it('журнал не прочитался — пробы на месте, авария undefined', async () => {
    const pg = {
      query: jest.fn(async (sql: string) => {
        if (/FROM service_health/.test(sql)) return { rows: SERVICES };
        throw new Error('relation "monitor_alert_state" does not exist');
      }),
    };
    const h = await new SupportService(pg as any).getServiceHealth();
    expect(h.services).toEqual(SERVICES);
    expect(h.assistants_incident).toBeUndefined();
  });

  it('читает все три строки журнала', async () => {
    const pg = { query: jest.fn(async () => ({ rows: [] })) };
    await new SupportService(pg as any).getServiceHealth();
    const call = (pg.query.mock.calls as any[]).find((c) => /monitor_alert_state/.test(c[0]));
    expect(call[1]).toEqual([[RELAY_FALLBACK_COMPONENT, RELAY_FALLBACK_SINCE, RELAY_FALLBACK_LAST_SINCE]]);
  });
});
