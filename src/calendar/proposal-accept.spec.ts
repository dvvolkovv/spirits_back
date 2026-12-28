import { acceptProposal, dismissProposal } from './proposal-accept';

/** Одно подтверждение предложения для веба, лаунчера и (часть 2) Telegram. */
describe('acceptProposal / dismissProposal', () => {
  const EVENT = { title: 'X', datetime: '2026-07-20T15:00:00' };
  const cal = (o: { flipped?: boolean; proposal?: any; created?: any; reminder?: boolean } = {}) => ({
    setProposalStatus: jest.fn(async (..._a: any[]) => o.flipped ?? true),
    getProposal: jest.fn(async (): Promise<any> => ('proposal' in o ? o.proposal : { kind: 'event', event: EVENT, status: 'accepted' })),
    revertProposalToPending: jest.fn(async () => {}),
    createEvent: jest.fn(async (): Promise<any> => o.created ?? { ok: true, created: 1, failed: 0 }),
    createTaskFromProposal: jest.fn(async (): Promise<any> => [{ source: 'linkeon_task', uid: 't', event: EVENT }]),
    remindAbout: jest.fn(async (..._a: any[]): Promise<boolean | undefined> => o.reminder),
  });
  const accept = (c: any, edits?: any) => acceptProposal(c, 'u', 'p', edits);

  it('первый записывает; второй узнаёт итог и ничего не создаёт', async () => {
    const first = cal();
    expect(await accept(first)).toEqual({ outcome: 'accepted', created: 1, failed: 0 });
    expect(first.createEvent).toHaveBeenCalledWith('u', EVENT, 'p');
    const second = cal({ flipped: false, proposal: { kind: 'event', event: EVENT, status: 'accepted' } });
    // Вместе с тем, что записано на самом деле: у второго в полях могло стоять другое время.
    expect(await accept(second, { datetime: '2026-07-20T18:00:00' })).toEqual({ outcome: 'already_accepted', kind: 'event', event: EVENT });
    expect(second.createEvent).not.toHaveBeenCalled();
  });

  it('дело — в дела, а не в календарь', async () => {
    const c = cal({ proposal: { kind: 'task', event: { title: 'X', dates: ['2026-07-20T09:00:00', '2026-07-21T09:00:00'] }, status: 'accepted' } });
    expect(await accept(c)).toEqual({ outcome: 'accepted', created: 2, failed: 0 });
    expect(c.createEvent).not.toHaveBeenCalled();
  });

  it('серия: сколько вышло и сколько нет — в ответе', async () => {
    expect(await accept(cal({ created: { ok: true, created: 3, failed: 2 } }))).toEqual({ outcome: 'accepted', created: 3, failed: 2 });
  });

  it('запись не удалась — предложение снова ждёт, причина — человеку', async () => {
    const c = cal({ created: { ok: false, error: 'Календарь не подключён' } });
    expect(await accept(c)).toEqual({ outcome: 'failed', error: 'Календарь не подключён' });
    expect(c.revertProposalToPending).toHaveBeenCalledWith('u', 'p');
  });

  it('бросок при записи — тоже обратно в ожидание, наружу не летит', async () => {
    const c = cal(); c.createEvent.mockRejectedValue(new Error('сеть'));
    expect(await accept(c)).toEqual({ outcome: 'failed', error: 'Не удалось записать' });
    expect(c.revertProposalToPending).toHaveBeenCalledTimes(1);
  });

  it('напоминание заводится по записанному и видно в ответе; его сбой запись не отменяет', async () => {
    const stored = [{ source: 'linkeon_event', uid: 'e', event: EVENT }];
    const own = cal({ created: { ok: true, created: 1, failed: 0, stored }, reminder: true });
    expect(await accept(own)).toEqual({ outcome: 'accepted', created: 1, failed: 0, storedIn: 'linkeon', reminder: true });
    expect(own.remindAbout).toHaveBeenCalledWith('u', 'p', stored);
    const task = cal({ proposal: { kind: 'task', event: EVENT, status: 'accepted' }, reminder: false });
    expect(await accept(task)).toMatchObject({ outcome: 'accepted', reminder: false });
    expect(task.revertProposalToPending).not.toHaveBeenCalled();
    // Событие в подключённом календаре: напомнит он сам, обещать за него нечего.
    const outer = await accept(cal());
    expect(outer).not.toHaveProperty('storedIn');
    expect(outer.reminder).toBeUndefined();
  });

  it('правки карточки: время, длительность, тип — и только они', async () => {
    const c = cal();
    await accept(c, { datetime: '2026-07-21T10:00', durationMin: 30, kind: 'task', title: 'подмена' });
    expect(c.setProposalStatus).toHaveBeenCalledWith('u', 'p', 'accepted', { datetime: '2026-07-21T10:00:00', durationMin: 30, kind: 'task' });
    const long = cal();
    await accept(long, { durationMin: 2880 });
    expect(long.setProposalStatus).toHaveBeenCalledWith('u', 'p', 'accepted', { durationMin: 2880 });
    const bad = cal();
    await accept(bad, { datetime: 'завтра', durationMin: -5, kind: 'x' });
    expect(bad.setProposalStatus).toHaveBeenCalledWith('u', 'p', 'accepted', {});
  });

  it('у дела стёрли время — null доходит до базы, у события без времени — отказ', async () => {
    const c = cal({ proposal: { kind: 'task', event: { title: 'X', datetime: null }, status: 'accepted' } });
    expect(await accept(c, { datetime: null, kind: 'task' })).toMatchObject({ outcome: 'accepted' });
    expect(c.setProposalStatus).toHaveBeenCalledWith('u', 'p', 'accepted', { datetime: null, kind: 'task' });
  });

  it('событие без времени (дело переключили в событие) — не записываем', async () => {
    const c = cal({ proposal: { kind: 'event', event: { title: 'X' }, status: 'accepted' } });
    expect(await accept(c)).toEqual({ outcome: 'failed', error: 'Укажите дату и время события' });
    expect(c.createEvent).not.toHaveBeenCalled();
    expect(c.revertProposalToPending).toHaveBeenCalled();
  });

  it('чужое или несуществующее — not_found; закрытое раньше — его настоящий итог', async () => {
    expect(await accept(cal({ flipped: false, proposal: null }))).toEqual({ outcome: 'not_found' });
    expect(await accept(cal({ flipped: false, proposal: { status: 'dismissed' } }))).toEqual({ outcome: 'already_dismissed' });
    expect(await dismissProposal(cal() as any, 'u', 'p')).toEqual({ outcome: 'dismissed' });
    expect(await dismissProposal(cal({ flipped: false, proposal: { status: 'accepted' } }) as any, 'u', 'p')).toEqual({ outcome: 'already_accepted' });
  });
});
