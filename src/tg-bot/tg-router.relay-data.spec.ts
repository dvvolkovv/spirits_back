import { TgRouterService } from './tg-router.service';
import { relaySessionKey } from '../chat/relay-session';

function makeRouter(rows: Record<string, any[]>, neo4j?: any) {
  const pg = {
    query: jest.fn(async (sql: string) => {
      for (const [k, v] of Object.entries(rows)) if (sql.includes(k)) return { rows: v };
      return { rows: [] };
    }),
  };
  const agents = {
    getAgentByName: jest.fn(async (n: string) => (n === 'Кира' ? { id: 21, name: 'Кира', system_prompt: 'Ты Кира.' } : null)),
    getAgentById: jest.fn(async (id: string) => ({ id: Number(id), name: 'Роман', system_prompt: 'Ты Роман.' })),
  };
  const svc = new TgRouterService(pg as any, null as any, null as any, agents as any, null as any, neo4j);
  return { svc, pg, agents };
}

const UUID = 'a1b2c3d4-0000-4000-8000-000000000005';
const PRIVATE = { id: 'c', owner_user_id: 'u1', tg_chat_id: 777 } as any;
const GROUP = { id: 'c', owner_user_id: 'u1', tg_chat_id: -100500, preset_agent_id: '12' } as any;

