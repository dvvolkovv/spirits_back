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
