import { CalendarService } from './calendar.service';

/**
 * ⚠️ Разбор живого звонка 10.12.2026. Человек голосом попросил ежедневное
 * напоминание на 21:30. Роман вызвал инструмент правильной фразой, ручка
 * ответила `created` — а напоминание встало на 9:41, то есть на ту минуту,
 * когда шёл разговор.
 *
 * Время терялось дважды. У нас — в `quickAddFromText`: у рутины `due` ставился
 * в `undefined`, и разобранный час (он доезжал до `decideQuickAdd` и обратно)
 * просто никуда не клался; в `recurrence` часа нет по форме, там только freq,
 * byDay и interval. Дальше в TalerID рутина без `due` разворачивается от
 * `createdAt` — отсюда 9:41.
 *
 * Третья беда отдельная: инструмент возвращал `whenText = 'рутина'`, без
 * времени, и Роман подтвердил вслух «в 21:30» по памяти о своей же реплике, а
 * не по ответу системы. Подтверждение, не опирающееся на ответ, — это и есть
 * зелёный тест, который ничего не держит: поэтому `whenText` теперь обязан
 * нести реальный час.
 *
 * Старый сторож (`quick-add-decide.spec.ts`, «рутина → создаём дело без
 * требования дня») проверял ровно отсутствие дня и про час молчал — мутация,
 * выбрасывающая время, оставалась зелёной.
 */

/** `localNow` приходит уже сдвинутым в местное время (+05:00) — как в quickAddFromText. */
const local = (iso: string) => new Date(`${iso}Z`);

const activeRowsPg = () => ({
  query: jest.fn(async (sql: string, _params?: unknown[]) => (String(sql).includes('SELECT state FROM user_id')
    ? { rows: [{ state: 'active' }] }
    : { rows: [] })),
});

describe('CalendarService.routineDue — у рутины есть ЧАС, а не только частота', () => {
  it('названное время ещё впереди → сегодня в это время', () => {
    expect(CalendarService.routineDue(undefined, '21:30', local('2026-12-10T09:41:00')))
      .toBe('2026-12-10T21:30:00+05:00');
  });

  it('названное время уже прошло → завтра в это же время', () => {
    expect(CalendarService.routineDue(undefined, '08:15', local('2026-12-10T09:41:00')))
      .toBe('2026-12-11T08:15:00+05:00');
  });

  it('ровно текущая минута → завтра: якорь строго в будущем', () => {
    expect(CalendarService.routineDue(undefined, '09:41', local('2026-12-10T09:41:00')))
      .toBe('2026-12-11T09:41:00+05:00');
  });

  it('перенос на завтра перешагивает конец месяца', () => {
    expect(CalendarService.routineDue(undefined, '07:00', local('2026-11-30T23:10:00')))
      .toBe('2026-12-01T07:00:00+05:00');
  });

  it('день назван явно → берём его, час не трогаем', () => {
    expect(CalendarService.routineDue('2026-12-15', '21:30', local('2026-12-10T09:41:00')))
      .toBe('2026-12-15T21:30:00+05:00');
  });

  it('часа не назвали → 09:00, по тому же правилу «впереди»', () => {
    expect(CalendarService.routineDue(undefined, undefined, local('2026-12-10T09:41:00')))
      .toBe('2026-12-11T09:00:00+05:00');
  });
});

describe('CalendarService.routineWhenText — Роман произносит РЕАЛЬНЫЙ час', () => {
  const due = (t: string) => `2026-12-10T${t}:00+05:00`;

  it('каждый день', () => {
    expect(CalendarService.routineWhenText({ freq: 'daily' }, due('21:30'))).toBe('каждый день в 21:30');
  });

  it('через день — «дня»', () => {
    expect(CalendarService.routineWhenText({ freq: 'daily', interval: 2 }, due('07:00'))).toBe('каждые 2 дня в 07:00');
  });

  it('раз в пять дней — «дней»', () => {
    expect(CalendarService.routineWhenText({ freq: 'daily', interval: 5 }, due('07:00'))).toBe('каждые 5 дней в 07:00');
  });

  it('понедельник–пятница → «по будням»', () => {
    expect(CalendarService.routineWhenText({ freq: 'weekly', byDay: ['MO', 'TU', 'WE', 'TH', 'FR'] }, due('08:15')))
      .toBe('по будням в 08:15');
  });

  it('суббота и воскресенье → «по выходным»', () => {
    expect(CalendarService.routineWhenText({ freq: 'weekly', byDay: ['SA', 'SU'] }, due('10:00')))
      .toBe('по выходным в 10:00');
  });

  it('отдельные дни называются и идут по порядку недели, а не по порядку ввода', () => {
    expect(CalendarService.routineWhenText({ freq: 'weekly', byDay: ['TH', 'MO'] }, due('19:00')))
      .toBe('по понедельникам и четвергам в 19:00');
  });

  it('неделя без дней', () => {
    expect(CalendarService.routineWhenText({ freq: 'weekly' }, due('09:00'))).toBe('каждую неделю в 09:00');
  });

  it('раз в три недели', () => {
    expect(CalendarService.routineWhenText({ freq: 'weekly', interval: 3 }, due('09:00'))).toBe('каждые 3 недели в 09:00');
  });
});

describe('quickAddFromText — час доезжает до дела (регрессия: 21:30 становилось 9:41)', () => {
  const mk = () => {
    const createTask = jest.fn().mockResolvedValue({ ok: true, uid: 't1' });
    const svc = new CalendarService(
      activeRowsPg() as any,
      { getConnection: jest.fn().mockResolvedValue({ status: 'connected' }) } as any,
      { createTask } as any,
      { create: jest.fn() } as any,
    );
    return { svc, createTask };
  };

  it('«ежедневное напоминание … в 21:30» → due в 21:30 и подтверждение с часом', async () => {
    const { svc, createTask } = mk();
    (svc as any).llmJson = jest.fn().mockResolvedValue(JSON.stringify({
      intent: 'add', kind: 'task', title: 'вечерний ритуал',
      date: null, time: '21:30', durationMin: null,
      recurrence: { freq: 'daily', interval: 1 }, deadline: null,
    }));

    const res = await svc.quickAddFromText('u', 'Ежедневное напоминание: вечерний ритуал в 21:30.');

    expect(res.status).toBe('created');
    const arg = createTask.mock.calls[0][1];
    expect(arg.due).toMatch(/^\d{4}-\d{2}-\d{2}T21:30:00\+05:00$/);
    expect(arg.recurrence).toEqual({ freq: 'daily', byDay: undefined, interval: 1 });
    // Ответ инструмента — единственное, на что Роману можно опереться вслух.
    expect(res.whenText).toBe('каждый день в 21:30');
  });

  it('рутина без часа по-прежнему создаётся — переспрашивать нечего', async () => {
    const { svc, createTask } = mk();
    (svc as any).llmJson = jest.fn().mockResolvedValue(JSON.stringify({
      intent: 'add', kind: 'task', title: 'зарядка',
      date: null, time: null, durationMin: null,
      recurrence: { freq: 'daily' }, deadline: null,
    }));

    const res = await svc.quickAddFromText('u', 'напоминай каждый день про зарядку');

    expect(res.status).toBe('created');
    expect(createTask.mock.calls[0][1].due).toMatch(/^\d{4}-\d{2}-\d{2}T09:00:00\+05:00$/);
    expect(res.whenText).toBe('каждый день в 09:00');
  });
});
