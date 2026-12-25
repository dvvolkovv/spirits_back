import * as fs from 'fs';
import * as path from 'path';
import { VideoService } from './video.service';

/**
 * Метка хода чата в задании видео (задача 23 плана tg-bot-via-relay):
 * generate_video хода Telegram передаёт её в createJob, она ложится в
 * video_jobs.chat_turn_id, и ход находит свои ролики по ней, а не по
 * владельцу и времени. Форма, поддержка и веб зовут createJob без метки —
 * их INSERT прежний.
 */
const TURN = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const DTO = { mode: 'text2video', prompt: 'Кот говорит в камеру: «Привет»', aspectRatio: '16:9' } as any;

/** Сервис с базой-заглушкой (как в video.omni-pipeline.spec.ts): пишет SQL и параметры. */
function makeService() {
  const queries: Array<{ sql: string; params: any[] }> = [];
  const answer = (sql: string, params: any[] = []) => {
    queries.push({ sql, params });
    if (/COUNT\(\*\)::int AS n FROM video_jobs/.test(sql)) return { rows: [{ n: 0 }], rowCount: 1 };
    if (/SELECT tokens FROM ai_profiles_consolidated/.test(sql)) return { rows: [{ tokens: 10_000_000 }], rowCount: 1 };
    if (/INSERT INTO video_jobs/.test(sql)) return { rows: [{ id: 'job-1' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  };
  const pg = {
    query: jest.fn(async (sql: string, params?: any[]) => answer(sql, params)),
    getClient: jest.fn(async () => ({ query: async (sql: string, params?: any[]) => answer(sql, params), release() {} })),
  };
  const veo = { isConfigured: () => true, startGenerate: jest.fn(async () => 'v1_base') };
  const svc: any = new VideoService(pg as any, veo as any, {} as any);
  svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { svc, queries, pg };
}

const insertOf = (queries: Array<{ sql: string; params: any[] }>) => queries.find((q) => /INSERT INTO video_jobs/.test(q.sql))!;

describe('VideoService.createJob — метка хода', () => {
  it('метка уходит в createVeoJob', async () => {
    const { svc } = makeService();
    const veoJob = jest.spyOn(svc, 'createVeoJob').mockResolvedValue({ jobId: 'j', status: 'processing', tokensSpent: 1 });
    await svc.createJob('u1', DTO, { chatTurnId: TURN });
    expect(veoJob).toHaveBeenCalledWith('u1', expect.objectContaining({ model: 'veo-3.1-fast' }), { chatTurnId: TURN });
  });

  it('с меткой — chat_turn_id в INSERT задания', async () => {
    const { svc, queries } = makeService();
    await svc.createJob('u1', DTO, { chatTurnId: TURN });
    const ins = insertOf(queries);
    expect(ins.sql).toMatch(/own_voice, chat_turn_id\)/);
    expect(ins.sql).toMatch(/\$10,\$11\)/);
    expect(ins.params).toHaveLength(11);
    expect(ins.params[10]).toBe(TURN);
  });

  // Без метки INSERT тот же, что до задачи 23: колонка остаётся NULL, а форма,
  // поддержка и веб не зависят от миграции 005 — её сбой старт не роняет.
  it.each([
    ['без opts', undefined],
    ['chatTurnId: null', { chatTurnId: null }],
  ])('%s — INSERT прежний, chat_turn_id не пишется (NULL)', async (_label, opts) => {
    const { svc, queries } = makeService();
    await svc.createJob('u1', DTO, opts);
    const ins = insertOf(queries);
    expect(ins.sql).not.toMatch(/chat_turn_id/);
    expect(ins.sql).toMatch(/own_voice\)\s+VALUES/);
    expect(ins.params).toHaveLength(10);
  });
});

describe('VideoService.onModuleInit — миграция 005', () => {
  const SQL_005 = fs.readFileSync(path.join(__dirname, 'migrations', '005_video_jobs_chat_turn.sql'), 'utf8');
  const SQL_004 = fs.readFileSync(path.join(__dirname, 'migrations', '004_image_tokens.sql'), 'utf8');

  it('применяется на старте после 004', async () => {
    const { svc, pg } = makeService();
    await svc.onModuleInit();
    svc.onModuleDestroy();
    const sqls = pg.query.mock.calls.map(([sql]) => sql);
    // Обе на месте — иначе indexOf отдал бы -1, и сравнение порядка прошло бы впустую.
    expect(sqls).toContain(SQL_004);
    expect(sqls).toContain(SQL_005);
    expect(sqls.indexOf(SQL_005)).toBeGreaterThan(sqls.indexOf(SQL_004));
    expect(sqls.filter((s) => s === SQL_005)).toHaveLength(1);
  });

  it('сбой миграции — в журнал ошибок, старт не падает, поллер запущен', async () => {
    const { svc, pg } = makeService();
    pg.query.mockImplementation(async (sql: string) => {
      if (sql === SQL_005) throw new Error('canceling statement due to lock timeout');
      return { rows: [], rowCount: 0 };
    });
    await expect(svc.onModuleInit()).resolves.toBeUndefined();
    expect(svc.pollTimer).not.toBeNull();
    svc.onModuleDestroy();
    expect(svc.logger.error).toHaveBeenCalledWith(expect.stringMatching(/video migration 005 failed.*lock timeout/));
  });
});
