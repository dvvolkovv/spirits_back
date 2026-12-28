import { GrammyError, HttpError } from 'grammy';
import { ReminderDispatchService, shouldRouteToReminders } from './reminder-dispatch.service';

/** Отправка напоминаний: кому, когда и что при сбое. */
describe('ReminderDispatchService', () => {
  const ID = '11111111-1111-4111-a111-111111111111';
  const NOW = new Date('2027-01-14T06:00:00Z'); // 09:00 в Москве
  const min = (n: number) => new Date(NOW.getTime() + n * 60_000);
  const row = (o: any = {}): any => ({
    id: ID, userId: 'u', title: 'Позвонить', source: 'linkeon_task', refUid: 'ref', anchor: '2027-01-14T09:00:00', recurrence: null,
    tz: 'Europe/Moscow', leadMin: 0, occurrence: '2027-01-14T09:00:00', dueAt: NOW, attempts: 1, snoozed: false, ...o,
  });
  const api = (error_code: number, parameters: any = {}) =>
    new GrammyError('x', { ok: false, error_code, description: 'x', parameters } as any, 'sendMessage', {});

  function make(o: { rows?: any[]; state?: any; mode?: 'on' | 'off'; owner?: number | null; cfg?: any; send?: any; pushed?: any } = {}) {
    let batch: any[] | null = o.rows ?? [row()];
    const reminders = {
      releaseStuck: jest.fn(async () => 0),
      claimDue: jest.fn(async () => { const b = batch ?? []; batch = null; return b; }),
      advance: jest.fn(async (..._a: any[]) => {}), retry: jest.fn(async (..._a: any[]) => {}), postpone: jest.fn(async (..._a: any[]) => {}),
      cancelByRef: jest.fn(async (..._a: any[]) => {}), cancel: jest.fn(async (..._a: any[]) => null), snooze: jest.fn(async (..._a: any[]) => min(60)),
      get: jest.fn(async (id: string) => (id === ID ? (o.rows ?? [row()])[0] : null)),
    };
    const target = {
      state: jest.fn(async (): Promise<any> => { if (o.state instanceof Error) throw o.state; return o.state === undefined ? { state: 'open', title: 'Позвонить' } : o.state; }),
      done: jest.fn(async (..._a: any[]) => true),
    };
    const push = { sendPush: jest.fn(async (..._a: any[]) => { if (o.pushed instanceof Error) throw o.pushed; return o.pushed ?? 1; }) };
    const grammy = {
      sendMessage: jest.fn(async (..._a: any[]) => { if (o.send) throw o.send; return { message_id: 77 }; }),
      editMessageText: jest.fn(async (..._a: any[]) => ({})), answerCallbackQuery: jest.fn(async () => ({})),
    };
    const identity = { getIdentityByLinkeonId: jest.fn(async () => (o.owner === null ? null : { tgUserId: o.owner ?? 5 })) };
    const settings = { calendarMode: jest.fn(async () => o.mode ?? 'on') };
    const pg = { query: jest.fn(async () => ({ rows: [{ language: 'ru' }] })) };
    const configs = { getActiveByTgChatId: jest.fn(async () => (o.cfg === undefined ? { id: 'cfg-p', owner_user_id: 'u' } : o.cfg)) };
    const relayTurn = { recordReminder: jest.fn(async (..._a: any[]) => {}) };
    const svc = new ReminderDispatchService(reminders as any, target as any, push as any, grammy as any, identity as any, settings as any, pg as any, configs as any, relayTurn as any);
    (svc as any).logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    return { svc, reminders, target, push, grammy, identity, settings, configs, relayTurn };
  }
  const buttons = (call: any[]) => call[call.length - 1]?.reply_markup?.inline_keyboard?.flat().map((b: any) => b.callback_data) ?? [];
  beforeEach(() => { jest.useFakeTimers({ now: NOW }); });
  afterEach(() => { jest.useRealTimers(); });

  describe('в срок', () => {
    it('личка с кнопками и пуш; строка закрыта сообщением', async () => {
      const m = make();
      await m.svc.tick();
      const call = m.grammy.sendMessage.mock.calls[0];
      expect(call.slice(0, 2)).toEqual([5, '⏰ Позвонить']);
      expect(buttons(call)).toEqual([`rem:done:${ID}:20270114`, `rem:hour:${ID}:20270114`]);
      expect(m.push.sendPush).toHaveBeenCalledWith('u', expect.objectContaining({ title: 'Напоминание', body: '⏰ Позвонить' }));
      expect(m.reminders.advance).toHaveBeenCalledWith(expect.objectContaining({ id: ID }), { now: NOW, sent: true, chatId: 5, messageId: 77 });
    });

    it('встреча — «в 15:00», без кнопок', async () => {
      const m = make({ rows: [row({ source: 'linkeon_event', leadMin: 30, occurrence: '2027-01-14T09:30:00' })], state: null });
      await m.svc.tick();
      expect(m.grammy.sendMessage.mock.calls[0][1]).toBe('⏰ В 09:30 — Позвонить');
      expect(buttons(m.grammy.sendMessage.mock.calls[0])).toEqual([]);
    });

    it('переключатель выключен или Telegram не привязан — только пуш', async () => {
      for (const o of [{ mode: 'off' as const }, { owner: null }]) {
        const m = make(o);
        await m.svc.tick();
        expect(m.grammy.sendMessage).not.toHaveBeenCalled();
        expect(m.push.sendPush).toHaveBeenCalledTimes(1);
        expect(m.reminders.advance).toHaveBeenCalledWith(expect.anything(), { now: NOW, sent: true });
      }
    });

    it('сбой одного не останавливает остальных; пуш упал — Telegram всё равно уходит', async () => {
      const m = make({ rows: [row(), row({ id: 'b', userId: 'v' })], pushed: new Error('push') });
      m.grammy.sendMessage.mockRejectedValueOnce(new TypeError('x'));
      await m.svc.tick();
      expect(m.grammy.sendMessage).toHaveBeenCalledTimes(2);
      expect(m.reminders.advance).toHaveBeenCalledTimes(2);
    });

    it('тики не накладываются', async () => {
      const m = make();
      let release!: (v: any) => void;
      m.reminders.releaseStuck.mockReturnValueOnce(new Promise((r) => { release = r; }));
      const first = m.svc.tick();
      await m.svc.tick();
      expect(m.reminders.releaseStuck).toHaveBeenCalledTimes(1);
      release(0);
      await first;
      await m.svc.tick();
      expect(m.reminders.releaseStuck).toHaveBeenCalledTimes(2);
    });
  });

  describe('память о напоминании', () => {
    it('ушло в личку — записано в разговор; сбой записи второго сообщения не даёт', async () => {
      const m = make();
      m.relayTurn.recordReminder.mockRejectedValue(new Error('нет связи'));
      await m.svc.tick();
      expect(m.configs.getActiveByTgChatId).toHaveBeenCalledWith(5);
      expect(m.relayTurn.recordReminder).toHaveBeenCalledWith(expect.objectContaining({ id: 'cfg-p' }), '⏰ Позвонить');
      expect(m.reminders.advance).toHaveBeenCalledTimes(1);
      expect(m.reminders.retry).not.toHaveBeenCalled();
    });

    it('не дошло, лички нет или она чужая — не пишем', async () => {
      for (const o of [{ send: api(403) }, { cfg: null }, { cfg: { id: 'x', owner_user_id: 'другой' } }]) {
        const m = make(o);
        await m.svc.tick();
        expect(m.relayTurn.recordReminder).not.toHaveBeenCalled();
      }
    });
  });

  describe('сверка с делом', () => {
    it('день рутины закрыт — молча дальше; дело удалено или закрыто — напоминания сняты', async () => {
      const closed = make({ state: { state: 'closed' } });
      await closed.svc.tick();
      expect(closed.reminders.advance).toHaveBeenCalledWith(expect.anything(), { now: NOW });
      const gone = make({ state: { state: 'gone' } });
      await gone.svc.tick();
      expect(gone.reminders.cancelByRef).toHaveBeenCalledWith('u', 'ref');
      for (const m of [closed, gone]) {
        expect(m.grammy.sendMessage).not.toHaveBeenCalled();
        expect(m.push.sendPush).not.toHaveBeenCalled();
      }
    });

    it('перенесли позже — ждём нового срока; «через час» за сроком дела не ходит', async () => {
      const m = make({ state: { state: 'open', title: 'Позвонить', due: min(90) } });
      await m.svc.tick();
      expect(m.reminders.postpone).toHaveBeenCalledWith(expect.objectContaining({ id: ID }), min(90), NOW);
      expect(m.grammy.sendMessage).not.toHaveBeenCalled();
      const s = make({ rows: [row({ snoozed: true })], state: { state: 'open', title: 'Позвонить', due: min(90) } });
      await s.svc.tick();
      expect(s.grammy.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('у этого дня рутины свой срок — о нём говорит отдельная строка, даже если срок уже прошёл', async () => {
      const m = make({ rows: [row({ recurrence: { freq: 'daily' } })], state: { state: 'open', title: 'Позвонить', due: min(-60) } });
      await m.svc.tick();
      expect(m.reminders.postpone).toHaveBeenCalledWith(expect.objectContaining({ id: ID }), min(-60), NOW);
      expect(m.grammy.sendMessage).not.toHaveBeenCalled();
      expect(m.push.sendPush).not.toHaveBeenCalled();
    });

    it('переименовали — новое название', async () => {
      const m = make({ state: { state: 'open', title: 'Позвонить маме' } });
      await m.svc.tick();
      expect(m.grammy.sendMessage.mock.calls[0][1]).toBe('⏰ Позвонить маме');
    });

    it('узнать не удалось (null или сбой) — шлём: лишнее лучше пропущенного', async () => {
      for (const state of [null, new Error('HTTP 429')]) {
        const m = make({ state });
        await m.svc.tick();
        expect(m.grammy.sendMessage).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('сбои и опоздания', () => {
    it('Telegram точно не принял — через 1, 5 и 15 минут, потом хватит; пуш — только в первый раз', async () => {
      for (const [attempts, wait] of [[1, 1], [2, 5], [3, 15]] as const) {
        const m = make({ rows: [row({ attempts })], send: api(502) });
        await m.svc.tick();
        expect(m.reminders.retry).toHaveBeenCalledWith(expect.anything(), min(wait));
        expect(m.reminders.advance).not.toHaveBeenCalled();
        expect(m.push.sendPush).toHaveBeenCalledTimes(attempts === 1 ? 1 : 0);
      }
      const last = make({ rows: [row({ attempts: 4 })], send: api(502) });
      await last.svc.tick();
      expect(last.reminders.retry).not.toHaveBeenCalled();
      expect(last.reminders.advance).toHaveBeenCalledTimes(1);
    });

    it('сбой до отправки — через минуту заново, попытка не потрачена, пуш ещё не ушёл', async () => {
      const mode = make();
      mode.settings.calendarMode.mockRejectedValue(new Error('база'));
      const owner = make();
      owner.identity.getIdentityByLinkeonId.mockRejectedValue(new Error('база'));
      for (const m of [mode, owner]) {
        await m.svc.tick();
        expect(m.push.sendPush).not.toHaveBeenCalled();
        expect(m.grammy.sendMessage).not.toHaveBeenCalled();
        expect(m.reminders.retry).toHaveBeenCalledWith(expect.objectContaining({ id: ID }), min(1), false);
        expect(m.reminders.advance).not.toHaveBeenCalled();
      }
    });

    it('429 с ожиданием дольше нашего — ждём, сколько просит Telegram', async () => {
      const m = make({ send: api(429, { retry_after: 180 }) });
      await m.svc.tick();
      expect(m.reminders.retry).toHaveBeenCalledWith(expect.anything(), min(3));
    });

    it('бот заблокирован или исход неизвестен — не повторяем', async () => {
      for (const send of [api(403), new HttpError('x', Object.assign(new Error('x'), { code: 'ECONNRESET' }) as any)]) {
        const m = make({ send });
        await m.svc.tick();
        expect(m.reminders.retry).not.toHaveBeenCalled();
        expect(m.reminders.advance).toHaveBeenCalledTimes(1);
      }
    });

    it('Telegram завис — через минуту исход неизвестен, остальные не ждут вечно', async () => {
      const m = make();
      m.grammy.sendMessage.mockReturnValueOnce(new Promise(() => {}) as any);
      const tick = m.svc.tick();
      await jest.advanceTimersByTimeAsync(60_000);
      await tick;
      expect(m.reminders.advance).toHaveBeenCalledTimes(1);
      expect(m.reminders.retry).not.toHaveBeenCalled();
    });

    it('опоздали больше чем на 5 минут — говорим, когда должно было прийти; больше чем на 12 часов — не шлём', async () => {
      const late = make({ rows: [row({ dueAt: min(-6) })] });
      await late.svc.tick();
      expect(late.grammy.sendMessage.mock.calls[0][1]).toBe('⏰ Позвонить\nДолжно было прийти в 08:54.');
      const old = make({ rows: [row({ dueAt: min(-12 * 60 - 1) })] });
      await old.svc.tick();
      expect(old.grammy.sendMessage).not.toHaveBeenCalled();
      expect(old.push.sendPush).not.toHaveBeenCalled();
      expect(old.reminders.advance).toHaveBeenCalledWith(expect.anything(), { now: NOW });
    });
  });

  describe('кнопки', () => {
    const press = (m: any, data: string, from = 5) =>
      m.svc.handleCallback({ id: 'cb', data, from: { id: from }, message: { chat: { id: 5 }, message_id: 77 } });

    it('«Сделано» — за день из кнопки, даже если строка уже ушла на завтра', async () => {
      const m = make({ rows: [row({ recurrence: { freq: 'daily' }, occurrence: '2027-01-15T09:00:00' })] });
      await press(m, `rem:done:${ID}:20270114`);
      expect(m.target.done).toHaveBeenCalledWith(expect.objectContaining({ id: ID }), '2027-01-14');
      const [chat, msg, text, opts] = m.grammy.editMessageText.mock.calls[0];
      expect([chat, msg, text]).toEqual([5, 77, '✓ Сделано: Позвонить']);
      expect(opts.reply_markup.inline_keyboard).toEqual([]);
    });

    it('«Через час» — новое напоминание, в ответе — местное время', async () => {
      const m = make();
      await press(m, `rem:hour:${ID}:20270114`);
      expect(m.reminders.snooze).toHaveBeenCalledWith(expect.objectContaining({ id: ID }), '2027-01-14', 60);
      expect(m.grammy.editMessageText.mock.calls[0][2]).toBe('⏰ Позвонить\nНапомню в 10:00.');
      expect(m.target.done).not.toHaveBeenCalled();
    });

    it('повтор — ещё и «Больше не напоминать», у встречи тоже; у разового и отложенного её нет', async () => {
      const daily = { recurrence: { freq: 'daily' } };
      const shown = async (o: any) => {
        const m = make({ rows: [row(o)] });
        await m.svc.tick();
        return buttons(m.grammy.sendMessage.mock.calls[0]).map((b: string) => b.split(':')[1]);
      };
      expect(await shown(daily)).toEqual(['done', 'hour', 'stop']);
      expect(await shown({ ...daily, source: 'linkeon_event' })).toEqual(['stop']);
      expect(await shown({})).toEqual(['done', 'hour']);
      expect(await shown({ ...daily, snoozed: true })).toEqual(['done', 'hour']);
    });

    it('«Больше не напоминать» снимает серию; дело не отмечается сделанным', async () => {
      const m = make({ rows: [row({ recurrence: { freq: 'daily' } })] });
      await press(m, `rem:stop:${ID}:20270114`);
      expect(m.reminders.cancel).toHaveBeenCalledWith('u', ID);
      expect(m.target.done).not.toHaveBeenCalled();
      const [, , text, opts] = m.grammy.editMessageText.mock.calls[0];
      expect(text).toBe('Больше не напомню: Позвонить');
      expect(opts.reply_markup.inline_keyboard).toEqual([]);
    });

    it('не получилось — кнопки остаются', async () => {
      const m = make();
      m.target.done.mockResolvedValue(false);
      await press(m, `rem:done:${ID}:20270114`);
      expect(m.grammy.editMessageText.mock.calls[0][2]).toContain('Нажмите ещё раз');
      expect(buttons(m.grammy.editMessageText.mock.calls[0])).toHaveLength(2);
    });

    it('чужой Telegram, чужая строка и мусор — часики гаснут, больше ничего', async () => {
      for (const [data, from] of [[`rem:done:${ID}:20270114`, 6], ['rem:done:22222222-2222-4222-a222-222222222222:20270114', 5], ['rem:мусор', 5]] as const) {
        const m = make();
        await press(m, data, from);
        expect(m.grammy.answerCallbackQuery).toHaveBeenCalledTimes(1);
        expect(m.target.done).not.toHaveBeenCalled();
        expect(m.grammy.editMessageText).not.toHaveBeenCalled();
      }
    });

    it('маршрут — только свои кнопки', () => {
      expect(shouldRouteToReminders(`rem:done:${ID}:20270114`)).toBe(true);
      expect(shouldRouteToReminders('cal:ok:x')).toBe(false);
    });
  });
});
