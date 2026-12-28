import { readFileSync } from 'fs';
import { join } from 'path';
import { ChatToolsService } from './chat-tools';

function svc(status: any, conflicts: any[], findConflictsFn?: jest.Mock, channel = true) {
  const getStatusFn = jest.fn(async () => status);
  const findConflictsImpl = findConflictsFn || jest.fn(async () => conflicts);
  const saveProposalFn = jest.fn(async () => 'test-id');
  const calendar = { getStatus: getStatusFn, findConflicts: findConflictsImpl, saveProposal: saveProposalFn, canRemind: jest.fn(async () => channel) } as any;
  // остальные зависимости не нужны для этой ветки — передать заглушки
  return { svc: new ChatToolsService({} as any, {} as any, {} as any, {} as any, calendar, {} as any), findConflictsFn: findConflictsImpl, saveProposalFn };
}

describe('propose_calendar_event tool', () => {
  it('connected: returns proposal with conflicts', async () => {
    const { svc: service, findConflictsFn, saveProposalFn } = svc({ connected: true }, [{ title: 'Встреча', at: '2026-07-20T10:00:00Z' }]);
    const r: any = await service.executeTool('u1', 'propose_calendar_event', { title: 'Синк', datetime: '2026-07-20T15:00:00' });
    expect(r).toMatchObject({ ok: true, kind: 'calendar_proposal', connected: true, proposalId: 'test-id' });
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]).toEqual({ title: 'Встреча', at: '2026-07-20T10:00:00Z' });
    expect(r.itemKind).toBe('event');
    expect(saveProposalFn).toHaveBeenCalledWith('u1', expect.objectContaining({ title: 'Синк' }), true, r.conflicts, 'event', null);
  });
  it('not connected: пересечения — со встречами, которые хранит Linkeon', async () => {
    const own = { title: 'Приём', at: '2026-07-20T10:00:00Z' };
    const { svc: service, saveProposalFn } = svc({ connected: false }, [{ ...own, source: 'linkeon', uid: 'x' }]);
    const r: any = await service.executeTool('u1', 'propose_calendar_event', { title: 'Синк', datetime: '2026-07-20T15:00:00' });
    expect(r).toMatchObject({ ok: true, kind: 'calendar_proposal', connected: false, proposalId: 'test-id', conflicts: [own] });
    expect(saveProposalFn).toHaveBeenCalledWith('u1', expect.objectContaining({ title: 'Синк' }), false, [own], 'event', null);
  });
  it('kind=task, connected: returns proposal with itemKind task, no conflict check (no datetime)', async () => {
    const findConflictsFn = jest.fn(async () => []);
    const { svc: service, saveProposalFn } = svc({ connected: true }, [], findConflictsFn);
    const r: any = await service.executeTool('u1', 'propose_calendar_event', { title: 'Собрать вещи', kind: 'task' });
    expect(r).toMatchObject({ ok: true, kind: 'calendar_proposal', itemKind: 'task', connected: true, proposalId: 'test-id' });
    expect(r.conflicts).toEqual([]);
    expect(findConflictsFn).not.toHaveBeenCalled();
    expect(saveProposalFn).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ title: 'Собрать вещи' }),
      true,
      [],
      'task',
      null,
    );
  });

  it('подключён один Taler ID — календарь есть: карточка даёт добавить', async () => {
    const { svc: service, saveProposalFn } = svc({ connected: false, talerid: { connected: true } }, []);
    const r: any = await service.executeTool('u1', 'propose_calendar_event', { title: 'Синк', datetime: '2026-07-20T15:00:00' });
    expect(r.connected).toBe(true);
    expect(saveProposalFn).toHaveBeenCalledWith('u1', expect.anything(), true, [], 'event', null);
  });

  it('ход Telegram: метка хода — в предложение, модели — подсказка про карточку в личке', async () => {
    const turn = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
    const { svc: service, saveProposalFn } = svc({ connected: true }, []);
    const r: any = await service.executeTool(
      'u1', 'propose_calendar_event', { title: 'Синк', datetime: '2026-07-20T15:00:00' }, { turn, channel: 'telegram' },
    );
    expect(saveProposalFn).toHaveBeenCalledWith('u1', expect.anything(), true, [], 'event', turn);
    expect(r.note).toMatch(/в личку/);
    expect(r.note).toMatch(/не говори, что записал/i);
  });

  it('веб: подсказки про Telegram нет', async () => {
    const { svc: service } = svc({ connected: true }, []);
    const r: any = await service.executeTool('u1', 'propose_calendar_event', { title: 'Синк', datetime: '2026-07-20T15:00:00' }, { turn: null, channel: 'web' });
    expect(r).not.toHaveProperty('note');
  });
});

describe('напомнить некуда — ассистент говорит сразу', () => {
  const at = '2026-07-20T15:00:00';
  const call = (status: any, input: any, channel: boolean) =>
    svc(status, [], undefined, channel).svc.executeTool('u1', 'propose_calendar_event', { title: 'X', ...input }) as Promise<any>;

  it('дело со временем и встреча без календаря', async () => {
    for (const input of [{ kind: 'task', datetime: at }, { datetime: at }]) {
      const r = await call({ connected: false }, input, false);
      expect(r).toMatchObject({ ok: true, no_channel: true });
      expect(r.note).toMatch(/не обещай напомнить/i);
    }
  });

  it('есть куда, дело без времени или напомнит сам календарь — молчим', async () => {
    expect(await call({ connected: false }, { kind: 'task', datetime: at }, true)).not.toHaveProperty('no_channel');
    expect(await call({ connected: false }, { kind: 'task' }, false)).not.toHaveProperty('no_channel');
    expect(await call({ connected: true }, { datetime: at }, false)).not.toHaveProperty('no_channel');
  });
});

// Поток веба собирает метки по владельцу и времени: карточка группового хода Telegram,
// случившегося в те же секунды, без этого условия всплыла бы и в веб-чате.
it('веб берёт в ответ только свои предложения, без ходов Telegram', () => {
  const src = readFileSync(join(__dirname, 'chat.service.ts'), 'utf-8');
  const sql = src.match(/SELECT id FROM calendar_proposals[^`]*/g) ?? [];
  expect(sql).toHaveLength(1);
  expect(sql[0]).toContain('chat_turn_id IS NULL');
});
