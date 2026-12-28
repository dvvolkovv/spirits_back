import { CalendarController } from './calendar.controller';

it('адреса подтверждения: владелец — из токена, правки — из тела', async () => {
  const calendar = {
    setProposalStatus: jest.fn(async () => true),
    getProposal: jest.fn(async () => ({ kind: 'event', event: { title: 'X', datetime: '2026-07-20T15:00:00' }, status: 'accepted' })),
    createEvent: jest.fn(async () => ({ ok: true, created: 1, failed: 0 })),
    revertProposalToPending: jest.fn(), createTaskFromProposal: jest.fn(), remindAbout: jest.fn(),
  };
  const c = new CalendarController(calendar as any);
  await expect(c.acceptProposal({ userId: 'u1' }, 'p', { durationMin: 45, userId: 'чужой' } as any)).resolves.toMatchObject({ outcome: 'accepted' });
  expect(calendar.setProposalStatus).toHaveBeenCalledWith('u1', 'p', 'accepted', { durationMin: 45 });
  await expect(c.acceptProposal({ userId: 'u1' }, 'p', undefined as any)).resolves.toMatchObject({ outcome: 'accepted' });
  await expect(c.dismissProposal({ userId: 'u1' }, 'p')).resolves.toEqual({ outcome: 'dismissed' });
});

describe('карточка ждёт решения', () => {
  const make = (status: any, proposal: any = { status: 'pending', connected: false, kind: 'event' }) => {
    const calendar = {
      getProposal: jest.fn(async () => proposal),
      getStatus: jest.fn(async () => status),
      canRemind: jest.fn(async () => false),
    };
    return { calendar, get: () => new CalendarController(calendar as any).proposal({ userId: 'u1' }, 'p') };
  };

  it('подключён ли календарь — на сейчас, а не на момент ответа ассистента', async () => {
    await expect(make({ connected: true }).get()).resolves.toMatchObject({ connected: true });
    await expect(make({ connected: false, talerid: { connected: true } }).get()).resolves.toMatchObject({ connected: true });
    const gone = make({ connected: false }, { status: 'pending', connected: true, kind: 'event' });
    await expect(gone.get()).resolves.toMatchObject({ connected: false });
  });

  it('есть ли куда напомнить — тоже в ответе: без этого карточка обещала бы пустое', async () => {
    const c = make({ connected: false });
    await expect(c.get()).resolves.toMatchObject({ canRemind: false });
    expect(c.calendar.canRemind).toHaveBeenCalledWith('u1');
  });

  it('уже решённую не досматриваем, чужая — «not found»', async () => {
    const done = make({ connected: false }, { status: 'accepted', connected: true, kind: 'event' });
    await expect(done.get()).resolves.toEqual({ status: 'accepted', connected: true, kind: 'event' });
    expect(done.calendar.getStatus).not.toHaveBeenCalled();
    await expect(make({ connected: false }, null).get()).resolves.toEqual({ error: 'not found' });
  });
});
