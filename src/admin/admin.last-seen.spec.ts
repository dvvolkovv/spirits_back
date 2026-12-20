import { AdminService } from './admin.service';

/**
 * «Зарегистрировался, но не заходил» — 20.12.2026 владелец спросил так про
 * двух новичков. Оба на самом деле входили: «Последняя активность» в админке
 * — это последнее СПИСАНИЕ токенов, и кто вошёл, но не писал, выглядит как
 * не заходивший. Настоящий последний заход пишется в user_devices при входе
 * и продлении токена.
 *
 * Второе: разговор из пробы без входа переносится в аккаунт с исходным
 * временем — то есть РАНЬШЕ регистрации, и без расхода (пробу оплачиваем мы).
 * В карточке это выглядело как «пользовался как-то снаружи». Такие реплики
 * помечаются from_trial.
 */

function fakePg(rows: Record<string, any[]> = {}) {
  const calls: Array<{ sql: string; params: any[] }> = [];
  return {
    calls,
    async query(sql: string, params: any[] = []) {
      calls.push({ sql, params });
      for (const [needle, value] of Object.entries(rows)) {
        if (sql.includes(needle)) return { rows: value };
      }
      return { rows: [] };
    },
  };
}

const PROFILE_ROW = [{
  phone: '79137566412',
  registered_at: '2026-12-18T08:02:16Z',
  balance: '45000',
  email: null,
  isadmin: false,
  preferred_agent: null,
  paid_count: 0,
  paid_rub: '0',
  referral_leader_name: null,
  spent_total: '0',
  spent_period: '0',
  last_active: null,
}];

describe('AdminService.getUserActivity — последний заход и реплики из пробы', () => {
  it('last_seen — позднейший заход по user_devices', async () => {
    const pg = fakePg({
      'FROM ai_profiles_consolidated a': PROFILE_ROW,
      'FROM user_devices': [{ last_seen: '2026-12-20T06:49:08Z' }],
    });
    const r = await new AdminService(pg as any).getUserActivity('79137566412');

    expect(r.user?.last_seen).toBe('2026-12-20T06:49:08Z');
    const sql = pg.calls.find(c => c.sql.includes('FROM user_devices'));
    expect(sql?.sql).toContain('MAX(last_seen)');
    expect(sql?.params).toEqual(['79137566412']);
  });

  it('заходов не было — last_seen null', async () => {
    const pg = fakePg({ 'FROM ai_profiles_consolidated a': PROFILE_ROW });
    const r = await new AdminService(pg as any).getUserActivity('79137566412');
    expect(r.user?.last_seen).toBeNull();
  });

  it('реплика раньше регистрации помечена from_trial, сравнение — с датой регистрации', async () => {
    const pg = fakePg({
      'FROM ai_profiles_consolidated a': PROFILE_ROW,
      SUBSTRING: [
        { id: '1', created_at: '2026-12-18T06:51:23Z', agent_id: 12, agent_name: 'Роман', role: 'human', preview: 'Я бухгалтер', source: 'web', channel_title: null, from_trial: true },
        { id: '2', created_at: '2026-12-18T09:00:00Z', agent_id: 12, agent_name: 'Роман', role: 'human', preview: 'после входа', source: 'web', channel_title: null, from_trial: false },
      ],
    });
    const r = await new AdminService(pg as any).getUserActivity('79137566412');

    expect(r.recentMessages.map((m: any) => m.from_trial)).toEqual([true, false]);
    const sql = pg.calls.find(c => c.sql.includes('SUBSTRING'));
    expect(sql?.sql).toContain('from_trial');
    expect(sql?.params).toContain('2026-12-18T08:02:16Z');
  });
});

describe('AdminService.getUsersTokensList — последний заход в списке', () => {
  it('last_seen берётся из user_devices', async () => {
    const pg = fakePg({
      'FROM ai_profiles_consolidated a': [{
        phone: '79091268405', registered_at: '2026-12-19T15:26:28Z', balance: '25000',
        spent_total: '0', spent_period: '0', last_active: null, paid_count: 0, paid_rub: '0',
        referral_leader_name: null, tg_messages: 0, tg_last_active: null, last_seen: '2026-12-20T06:49:08Z',
      }],
    });
    const r = await new AdminService(pg as any).getUsersTokensList({ sortBy: 'balance', hours: 720, limit: 500 });

    expect(r.users[0].last_seen).toBe('2026-12-20T06:49:08Z');
    expect(r.users[0].last_active).toBeNull();
    const sql = pg.calls.find(c => c.sql.includes('spent_period'))?.sql ?? '';
    expect(sql).toContain('user_devices');
  });
});