describe('данные роутера для хода через релей', () => {
  it('ассистент лички — выбранный в вебе, id как у веб-чата', async () => {
    const { svc } = makeRouter({ preferred_agent: [{ preferred_agent: 'Кира' }] });
    expect(await svc.privateAssistantId({ id: 'c', owner_user_id: 'u1', tg_chat_id: 777 } as any)).toBe('21');
  });

  it('свой ассистент — custom:<id>; не нашёлся выбранный — дефолтный 12', async () => {
    const { svc } = makeRouter({ preferred_agent: [{ preferred_agent: 'Нет такого' }] });
    expect(await svc.privateAssistantId({ id: 'c', owner_user_id: 'u1', tg_chat_id: 777, custom_agent_id: 5 } as any)).toBe('custom:5');
    expect(await svc.privateAssistantId({ id: 'c', owner_user_id: 'u1', tg_chat_id: 777 } as any)).toBe('12');
  });

  it('в вебе выбран свой ассистент владельца — тот же custom:<uuid>, под которым веб хранит разговор', async () => {
    // Веб-чат шлёт assistantId = selectedAssistant.id: у штатного это agents.id,
    // у своего — `custom:<uuid>`, и тем же `custom:<uuid>` он пишет в
    // preferred_agent (change-agent с name синтетической карточки). От этого id
    // строятся ключ сессии релея и сессия ленты `${userId}_${assistantId}`.
    const { svc, pg, agents } = makeRouter({
      preferred_agent: [{ preferred_agent: `custom:${UUID}` }],
      custom_agents: [{ id: UUID, system_prompt: 'Я Маркиз.' }],
    });
    const id = await svc.privateAssistantId(PRIVATE);
    expect(id).toBe(`custom:${UUID}`);
    expect(relaySessionKey('u1', id, 'ru')).toBe(`u1_custom:${UUID}_ru`);
    // Только свой — как resolveAgent веб-чата: чужим кастомным не воспользоваться.
    const call = pg.query.mock.calls.find((c: any[]) => String(c[0]).includes('custom_agents'))!;
    expect(String(call[0])).toMatch(/owner_user_id/);
    expect((call as any[])[1]).toEqual([UUID, 'u1']);
    expect(agents.getAgentByName).not.toHaveBeenCalled();
  });

  it('свой ассистент из preferred_agent не у владельца или с битым id — дефолтный 12', async () => {
    const notOwned = makeRouter({ preferred_agent: [{ preferred_agent: `custom:${UUID}` }] });
    expect(await notOwned.svc.privateAssistantId(PRIVATE)).toBe('12');

    const broken = makeRouter({ preferred_agent: [{ preferred_agent: 'custom:не-uuid' }] });
    expect(await broken.svc.privateAssistantId(PRIVATE)).toBe('12');
    // Битый id в базу не уходит: колонка uuid уронила бы запрос, а с ним и ход.
    expect(broken.pg.query.mock.calls.some((c: any[]) => String(c[0]).includes('custom_agents'))).toBe(false);
  });

  it('pendingTail: реплики после последнего ответа бота, по порядку, с именами в группе', async () => {
    const { svc, pg } = makeRouter({
      "role = 'user'": [
        { id: '42', tg_user_name: 'Вася', content: 'второе' },
        { id: '41', tg_user_name: 'Петя', content: 'первое' },
      ],
    });
    expect(await svc.pendingTail({ id: 'c' } as any, { names: true }))
      .toEqual({ text: '[Петя]: первое\n\n[Вася]: второе', lastId: '42' });
    expect((await svc.pendingTail({ id: 'c' } as any, { names: false })).text).toBe('первое\n\nвторое');
    expect(String(pg.query.mock.calls[0][0])).toMatch(/role = 'assistant'/);
  });

  it('pendingTail: lastId — самой новой реплики хвоста, строкой (bigint из pg)', async () => {
    const { svc } = makeRouter({
      "role = 'user'": [
        // Больше Number.MAX_SAFE_INTEGER: числом отметка исказилась бы.
        { id: '9007199254740993', tg_user_name: 'Вася', content: 'новая' },
        { id: '7', tg_user_name: 'Петя', content: 'старая' },
      ],
    });
    expect((await svc.pendingTail({ id: 'c' } as any, { names: true })).lastId).toBe('9007199254740993');
  });

  it('pendingTail: новых реплик нет — пустой текст и отметки нет', async () => {
    const { svc } = makeRouter({});
    expect(await svc.pendingTail({ id: 'c' } as any, { names: true })).toEqual({ text: '', lastId: null });
    expect(await svc.pendingTail({ id: 'c' } as any, { names: false, afterId: '41' })).toEqual({ text: '', lastId: null });
  });

  it('pendingTail: длинный хвост обрезается с начала, свежие реплики остаются', async () => {
    const { svc } = makeRouter({ "role = 'user'": [{ id: '5', tg_user_name: 'Вася', content: `${'x'.repeat(13_000)}КОНЕЦ` }] });
    const { text: t, lastId } = await svc.pendingTail({ id: 'c' } as any, { names: false });
    expect(t.startsWith('…\n')).toBe(true);
    expect(t.endsWith('КОНЕЦ')).toBe(true);
    expect(t.length).toBe(12_002);
    expect(lastId).toBe('5');
  });

  it('pendingTail с отметкой: реплики с id больше неё, сравнение по bigint параметром', async () => {
    const { svc, pg } = makeRouter({ "role = 'user'": [{ id: '43', tg_user_name: 'Вася', content: 'во время хода' }] });
    expect(await svc.pendingTail({ id: 'c' } as any, { names: true, afterId: '41' }))
      .toEqual({ text: '[Вася]: во время хода', lastId: '43' });
    const [sql, params] = pg.query.mock.calls[0] as any[];
    expect(String(sql)).toMatch(/id > \$2::bigint/);
    expect(String(sql)).not.toMatch(/role = 'assistant'/);
    expect(params).toEqual(['c', '41']);
  });

  it('pendingTail: кривая отметка — как без неё, в базу не уходит', async () => {
    for (const afterId of ['41; DROP TABLE x', 'abc', '', '-1', '4.5', null]) {
      const { svc, pg } = makeRouter({ "role = 'user'": [{ id: '42', tg_user_name: 'Вася', content: 'x' }] });
      await svc.pendingTail({ id: 'c' } as any, { names: true, afterId });
      const [sql, params] = pg.query.mock.calls[0] as any[];
      expect(String(sql)).toMatch(/role = 'assistant'/);
      expect(String(sql)).not.toMatch(/\$2/);
      expect(params).toEqual(['c']);
    }
  });

  describe('relayPersona', () => {
    it('группа: ссылка — ассистент чата, персона — его промпт', async () => {
      const { svc } = makeRouter({});
      expect(await svc.relayPersona(GROUP)).toEqual({ ref: '12', systemPrompt: 'Ты Роман.' });
    });

    it('группа со своим ассистентом — custom:<id> и его промпт с кризисным правилом', async () => {
      const { svc } = makeRouter({ custom_agents: [{ name: 'Маркиз', system_prompt: 'Я Маркиз.' }] });
      const p = await svc.relayPersona({ ...GROUP, preset_agent_id: null, custom_agent_id: 5 });
      expect(p.ref).toBe('custom:5');
      expect(p.systemPrompt).toContain('Я Маркиз.');
      expect(p.systemPrompt).toMatch(/КРИЗИСНАЯ СИТУАЦИЯ/);
    });

    it('личка: ссылка и персона — того ассистента, чей это разговор в вебе', async () => {
      const kira = makeRouter({ preferred_agent: [{ preferred_agent: 'Кира' }] });
      expect(await kira.svc.relayPersona(PRIVATE)).toEqual({ ref: '21', systemPrompt: 'Ты Кира.' });

      // Свой ассистент из preferred_agent: персона — его, а не дефолтный Роман,
      // иначе ссылка и персона разошлись бы.
      const own = makeRouter({
        preferred_agent: [{ preferred_agent: `custom:${UUID}` }],
        custom_agents: [{ id: UUID, system_prompt: 'Я Маркиз.' }],
      });
      const p = await own.svc.relayPersona(PRIVATE);
      expect(p.ref).toBe(`custom:${UUID}`);
      expect(p.systemPrompt).toContain('Я Маркиз.');
      expect(p.systemPrompt).toMatch(/КРИЗИСНАЯ СИТУАЦИЯ/);
    });
  });

  describe('relayColdHistory', () => {
    it('до последнего ответа бота включительно; реплики хвоста хода в историю не идут', async () => {
      const { svc } = makeRouter({
        "role IN ('user','assistant')": [
          { role: 'user', tg_user_name: 'Вася', content: 'сделай таблицу' },
          { role: 'assistant', tg_user_name: null, content: 'Привет!' },
          { role: 'user', tg_user_name: 'Петя', content: 'привет' },
        ],
      });
      expect(await svc.relayColdHistory({ id: 'c' } as any)).toBe('USER: [Петя]: привет\n\nASSISTANT: Привет!');
    });

    it('бот ещё не отвечал — истории нет: всё уйдёт хвостом хода', async () => {
      const { svc } = makeRouter({
        "role IN ('user','assistant')": [{ role: 'user', tg_user_name: 'Вася', content: 'привет' }],
      });
      expect(await svc.relayColdHistory({ id: 'c' } as any)).toBe('');
    });

    it('с отметкой — по id через bigint-параметр; кривая отметка — как без неё', async () => {
      const marked = makeRouter({});
      await marked.svc.relayColdHistory({ id: 'c' } as any, { upToId: '41' });
      const [sql, params] = marked.pg.query.mock.calls[0] as any[];
      expect(String(sql)).toMatch(/id <= \$2::bigint/);
      expect(params).toEqual(['c', '41']);

      for (const upToId of ['41 OR 1=1', 'abc', '', null]) {
        const { svc, pg } = makeRouter({});
        await svc.relayColdHistory({ id: 'c' } as any, { upToId });
        expect((pg.query.mock.calls[0] as any[])[1]).toEqual(['c']);
      }
    });
  });

  it('профиль владельца для тела хода — из графа, с учётом сольности чата', async () => {
    const neo4j = { getProfileDescription: jest.fn(async () => '  Любит кофе. ') };
    const { svc } = makeRouter({ 'count(DISTINCT tg_user_id)': [{ n: 2 }] }, neo4j);
    expect(await svc.ownerProfileForTurn(GROUP)).toBe('Любит кофе.');
    expect(neo4j.getProfileDescription).toHaveBeenCalledWith('u1', { includePrivate: false });
  });
});
