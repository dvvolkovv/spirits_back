import { TalerIdCalendarConnector, SourceUnavailable } from './talerid-calendar.connector';

describe('TalerIdCalendarConnector', () => {
  function makeOauth(overrides: Partial<Record<string, jest.Mock>> = {}) {
    return {
      getBackendAccessToken: jest.fn().mockResolvedValue('access-token-1'),
      ...overrides,
    } as any;
  }

  // Рутины TalerID отдаёт в list_schedule (recurrence+occurrences), разовые — в list_tasks.
  // Мок разводит вызовы по имени инструмента.
  function mockTasks(connector: TalerIdCalendarConnector, routines: any[], oneOff: any[] = []) {
    jest.spyOn(connector as any, 'callTool').mockImplementation((...args: any[]) => {
      const name = args[1];
      if (name === 'list_schedule') return Promise.resolve({ events: [], tasks: routines });
      if (name === 'list_tasks') return Promise.resolve(oneOff);
      return Promise.resolve([]);
    });
  }

  describe('listTasks — время рутины из due, а не хардкод 09:00', () => {
    const from = new Date('2026-08-30T00:00:00Z');
    const to = new Date('2026-09-02T00:00:00Z');
    const now = new Date('2026-08-30T05:00:00Z'); // 10:00 Asia/Yekaterinburg

    it('пояс человека: время рутины и «сегодня» — в нём', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      mockTasks(connector, [{
        uid: 'r', title: 'Уход', due: '2026-08-01T18:00:00Z', recurrence: { freq: 'daily' },   // 21:00 по Москве
        occurrences: [{ occurrenceDate: '2026-08-30', status: 'pending' }],
      }]);
      const out = await connector.listTasks('user-1', from, to, now, 'Europe/Moscow');
      expect(out.map((t) => t.due)).toEqual(['2026-08-30T18:00:00.000Z']);
    });

    it('вечерняя рутина берёт время-суток из t.due (16:00Z=21:00), а не 09:00 (bug 2026-08-30)', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      mockTasks(connector, [
        {
          uid: 'routine-evening', title: 'Уход за лицом вечером',
          due: '2026-08-30T16:00:00.000Z', // 21:00 локально
          recurrence: { freq: 'daily' },
          occurrences: [{ occurrenceDate: '2026-08-30', status: 'pending' }],
        },
      ]);
      const tasks = await connector.listTasks('u1', from, to, now);
      const r = tasks.find((t) => t.uid === 'routine-evening')!;
      expect(r.due).toBe('2026-08-30T16:00:00.000Z'); // вечер, НЕ 04:00Z (09:00)
    });

    it('dueOverride конкретного вхождения имеет приоритет', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      mockTasks(connector, [
        {
          uid: 'r-ov', title: 'Рутина', due: '2026-08-30T16:00:00.000Z',
          recurrence: { freq: 'daily' },
          occurrences: [{ occurrenceDate: '2026-08-30', status: 'pending', dueOverride: '2026-08-30T07:00:00.000Z' }],
        },
      ]);
      const tasks = await connector.listTasks('u1', from, to, now);
      expect(tasks.find((t) => t.uid === 'r-ov')!.due).toBe('2026-08-30T07:00:00.000Z');
    });

    it('без t.due — fallback на 09:00 локально (04:00Z)', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      mockTasks(connector, [
        { uid: 'r-none', title: 'Рутина без времени', recurrence: { freq: 'daily' },
          occurrences: [{ occurrenceDate: '2026-08-30', status: 'pending' }] },
      ]);
      const tasks = await connector.listTasks('u1', from, to, now);
      expect(tasks.find((t) => t.uid === 'r-none')!.due).toBe('2026-08-30T04:00:00.000Z');
    });
  });

  // Регрессия 2026-09-16: рекуррентные рутины ушли из list_tasks в list_schedule — если читать
  // только list_tasks, ежедневный уход за лицом молча пропадает. Плюс разовые дела и дедуп.
  describe('listTasks — source разделён: рутины из list_schedule, разовые из list_tasks', () => {
    const from = new Date('2026-09-16T00:00:00Z');
    const to = new Date('2026-09-18T00:00:00Z');
    const now = new Date('2026-09-16T05:00:00Z');

    it('рекуррентная рутина из list_schedule разворачивается в pending-вхождения (регрессия ухода за лицом)', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      mockTasks(connector, [
        { uid: 'face-morning', title: 'Уход за лицом утром', due: '2026-09-16T02:30:00.000Z',
          recurrence: { freq: 'daily' }, status: 'pending',
          occurrences: [
            { occurrenceDate: '2026-09-16', status: 'pending' },
            { occurrenceDate: '2026-09-17', status: 'pending' },
          ] },
      ], []);
      const tasks = await connector.listTasks('u1', from, to, now);
      const face = tasks.filter((t) => t.uid === 'face-morning');
      expect(face.length).toBe(2);
      expect(face.every((t) => t.isRoutine && !t.done && t.source === 'talerid')).toBe(true);
    });

    it('разовое дело берётся из list_tasks', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      mockTasks(connector, [], [
        { uid: 'oneoff-1', title: 'Купить SPF', status: 'pending', due: '2026-09-16T09:00:00.000Z' },
      ]);
      const tasks = await connector.listTasks('u1', from, to, now);
      expect(tasks.find((t) => t.uid === 'oneoff-1')).toBeTruthy();
    });

    it('uid-рутина из list_schedule НЕ дублируется её плоским инстансом из list_tasks', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      mockTasks(connector, [
        { uid: 'dup', title: 'Рутина', due: '2026-09-16T02:30:00.000Z', recurrence: { freq: 'daily' },
          occurrences: [{ occurrenceDate: '2026-09-16', status: 'pending' }] },
      ], [
        // тот же uid как плоский recurrence-инстанс в list_tasks — должен быть отфильтрован
        { uid: 'dup', title: 'Рутина', status: 'pending', recurrence: { freq: 'daily' }, due: '2026-09-16T02:30:00.000Z' },
      ]);
      const tasks = await connector.listTasks('u1', from, to, now);
      expect(tasks.filter((t) => t.uid === 'dup').length).toBe(1);
    });

    it('РАЗОВОЕ дело, попавшее и в list_schedule, и в list_tasks, НЕ дублируется (bug паспорт 2026-09-20)', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      // list_schedule отдаёт не только рутины, но и разовую задачу; та же — в list_tasks.
      mockTasks(connector, [
        { uid: 'lk-passport', title: 'заполнить паспорт', status: 'pending', due: '2026-09-16T04:00:00.000Z' },
      ], [
        { uid: 'lk-passport', title: 'заполнить паспорт', status: 'pending', due: '2026-09-16T04:00:00.000Z' },
      ]);
      const tasks = await connector.listTasks('u1', from, to, now);
      expect(tasks.filter((t) => t.uid === 'lk-passport').length).toBe(1);
    });

    it('падение list_schedule не роняет разовые из list_tasks (и наоборот)', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      jest.spyOn(connector as any, 'callTool').mockImplementation((...args: any[]) => {
        const name = args[1];
        if (name === 'list_schedule') return Promise.reject(new Error('mcp schedule down'));
        return Promise.resolve([{ uid: 'survivor', title: 'Дело', status: 'pending', due: '2026-09-16T09:00:00.000Z' }]);
      });
      const tasks = await connector.listTasks('u1', from, to, now);
      expect(tasks.find((t) => t.uid === 'survivor')).toBeTruthy();
    });
  });

  describe('listEvents', () => {
    it('maps TalerID startAt/endAt/title/id -> CalEvent with source talerid', async () => {
      const oauth = makeOauth();
      const connector = new TalerIdCalendarConnector(oauth);
      const callTool = jest
        .spyOn(connector as any, 'callTool')
        .mockResolvedValue([
          {
            id: 'evt-1',
            title: 'Стендап',
            type: 'EVENT',
            startAt: '2026-08-17T09:45:00+05:00',
            endAt: '2026-08-17T10:15:00+05:00',
          },
        ]);

      const start = new Date('2026-08-17T00:00:00Z');
      const end = new Date('2026-08-18T00:00:00Z');
      const result = await connector.listEvents('user-1', start, end);

      // TalerID filters on DATE-ONLY strings, not ISO datetimes (see connector).
      expect(callTool).toHaveBeenCalledWith('user-1', 'list_calendar_events', {
        from: '2026-08-17',
        to: '2026-08-18',
      });
      expect(result).toEqual([
        {
          at: new Date('2026-08-17T09:45:00+05:00').toISOString(),
          end: new Date('2026-08-17T10:15:00+05:00').toISOString(),
          title: 'Стендап',
          source: 'talerid',
          uid: 'evt-1',
        },
      ]);
    });

    it('intraday window (same UTC date) → to is bumped +1 day so the day is included', async () => {
      const oauth = makeOauth();
      const connector = new TalerIdCalendarConnector(oauth);
      const callTool = jest.spyOn(connector as any, 'callTool').mockResolvedValue([]);

      // 09:00..11:30 on the same day — both slice to 2026-08-17 → must bump `to`.
      await connector.listEvents('user-1', new Date('2026-08-17T09:00:00Z'), new Date('2026-08-17T11:30:00Z'));

      expect(callTool).toHaveBeenCalledWith('user-1', 'list_calendar_events', {
        from: '2026-08-17',
        to: '2026-08-18',
      });
    });

    it('no token (oauth returns null) -> []', async () => {
      const oauth = makeOauth({ getBackendAccessToken: jest.fn().mockResolvedValue(null) });
      const connector = new TalerIdCalendarConnector(oauth);
      // Do NOT stub callTool here — exercise the real callTool short-circuit on missing token.

      const result = await connector.listEvents('user-1', new Date(), new Date());

      expect(result).toEqual([]);
    });

    // С fd40f2a сбой — не пустой календарь: коннектор поднимает SourceUnavailable,
    // и TripService называет источник (trip-degraded.spec.ts).
    it('MCP error thrown -> SourceUnavailable', async () => {
      const oauth = makeOauth();
      const connector = new TalerIdCalendarConnector(oauth);
      jest.spyOn(connector as any, 'callTool').mockRejectedValue(new Error('mcp down'));

      await expect(connector.listEvents('user-1', new Date(), new Date())).rejects.toBeInstanceOf(SourceUnavailable);
    });

    it('parse/shape error (unexpected payload) -> []', async () => {
      const oauth = makeOauth();
      const connector = new TalerIdCalendarConnector(oauth);
      jest.spyOn(connector as any, 'callTool').mockResolvedValue({ garbage: true });

      const result = await connector.listEvents('user-1', new Date(), new Date());

      expect(result).toEqual([]);
    });
  });

  describe('createEvent', () => {
    it('single event -> exactly 1 create_calendar_event call with type EVENT and +05:00 offset startAt', async () => {
      const oauth = makeOauth();
      const connector = new TalerIdCalendarConnector(oauth);
      const callTool = jest.spyOn(connector as any, 'callTool').mockResolvedValue({ id: 'created-1' });

      const result = await connector.createEvent('user-1', {
        title: 'Созвон',
        datetime: '2026-08-17T09:45:00',
        durationMin: 30,
        note: 'важная встреча',
      });

      expect(callTool).toHaveBeenCalledTimes(1);
      const [userId, name, args]: [string, string, any] = callTool.mock.calls[0] as any;
      expect(userId).toBe('user-1');
      expect(name).toBe('create_calendar_event');
      expect(args.title).toBe('Созвон');
      expect(args.type).toBe('EVENT');
      expect(args.startAt).toBe('2026-08-17T09:45:00+05:00');
      expect(args.endAt).toBe('2026-08-17T10:15:00+05:00');
      expect(args.description).toBe('важная встреча');

      expect(result).toEqual({ created: 1, failed: 0, ids: ['created-1'] });
    });

    // Taler ID напоминает, только если попросили, и просроченное шлёт сразу — даже о прошедшем.
    it('напоминание: за 30 минут; скоро — за минуту; о прошедшем не просим', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-08-17T09:00:00+05:00'));
      try {
        const connector = new TalerIdCalendarConnector(makeOauth());
        const callTool = jest.spyOn(connector as any, 'callTool').mockResolvedValue({ id: 'x' });
        for (const t of ['09:31', '09:30', '09:01', '09:00', '08:00']) {
          await connector.createEvent('user-1', { title: 'X', datetime: `2026-08-17T${t}:00` });
        }
        expect((callTool.mock.calls as any[]).map((c) => c[2].reminder_minutes_before)).toEqual([30, 1, 1, undefined, undefined]);
      } finally {
        now.mockRestore();
      }
    });

    it('ключ записи: у каждого вхождения свой и тот же при повторе', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      const callTool = jest.spyOn(connector as any, 'callTool').mockResolvedValue({ id: 'x' });
      const e = { title: 'X', datetime: '', dates: ['2026-08-17T09:00:00', '2026-08-18T09:00:00'] };
      await connector.createEvent('user-1', e, 'Europe/Moscow', 'p1');
      await connector.createEvent('user-1', e, 'Europe/Moscow', 'p1');
      const keys = (callTool.mock.calls as any[]).map((c) => c[2].idempotency_key);
      expect(keys.slice(0, 2)).toEqual(['lk-p1-2026-08-17T09:00:00', 'lk-p1-2026-08-18T09:00:00']);
      expect(keys.slice(2)).toEqual(keys.slice(0, 2));
      callTool.mockClear();
      await connector.createEvent('user-1', e);
      expect((callTool.mock.calls as any[])[0][2]).not.toHaveProperty('idempotency_key');
    });

    it('пояс человека: начало и конец — с его смещением на дату события', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      const callTool = jest.spyOn(connector as any, 'callTool').mockResolvedValue({ id: 'x' });
      const e = { title: 'X', datetime: '2026-12-01T23:45:00', durationMin: 30 };
      await connector.createEvent('user-1', e, 'Europe/Berlin');
      await connector.createEvent('user-1', { ...e, datetime: '2026-07-01T09:00:00' }, 'Europe/Berlin');
      expect((callTool.mock.calls as any[]).map((c) => [c[2].startAt, c[2].endAt])).toEqual([
        ['2026-12-01T23:45:00+01:00', '2026-12-02T00:15:00+01:00'],
        ['2026-07-01T09:00:00+02:00', '2026-07-01T09:30:00+02:00'],
      ]);
    });

    it('recurrence weekly byDay MO-FR count:3 -> 3 create_calendar_event calls', async () => {
      const oauth = makeOauth();
      const connector = new TalerIdCalendarConnector(oauth);
      const callTool = jest.spyOn(connector as any, 'callTool').mockResolvedValue({ id: 'x' });

      const result = await connector.createEvent('user-1', {
        title: 'Ежедневный стендап',
        datetime: '2026-08-17T09:00:00', // Monday
        recurrence: { freq: 'weekly', byDay: ['MO', 'TU', 'WE', 'TH', 'FR'], count: 3 },
      });

      expect(callTool).toHaveBeenCalledTimes(3);
      expect(result.created).toBe(3);
      expect(result.failed).toBe(0);
      expect(result.ids).toHaveLength(3);
      for (const call of callTool.mock.calls as any[]) {
        expect(call[1]).toBe('create_calendar_event');
        expect(call[2].type).toBe('EVENT');
        expect(call[2].startAt).toMatch(/\+05:00$/);
      }
    });

    it('one of N calls fails -> partial success {created: N-1, failed: 1}', async () => {
      const oauth = makeOauth();
      const connector = new TalerIdCalendarConnector(oauth);
      const callTool = jest
        .spyOn(connector as any, 'callTool')
        .mockResolvedValueOnce({ id: 'ok-1' })
        .mockRejectedValueOnce(new Error('mcp create failed'))
        .mockResolvedValueOnce({ id: 'ok-3' });

      const result = await connector.createEvent('user-1', {
        title: 'Серия',
        datetime: '2026-08-17T09:00:00',
        recurrence: { freq: 'daily', count: 3 },
      });

      expect(callTool).toHaveBeenCalledTimes(3);
      expect(result).toEqual({ created: 2, failed: 1, ids: ['ok-1', 'ok-3'] });
    });

    it('no durationMin -> defaults to 60 minutes for endAt', async () => {
      const oauth = makeOauth();
      const connector = new TalerIdCalendarConnector(oauth);
      const callTool = jest.spyOn(connector as any, 'callTool').mockResolvedValue({ id: 'x' });

      await connector.createEvent('user-1', { title: 'Событие', datetime: '2026-08-17T09:00:00' });

      const args: any = callTool.mock.calls[0][2];
      expect(args.startAt).toBe('2026-08-17T09:00:00+05:00');
      expect(args.endAt).toBe('2026-08-17T10:00:00+05:00');
    });
  });

  // ⚠️ 429 от TalerID держался у владельца часами, и всё это время календарь выглядел
  // пустым, хотя утром события приходили. Ретрай тут не лечит: 429 — это «слишком часто».
  describe('последний удачный ответ переживает сбой источника', () => {
    const start = new Date('2026-10-16T00:00:00+05:00');
    const end = new Date('2026-10-23T00:00:00+05:00');

    it('после удачного ответа сбой несёт его с собой, но ОСТАЁТСЯ сбоем', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      const callTool = jest.spyOn(connector as any, 'callTool');

      callTool.mockResolvedValueOnce([
        { id: 'e1', title: 'Занятие Савы', startAt: '2026-10-17T08:15:00+05:00' },
      ]);
      const good = await connector.listEvents('user-1', start, end);
      expect(good).toHaveLength(1);

      callTool.mockRejectedValueOnce(new Error('HTTP 429 Too Many Requests'));
      await expect(connector.listEvents('user-1', start, end)).rejects.toMatchObject({
        name: 'SourceUnavailable',
      });

      // Подпорка приехала вместе с ошибкой — решение «показать старое» принимает вызывающий.
      callTool.mockRejectedValueOnce(new Error('HTTP 429 Too Many Requests'));
      const err = await connector.listEvents('user-1', start, end).catch((e) => e);
      expect(err).toBeInstanceOf(SourceUnavailable);
      expect(err.lastGood.items).toHaveLength(1);
      expect(err.lastGood.items[0].title).toBe('Занятие Савы');
      expect(err.lastGood.at).toBeInstanceOf(Date);
    });

    it('сбой БЕЗ прошлого удачного ответа подпорки не выдумывает', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      jest.spyOn(connector as any, 'callTool').mockRejectedValue(new Error('HTTP 429'));
      const err = await connector.listEvents('user-1', start, end).catch((e) => e);
      expect(err).toBeInstanceOf(SourceUnavailable);
      expect(err.lastGood).toBeUndefined();
    });

    it('подпорка на ПОЛЬЗОВАТЕЛЯ: чужой удачный ответ не подставляется', async () => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      const callTool = jest.spyOn(connector as any, 'callTool');
      callTool.mockResolvedValueOnce([
        { id: 'e1', title: 'Чужое событие', startAt: '2026-10-17T08:15:00+05:00' },
      ]);
      await connector.listEvents('user-1', start, end);

      callTool.mockRejectedValueOnce(new Error('HTTP 429'));
      const err = await connector.listEvents('user-2', start, end).catch((e) => e);
      expect(err.lastGood).toBeUndefined();
    });
  });

  describe('taskState — что с делом сейчас', () => {
    const rows = [
      { uid: 'a', title: 'Позвонить', due: '2027-01-14T06:00:00Z', status: 'pending' },
      { uid: 'b', title: 'Паспорт', status: 'done' },
      { uid: 'c', title: 'Уход', due: '2027-01-01T06:00:00Z', status: 'pending', recurrence: { freq: 'daily' }, occurrences: [
        { occurrenceDate: '2027-01-14', status: 'done' },
        { occurrenceDate: '2027-01-15', status: 'pending', dueOverride: '2027-01-15T12:00:00Z' },
        { occurrenceDate: '2027-01-16', status: 'skipped' },
      ] },
      { uid: 'd', title: 'Бег', status: 'dropped', recurrence: { freq: 'daily' }, occurrences: [] },
    ];
    const make = (answer: any) => {
      const connector = new TalerIdCalendarConnector(makeOauth());
      const callTool = jest.spyOn(connector as any, 'callTool');
      if (answer instanceof Error) callTool.mockRejectedValue(answer); else callTool.mockResolvedValue(answer);
      return { connector, callTool };
    };

    it('разовое и рутина за день', async () => {
      const { connector, callTool } = make(rows);
      expect(await connector.taskState('u', 'a')).toEqual({ state: 'open', title: 'Позвонить', due: new Date('2027-01-14T06:00:00Z') });
      expect(await connector.taskState('u', 'b')).toEqual({ state: 'gone' });
      expect(await connector.taskState('u', 'нет такого')).toEqual({ state: 'gone' });
      expect(await connector.taskState('u', 'c', '2027-01-14')).toEqual({ state: 'closed' });
      expect(await connector.taskState('u', 'c', '2027-01-16')).toEqual({ state: 'closed' });
      expect(await connector.taskState('u', 'c', '2027-01-15')).toEqual({ state: 'open', title: 'Уход', due: new Date('2027-01-15T12:00:00Z') });
      expect(await connector.taskState('u', 'd', '2027-01-15')).toEqual({ state: 'gone' });
      // Окно нужно только рутине: разовые list_tasks отдаёт все.
      expect(callTool).toHaveBeenLastCalledWith('u', 'list_tasks', { from: '2027-01-15', to: '2027-01-16', includeDone: true });
    });

    it('сбой, не подключён, непонятный ответ — null: «не узнали» нельзя принять за «удалено»', async () => {
      for (const answer of [new Error('HTTP 429'), { error: 'x' }, null]) {
        expect(await make(answer).connector.taskState('u', 'a')).toBeNull();
      }
      const off = new TalerIdCalendarConnector(makeOauth({ getBackendAccessToken: jest.fn().mockResolvedValue(null) }));
      expect(await off.taskState('u', 'a')).toBeNull();
    });
  });
});
