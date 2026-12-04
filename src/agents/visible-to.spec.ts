import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';

/**
 * Скрытый ассистент, которого видят отдельные люди. Владелец 04.12.2026:
 * «верни мне Германа, только мне». Герман (id 8) выключен с 27.08.2026
 * (004_roster_update.sql), а `is_active` прячет строку от всех сразу —
 * адресного «кроме вот этого человека» не было.
 *
 * Список кому — колонка agents.visible_to (009_agent_visible_to.sql).
 * Эндпоинт /webhook/agents остаётся публичным: без токена, с чужим или
 * протухшим токеном он отдаёт тот же список, что и раньше.
 */
describe('getAgents — скрытый ассистент виден тем, кто в visible_to', () => {
  const makePg = () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }) as any;

  it('передаёт того, кто смотрит, третьим параметром', async () => {
    const pg = makePg();
    await new AgentsService(pg, {} as any).getAgents('ru', '79030169187');
    expect(pg.query.mock.calls[0][1][2]).toBe('79030169187');
  });

  it('без смотрящего передаёт null, а не пустую строку', async () => {
    const pg = makePg();
    await new AgentsService(pg, {} as any).getAgents('ru');
    expect(pg.query.mock.calls[0][1][2]).toBeNull();
  });

  it('выключенный проходит только через visible_to', async () => {
    const pg = makePg();
    await new AgentsService(pg, {} as any).getAgents('ru', 'u1');
    const sql = pg.query.mock.calls[0][0];
    expect(sql).toMatch(/a\.is_active\s+OR\s+\$3::text\s*=\s*ANY\(a\.visible_to\)/i);
    // Служебные строки не возвращает никакой visible_to: фильтр по имени
    // стоит отдельным условием, вне OR.
    expect(sql).toMatch(/WHERE\s+a\.name\s+<>\s+ALL\(\$2::text\[\]\)\s+AND\s+\(/i);
  });
});

describe('AgentsController.getAgents — необязательный токен', () => {
  function make(verifyAccess: (t: string) => any) {
    const agents = { getAgents: jest.fn().mockResolvedValue([{ id: 1 }]) };
    const jwt = { verifyAccess: jest.fn(verifyAccess) };
    const controller = new AgentsController(agents as any, jwt as any);
    const res: any = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
    };
    return { controller, agents, jwt, res };
  }
  const req = (authorization?: string) => ({ headers: authorization ? { authorization } : {} });

  it('с токеном доступа передаёт userId в сервис', async () => {
    const { controller, agents, jwt, res } = make(() => ({ userId: '79030169187', type: 'access' }));
    await controller.getAgents('ru', req('Bearer good') as any, res);
    expect(jwt.verifyAccess).toHaveBeenCalledWith('good');
    expect(agents.getAgents).toHaveBeenCalledWith('ru', '79030169187');
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('без заголовка — анонимный список', async () => {
    const { controller, agents, jwt, res } = make(() => ({ userId: 'x' }));
    await controller.getAgents('ru', req() as any, res);
    expect(jwt.verifyAccess).not.toHaveBeenCalled();
    expect(agents.getAgents).toHaveBeenCalledWith('ru', undefined);
  });

  // Протухший токен — обычное дело для открытой вкладки. 401 здесь запустил
  // бы обновление токена в apiClient ради списка, который и так публичный.
  it('с негодным токеном — анонимный список и 200, не 401', async () => {
    const { controller, agents, res } = make(() => { throw new Error('jwt expired'); });
    await controller.getAgents('ru', req('Bearer stale') as any, res);
    expect(agents.getAgents).toHaveBeenCalledWith('ru', undefined);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('ответ зависит от токена — не кэшировать общим кэшем', async () => {
    const { controller, res } = make(() => ({ userId: 'u1' }));
    await controller.getAgents('ru', req('Bearer good') as any, res);
    expect(res.set).toHaveBeenCalledWith('Vary', 'Authorization');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', expect.stringContaining('private'));
  });
});
