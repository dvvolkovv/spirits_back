import { BadRequestException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { VoiceCallInternalController } from './voice-call-internal.controller';
import { signBody } from './hmac';

describe('VoiceCallInternalController: доступ', () => {
  const SECRET = 'secret-for-tests';
  const body = { callId: 'call-1', specialist: 'Алексей', question: 'вопрос' };
  const raw = JSON.stringify(body);
  const req = (text: string) => ({ body: Buffer.from(text, 'utf8') }) as any;

  function makeCtl() {
    const jobs = { ask: jest.fn(async () => ({ status: 'asked', jobId: 'j1', specialist: 'Алексей' })) };
    const calls = {
      load: jest.fn(async () => ({ id: 'call-1', user_id: 'u1', agent_id: 12, room_name: 'room-1', status: 'active' })),
      isActive: jest.fn((c: { status: string }) => c.status === 'dialing' || c.status === 'active'),
      complete: jest.fn(),
      fail: jest.fn(),
    };
    const docs = { create: jest.fn(() => ({ status: 'accepted', docId: 'd1', title: 'Письмо' })) };
    const calendar = { quickAddFromText: jest.fn(async () => ({ status: 'created', title: 'занятие Савы с Вероникой', whenText: 'завтра 08:15', kind: 'event' })) };
    const recall = { search: jest.fn(async () => ([{ kind: 'note', title: 'Финансовая стратегия', date: '10.11.2026', text: 'ипотека, резерв' }])) };
    return {
      ctl: new VoiceCallInternalController(jobs as any, calls as any, docs as any, null as any, calendar as any, recall as any),
      jobs, calls, docs, calendar, recall,
    };
  }

  beforeEach(() => { process.env.VOICE_CALLBACK_SECRET = SECRET; });

  it('без подписи — 401', async () => {
    const { ctl, jobs } = makeCtl();
    await expect(ctl.ask('' as any, req(raw))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(jobs.ask).not.toHaveBeenCalled();
  });

  it('с чужой подписью — 401', async () => {
    const { ctl, jobs } = makeCtl();
    await expect(ctl.ask(signBody('wrong', raw), req(raw))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(jobs.ask).not.toHaveBeenCalled();
  });

  it('подпись верная, но тело подменено — 401', async () => {
    const { ctl } = makeCtl();
    const tampered = raw.replace('вопрос', 'другой вопрос');
    await expect(ctl.ask(signBody(SECRET, raw), req(tampered))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('верная подпись над кривым JSON — 400, а не 500', async () => {
    const { ctl } = makeCtl();
    const broken = '{не json';
    await expect(ctl.ask(signBody(SECRET, broken), req(broken))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('с верной подписью — проходит', async () => {
    const { ctl, jobs } = makeCtl();
    const res = await ctl.ask(signBody(SECRET, raw), req(raw));
    expect(res).toMatchObject({ status: 'asked' });
    expect(jobs.ask).toHaveBeenCalledWith('call-1', 'room-1', 'u1', 'Алексей', 'вопрос');
  });

  it('без секрета в окружении — 503, а не открытая ручка', async () => {
    const { ctl, jobs } = makeCtl();
    delete process.env.VOICE_CALLBACK_SECRET;
    await expect(ctl.ask(signBody(SECRET, raw), req(raw))).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(jobs.ask).not.toHaveBeenCalled();
  });

  it('секрет, появившийся в окружении ПОСЛЕ загрузки модуля, работает', async () => {
    // ConfigModule.forRoot() наполняет process.env позже вычисления
    // module-level констант. Если бы секрет кешировался на импорте, ручка
    // была бы мертва в проде при заданном .env — это и случилось однажды.
    const { ctl } = makeCtl();
    delete process.env.VOICE_CALLBACK_SECRET;
    process.env.VOICE_CALLBACK_SECRET = 'appeared-later';
    const res = await ctl.ask(signBody('appeared-later', raw), req(raw));
    expect(res).toMatchObject({ status: 'asked' });
  });

  it('вопрос по завершённому звонку отклоняется, к Claude не идём', async () => {
    const { ctl, jobs, calls } = makeCtl();
    calls.load = jest.fn(async () => ({ id: 'call-1', user_id: 'u1', room_name: 'room-1', status: 'completed' })) as any;
    const res = await ctl.ask(signBody(SECRET, raw), req(raw));
    expect(res).toMatchObject({ status: 'rejected' });
    expect(jobs.ask).not.toHaveBeenCalled();
  });

  describe('/document', () => {
    const docBody = { callId: 'call-1', title: 'Письмо', instructions: 'коротко', specialist: 'Виталий' };
    const docRaw = JSON.stringify(docBody);

    it('ручка документов тоже закрыта подписью', async () => {
      const { ctl, docs } = makeCtl();
      await expect(ctl.document('' as any, req(docRaw))).rejects.toBeInstanceOf(UnauthorizedException);
      expect(docs.create).not.toHaveBeenCalled();
    });

    it('с верной подписью документ ставится в работу', async () => {
      const { ctl, docs } = makeCtl();
      const res = await ctl.document(signBody(SECRET, docRaw), req(docRaw));
      expect(res).toMatchObject({ status: 'accepted' });
      // Имя специалиста обязано доехать: от него зависит, кто напишет
      // документ и в чей чат он ляжет.
      expect(docs.create).toHaveBeenCalledWith('call-1', 'room-1', 'u1', 'Письмо', 'коротко', 'Виталий');
    });

    it('документ по завершённому звонку не сочиняем', async () => {
      const { ctl, docs, calls } = makeCtl();
      calls.load = jest.fn(async () => ({ id: 'call-1', user_id: 'u1', room_name: 'room-1', status: 'completed' })) as any;
      const res = await ctl.document(signBody(SECRET, docRaw), req(docRaw));
      expect(res).toMatchObject({ status: 'rejected' });
      expect(docs.create).not.toHaveBeenCalled();
    });
  });

  describe('/meet-bot', () => {
    // Порт у каждого задания свой, и знает его только воркер (см.
    // AttendeeAudioHub) — эта ручка и есть тот момент, когда бэкенд узнаёт
    // адрес и может создать бота Attendee.
    const botBody = { callId: 'call-1', wsUrl: 'wss://my.linkeon.io/attendee/8141?callId=call-1' };
    const botRaw = JSON.stringify(botBody);

    function makeMeetCtl() {
      const jobs = { ask: jest.fn() };
      const calls = { load: jest.fn(), isActive: jest.fn(), complete: jest.fn(), fail: jest.fn() };
      const docs = { create: jest.fn() };
      const meetings = {
        attachBot: jest.fn(async () => ({ status: 'ok' })),
        noteFirstHuman: jest.fn(),
        sendChatMessage: jest.fn(async () => true),
      };
      return {
        ctl: new VoiceCallInternalController(jobs as any, calls as any, docs as any, meetings as any, null as any, null as any),
        meetings,
      };
    }

    it('тоже закрыта подписью', async () => {
      const { ctl, meetings } = makeMeetCtl();
      await expect(ctl.meetBot('' as any, req(botRaw))).rejects.toBeInstanceOf(UnauthorizedException);
      expect(meetings.attachBot).not.toHaveBeenCalled();
    });

    it('с верной подписью зовёт attachBot с callId и wsUrl воркера', async () => {
      const { ctl, meetings } = makeMeetCtl();
      const res = await ctl.meetBot(signBody(SECRET, botRaw), req(botRaw));
      expect(res).toEqual({ status: 'ok' });
      expect(meetings.attachBot).toHaveBeenCalledWith(
        'call-1', 'wss://my.linkeon.io/attendee/8141?callId=call-1',
      );
    });

    it('сообщение в чат встречи тоже закрыто подписью', async () => {
      const { ctl, meetings } = makeMeetCtl();
      const raw = JSON.stringify({ callId: 'call-1', text: 'держите ссылку' });
      await expect(ctl.meetingChat('' as any, req(raw))).rejects.toBeInstanceOf(UnauthorizedException);
      expect(meetings.sendChatMessage).not.toHaveBeenCalled();
    });

    it('сообщение в чат уходит и отвечает честным sent', async () => {
      // Тул в воркере синхронный: по этому полю ассистент решает, говорить
      // ли вслух «написал» или «написать не вышло».
      const { ctl, meetings } = makeMeetCtl();
      const raw = JSON.stringify({ callId: 'call-1', text: 'держите ссылку' });
      expect(await ctl.meetingChat(signBody(SECRET, raw), req(raw))).toEqual({ sent: true });
      expect(meetings.sendChatMessage).toHaveBeenCalledWith('call-1', 'держите ссылку');

      meetings.sendChatMessage.mockResolvedValue(false);
      expect(await ctl.meetingChat(signBody(SECRET, raw), req(raw))).toEqual({ sent: false });
    });

    it('неудача attachBot возвращается ответом, а не исключением', async () => {
      // Воркеру нужно синхронно узнать, есть ли смысл ждать подключения
      // Attendee, — 500-й здесь только сбил бы его с толку.
      const { ctl, meetings } = makeMeetCtl();
      meetings.attachBot.mockResolvedValue({ status: 'failed' });
      const res = await ctl.meetBot(signBody(SECRET, botRaw), req(botRaw));
      expect(res).toEqual({ status: 'failed' });
    });
  });

  // ⚠️ Дефект владельца 11.10.2026: он попросил Романа в звонке добавить занятие — Роман
  // не смог, и в логах нет даже ПОПЫТКИ. Причина: у него было пять инструментов
  // (спросить специалиста, посмотреть расписание, список, заметка, документ) и ни одного
  // на добавление. Ручки для голоса тоже не существовало.
  describe('calendar-add: голосом можно ДОБАВИТЬ, а не только посмотреть', () => {
    it('фраза целиком уходит в тот же разбор, что и у виджета', async () => {
      const { ctl, calendar } = makeCtl();
      const body = { callId: 'call-1', text: 'занятие Савы с Вероникой завтра в 8:15' };
      const raw2 = JSON.stringify(body);
      const res: any = await ctl.calendarAdd(signBody(SECRET, raw2), req(raw2));
      expect(calendar.quickAddFromText).toHaveBeenCalledWith('u1', body.text);
      expect(res.status).toBe('created');
    });

    it('без подписи — 401', async () => {
      const { ctl, calendar } = makeCtl();
      const raw2 = JSON.stringify({ callId: 'call-1', text: 'что-то' });
      await expect(ctl.calendarAdd('нет', req(raw2))).rejects.toThrow();
      expect(calendar.quickAddFromText).not.toHaveBeenCalled();
    });
  });

  // ⚠️ Дефект владельца 13.11.2026: «прочитай заметку, которую мы в прошлый раз сделали» —
  // Роман ответил «у меня нет прямого доступа читать твои заметки». Заметка существовала:
  // он сам её и записал. Память была односторонней — писала и не читала.
  describe('recall: ассистент может прочитать записанное', () => {
    const recallBody = { callId: 'call-1', query: 'финансовое будущее' };
    const recallRaw = JSON.stringify(recallBody);

    it('ищет по пользователю ЗВОНКА, а не по тому, что прислал воркер', async () => {
      const { ctl, recall } = makeCtl();
      const spoofed = JSON.stringify({ ...recallBody, userId: 'чужой' });
      const res = await ctl.recallMemory(signBody(SECRET, spoofed), req(spoofed));
      // Ассистент — тоже из звонка: по нему выбирается ветка переписки и его
      // же точка «Чистого листа». Аргументом его подменил бы кто угодно.
      expect(recall.search).toHaveBeenCalledWith('u1', 'финансовое будущее', undefined, 12);
      expect(res.items).toHaveLength(1);
    });

    it('мусорный kind не сужает поиск молча — считается «любое»', async () => {
      const { ctl, recall } = makeCtl();
      const body = JSON.stringify({ ...recallBody, kind: 'документы' });
      await ctl.recallMemory(signBody(SECRET, body), req(body));
      expect(recall.search).toHaveBeenCalledWith('u1', 'финансовое будущее', undefined, 12);
    });

    it('kind передаётся, когда он известный', async () => {
      const { ctl, recall } = makeCtl();
      const body = JSON.stringify({ ...recallBody, kind: 'note' });
      await ctl.recallMemory(signBody(SECRET, body), req(body));
      expect(recall.search).toHaveBeenCalledWith('u1', 'финансовое будущее', 'note', 12);
    });

    it('переписка — такой же известный вид, как заметка и разговор', async () => {
      const { ctl, recall } = makeCtl();
      const body = JSON.stringify({ ...recallBody, kind: 'chat' });
      await ctl.recallMemory(signBody(SECRET, body), req(body));
      expect(recall.search).toHaveBeenCalledWith('u1', 'финансовое будущее', 'chat', 12);
    });

    it('без подписи — 401, и поиск не выполняется', async () => {
      const { ctl, recall } = makeCtl();
      await expect(ctl.recallMemory('нет', req(recallRaw))).rejects.toBeInstanceOf(UnauthorizedException);
      expect(recall.search).not.toHaveBeenCalled();
    });

    it('звонок уже кончился — пусто, а не чтение задним числом', async () => {
      const { ctl, calls, recall } = makeCtl();
      calls.load.mockResolvedValueOnce({ id: 'call-1', user_id: 'u1', room_name: 'r', status: 'completed' } as any);
      const res = await ctl.recallMemory(signBody(SECRET, recallRaw), req(recallRaw));
      expect(res.items).toEqual([]);
      expect(recall.search).not.toHaveBeenCalled();
    });
  });
});
