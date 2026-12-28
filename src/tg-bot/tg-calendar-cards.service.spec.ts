import { TgCalendarCardsService } from './tg-calendar-cards.service';

/** Карточки событий в личке Telegram: кому уходят и что делает нажатие. */
describe('TgCalendarCardsService', () => {
  const A = '11111111-1111-4111-a111-111111111111';
  const B = '22222222-2222-4222-a222-222222222222';
  const EVENT = { title: 'Созвон', datetime: '2027-01-14T15:00:00' };
  const NOW = new Date('2027-01-13T09:00:00Z');

  function make(o: { ids?: string[]; owner?: number | null; proposal?: any; flipped?: boolean; created?: any; replaced?: any[]; sentAt?: Date } = {}) {
    const proposal = { event: EVENT, kind: 'event', status: 'pending', conflicts: [], timezone: 'Europe/Moscow', lastAt: EVENT.datetime, ...o.proposal };
    const calendar = {
      getProposal: jest.fn(async (): Promise<any> => proposal),
      setProposalStatus: jest.fn(async (..._a: any[]) => o.flipped ?? true),
      revertProposalToPending: jest.fn(async () => {}),
      createEvent: jest.fn(async (): Promise<any> => o.created ?? { ok: true, created: 1, failed: 0 }),
      createTaskFromProposal: jest.fn(async (): Promise<any> => [{ source: 'linkeon_task', uid: 't', event: EVENT }]),
      remindAbout: jest.fn(async () => true),
    };
    const store = {
      take: jest.fn(async () => o.ids ?? [A]),
      setMessage: jest.fn(async (..._a: any[]) => {}),
      owner: jest.fn(async (id: string) => (id === A ? { userId: 'u', sentAt: o.sentAt ?? NOW } : null)),
      replace: jest.fn(async (..._a: any[]) => o.replaced ?? []),
    };
    const grammy = {
      sendMessage: jest.fn(async (..._a: any[]) => ({ message_id: 77 })),
      editMessageText: jest.fn(async (..._a: any[]) => ({})),
      answerCallbackQuery: jest.fn(async () => ({})),
    };
    const identity = { getIdentityByLinkeonId: jest.fn(async () => (o.owner === null ? null : { tgUserId: o.owner ?? 5 })) };
    const pg = { query: jest.fn(async () => ({ rows: [{ lang: 'ru', language: 'ru' }] })) };
    const svc = new TgCalendarCardsService(calendar as any, store as any, grammy as any, identity as any, pg as any);
    return { svc, calendar, store, grammy };
  }
  const send = (m: any, sourceChatId = 5) => m.svc.sendForTurn({ userId: 'u', turn: B, sourceChatId, lang: 'ru' });
  const press = (m: any, verb: 'ok' | 'no', o: { id?: string; from?: number } = {}) =>
    m.svc.handleCallback({ id: 'cb', data: `cal:${verb}:${o.id ?? A}`, from: { id: o.from ?? 5 }, message: { chat: { id: 5 }, message_id: 77 } });
  const buttons = (call: any[]) => call[call.length - 1]?.reply_markup?.inline_keyboard?.flat().map((b: any) => b.callback_data);
  beforeEach(() => { jest.useFakeTimers({ now: NOW }); });
  afterEach(() => { jest.useRealTimers(); });

  it('карточка — в личку владельца, даже если просили из группы', async () => {
    const m = make();
    await send(m, -100500);
    expect(m.store.take).toHaveBeenCalledWith('u', B);
    const [chat, text] = m.grammy.sendMessage.mock.calls[0];
    expect(chat).toBe(5);
    expect(text).toContain('Созвон\nзавтра');
    expect(buttons(m.grammy.sendMessage.mock.calls[0])).toEqual([`cal:ok:${A}`, `cal:no:${A}`]);
    expect(m.store.setMessage).toHaveBeenCalledWith(A, 5, 77);
    expect(m.grammy.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('предложений нет — ни одного запроса в Telegram', async () => {
    const m = make({ ids: [] });
    await send(m);
    expect(m.grammy.sendMessage).not.toHaveBeenCalled();
  });

  it('личка закрыта — говорим об этом там, где спросили; одна упавшая карточка не уносит другие', async () => {
    const m = make({ ids: [A, B] });
    m.grammy.sendMessage.mockRejectedValueOnce(new Error('403: bot was blocked')).mockResolvedValue({ message_id: 78 });
    await send(m, -100500);
    expect(m.grammy.sendMessage.mock.calls.map((c) => c[0])).toEqual([5, 5, -100500]);
    expect(m.grammy.sendMessage.mock.calls[2][1]).toContain('Не могу написать вам в личку');
    expect(m.store.setMessage).toHaveBeenCalledWith(B, 5, 78);
  });

  it('поправка («нет, в десять»): прежняя карточка закрыта, кнопок на ней нет', async () => {
    const m = make({ replaced: [{ id: B, chatId: 5, messageId: 70 }] });
    await send(m);
    expect(m.store.replace).toHaveBeenCalledWith('u', 'Созвон', [A]);
    const [chat, msg, text, opts] = m.grammy.editMessageText.mock.calls[0];
    expect([chat, msg]).toEqual([5, 70]);
    expect(text).toContain('новая карточка');
    expect(opts.reply_markup.inline_keyboard).toEqual([]);
  });

  it('«Добавить»: записано, карточка показывает итог без кнопок', async () => {
    const m = make();
    await press(m, 'ok');
    expect(m.calendar.setProposalStatus).toHaveBeenCalledWith('u', A, 'accepted', {});
    expect(m.calendar.createEvent).toHaveBeenCalledWith('u', EVENT, A);
    const [, , text] = m.grammy.editMessageText.mock.calls[0];
    expect(text).toContain('✓ В календаре: Созвон');
    expect(buttons(m.grammy.editMessageText.mock.calls[0])).toEqual([]);
  });

  it('второе нажатие второй записи не создаёт, а показывает итог', async () => {
    const m = make({ flipped: false, proposal: { status: 'accepted' } });
    await press(m, 'ok');
    expect(m.calendar.createEvent).not.toHaveBeenCalled();
    expect(m.grammy.editMessageText.mock.calls[0][2]).toContain('✓ Уже добавлено');
  });

  it('«Отклонить»', async () => {
    const m = make();
    await press(m, 'no');
    expect(m.calendar.setProposalStatus).toHaveBeenCalledWith('u', A, 'dismissed');
    expect(m.grammy.editMessageText.mock.calls[0][2]).toBe('Отклонено: Созвон');
  });

  it('запись не удалась — кнопки остаются, причина в журнале, а не человеку', async () => {
    const m = make({ created: { ok: false, error: 'CalDAV PUT failed: 500' } });
    await press(m, 'ok');
    expect(m.grammy.editMessageText.mock.calls[0][2]).toContain('Нажмите «Добавить» ещё раз');
    expect(m.grammy.editMessageText.mock.calls[0][2]).not.toContain('CalDAV');
    expect(buttons(m.grammy.editMessageText.mock.calls[0])).toEqual([`cal:ok:${A}`, `cal:no:${A}`]);
  });

  it('чужой Telegram, чужая и несуществующая карточка — часики гаснут, больше ничего', async () => {
    for (const p of [{ from: 6 }, { id: B }, { id: 'мусор' }]) {
      const m = make();
      await press(m, 'ok', p);
      expect(m.grammy.answerCallbackQuery).toHaveBeenCalledTimes(1);
      expect(m.calendar.setProposalStatus).not.toHaveBeenCalled();
      expect(m.grammy.editMessageText).not.toHaveBeenCalled();
    }
  });

  it('пока карточка ждала, время прошло — не записываем; «запиши вчерашнее» — записываем', async () => {
    const late = make({ sentAt: new Date('2027-01-14T11:00:00Z') });
    jest.setSystemTime(new Date('2027-01-14T12:30:00Z'));
    await press(late, 'ok');
    expect(late.calendar.createEvent).not.toHaveBeenCalled();
    expect(late.calendar.setProposalStatus).toHaveBeenCalledWith('u', A, 'dismissed');
    expect(late.grammy.editMessageText.mock.calls[0][2]).toContain('Это время уже прошло');
    const past = make({ sentAt: new Date('2027-01-14T12:20:00Z') });
    await press(past, 'ok');
    expect(past.calendar.createEvent).toHaveBeenCalled();
  });
});
