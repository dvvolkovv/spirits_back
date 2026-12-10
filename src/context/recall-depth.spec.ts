import { bestWindow } from './recall';
import { RecallService } from './recall.service';
import { ContextService } from './context.service';

/**
 * ⚠️ Разбор звонка 10.12.2026. Человек несколько недель вёл с ассистентом одну
 * тему, и каждый раз слышал вопросы, на которые уже отвечал. Контекст при этом
 * собрался полностью: `history=1672` при потолке 1800 — четыре последние
 * карточки, каждая обрезана до 400 знаков с головы, и обе карточки по теме
 * оборвались ровно там, где начинались факты. Витрина памяти (`memory=501`
 * при потолке 500) была срезана с хвоста — а с хвоста там стоит перечень
 * прошлых разговоров, то есть ровно то, по чему модель понимает, что тема уже
 * была. `recall` в том звонке не вызывался ни разу.
 *
 * Спека: `docs/superpowers/specs/2026-12-10-recall-depth-design.md`.
 */

const pgOf = (by: { summaries?: any[]; transcripts?: any[]; chat?: any[] }) => ({
  query: jest.fn(async (sql: string, _p?: unknown[]) => {
    const s = String(sql);
    if (s.includes('custom_chat_history')) return { rows: by.chat ?? [] };
    if (s.includes('transcript')) return { rows: by.transcripts ?? [] };
    return { rows: by.summaries ?? [] };
  }),
}) as any;

/** Разговор длиннее окна — иначе «окно» неотличимо от «всё целиком». */
const TALK = [
  { role: 'assistant', text: 'привет, с чего начнём' },
  { role: 'user', text: 'вчера ходил в автосервис' },
  { role: 'assistant', text: 'и как там' },
  { role: 'user', text: 'встретился с мастером' },
  { role: 'user', text: 'смета у мастера вышла 180 тысяч, это выше, чем мы считали' },
  { role: 'assistant', text: 'что будешь делать' },
  { role: 'user', text: 'пока думаю' },
  { role: 'assistant', text: 'хорошо, вернёмся к этому' },
];

describe('bestWindow — фрагмент это ОКНО вокруг совпавшей реплики', () => {
  const texts = TALK.map((t) => t.text);

  it('окно берёт соседей: цифра и вопрос к ней почти никогда не в одной реплике', () => {
    expect(bestWindow(texts, 'смета мастера', 2)).toEqual({ from: 2, to: 6 });
  });

  it('совпадение у начала — окно не уезжает за границу', () => {
    expect(bestWindow(texts, 'автосервис', 2)).toEqual({ from: 0, to: 3 });
  });

  it('совпадение у конца — окно упирается в последнюю реплику', () => {
    expect(bestWindow(['а', 'б', 'в', 'смета мастера'], 'смета', 2)).toEqual({ from: 1, to: 3 });
  });

  it('значимых слов в запросе нет → фрагмента нет: «то, что в прошлый раз» дословно не цитируют', () => {
    expect(bestWindow(texts, 'что мы в прошлый раз делали', 2)).toBeNull();
  });

  it('совпадений нет → пусто, а не первое попавшееся окно', () => {
    expect(bestWindow(texts, 'виза посольство', 2)).toBeNull();
  });
});

describe('RecallService.topicOf — в витрине стоит тема, а не служебный зачин', () => {
  it('зачин с точкой снимается так же, как с двоеточием', () => {
    expect(RecallService.topicOf('**О чём говорили.** Человек попросил пересчитать смету'))
      .toBe('Человек попросил пересчитать смету');
  });

  it('зачин занимает всю строку → темой становится следующая содержательная', () => {
    expect(RecallService.topicOf('**О чём говорили**\n\n1. **Ремонт машины.** мастер и смета'))
      .toBe('Ремонт машины. мастер и смета');
  });

  it('у резюме своя тема — её не трогаем', () => {
    expect(RecallService.topicOf('**Ремонт машины.** Был в сервисе')).toBe('Ремонт машины. Был в сервисе');
  });
});

describe('recall вглубь — расшифровка и переписка', () => {
  it('деталь, которой нет в резюме, находится в расшифровке — окном и с пометкой «дословно»', async () => {
    const pg = pgOf({
      summaries: [{ started_at: '2026-12-01T10:00:00Z', summary: '**О чём говорили.** Был в сервисе' }],
      transcripts: [{ started_at: '2026-12-01T10:00:00Z', summary: '**Ремонт машины.** Был в сервисе', transcript: TALK }],
    });

    const items = await new RecallService(pg).search('u1', 'смета мастера');

    const verbatim = items.find((i) => i.title.includes('дословно'));
    expect(verbatim).toBeDefined();
    expect(verbatim!.kind).toBe('talk');
    expect(verbatim!.title).toBe('Ремонт машины. Был в сервисе (дословно)');
    expect(verbatim!.text).toContain('Человек: смета у мастера вышла 180 тысяч');
    // Реплики вокруг — есть; дальние — нет.
    expect(verbatim!.text).toContain('Ты: и как там');
    expect(verbatim!.text).not.toContain('вернёмся к этому');
    // Кто говорит — видно: без этого модель приписывает слова человека себе.
    expect(verbatim!.text).toMatch(/^Ты: /);
  });

  it('переписка пары ищется вместе с соседним сообщением', async () => {
    const pg = pgOf({
      chat: [{
        created_at: '2026-11-20T08:00:00Z', sender_type: 'human', content: 'смета от мастера пришла',
        prev_who: 'ai', prev: 'что сказали в сервисе?',
        next_who: 'ai', next: 'посмотрю и сравню',
      }],
    });

    const items = await new RecallService(pg).search('u1', 'смета мастера', 'chat');

    expect(items.length).toBe(1);
    expect(items[0].kind).toBe('chat');
    expect(items[0].text).toContain('Человек: смета от мастера пришла');
    expect(items[0].text).toContain('что сказали в сервисе?');
    expect(items[0].text).toContain('посмотрю и сравню');
  });

  it('кусок переписки чистится от служебной разметки так же, как «Из переписки»', async () => {
    const pg = pgOf({
      chat: [{
        created_at: '2026-11-20T08:00:00Z', sender_type: 'human',
        content: '📎 [смета.pdf](/webhook/chat-uploads/6de37164-65b8-49b5-9dab-c3bf3d5d68ce) смета от мастера',
        prev_who: 'ai', prev: '{{voice_call: id=9141f437-d7e5-472f-a7a1-dd9458083c41}} Разговор 14 мин.',
        next_who: null, next: null,
      }],
    });

    const items = await new RecallService(pg).search('u1', 'смета мастера', 'chat');

    expect(items[0].text).toContain('📎 смета.pdf смета от мастера');
    expect(items[0].text).not.toContain('chat-uploads');
    expect(items[0].text).not.toContain('voice_call');
    expect(items[0].text).toContain('Ты: Разговор 14 мин.');
  });

  it('переписка берётся ПАРЫ, а не всего человека: чужой специалист Роману не рот', async () => {
    const pg = pgOf({ chat: [] });
    await new RecallService(pg).search('u1', 'смета мастера', 'chat', 12);

    const [sql, params] = pg.query.mock.calls[0];
    expect(sql).toContain('custom_chat_history');
    expect(sql).toContain('session_id = $1');
    expect(params[0]).toBe('u1_12');
  });

  it('неопределённый запрос не поднимает дословное: цитировать нечего', async () => {
    const pg = pgOf({ summaries: [{ started_at: '2026-12-01T10:00:00Z', summary: 'Свежий разговор' }] });

    const items = await new RecallService(pg).search('u1', 'что там было в прошлый раз');

    expect(items.every((i) => !i.title.includes('дословно'))).toBe(true);
    expect(pg.query.mock.calls.every(([sql]: any[]) => !String(sql).includes('custom_chat_history'))).toBe(true);
  });

  it('«Чистый лист»: пересказ остаётся, дословное отсекается точкой', async () => {
    const pg = pgOf({ summaries: [], transcripts: [], chat: [] });
    const resets = { get: jest.fn().mockResolvedValue(new Date('2026-12-05T00:00:00Z')) } as any;

    await new RecallService(pg, undefined, resets).search('u1', 'смета мастера', undefined, 12);

    const calls = pg.query.mock.calls.map(([sql, params]: any[]) => ({ sql: String(sql), params }));
    const summaries = calls.find((c: any) => !c.sql.includes('transcript') && !c.sql.includes('custom_chat_history'));
    const verbatim = calls.find((c: any) => c.sql.includes('transcript'));
    const chat = calls.find((c: any) => c.sql.includes('custom_chat_history'));

    // Решение владельца 17.11: итоги звонков точкой не отсекаются.
    expect(summaries!.params).toEqual(['u1']);
    // Дословное — отсекается, как «Из переписки» и подхват прошлого звонка.
    expect(verbatim!.params).toContain('2026-12-05T00:00:00.000Z');
    expect(chat!.params).toContain('2026-12-05T00:00:00.000Z');
  });
});

describe('витрина укладывается в бюджет САМА — её не режут с хвоста', () => {
  const notesOf = (list: { title: string; content: string; updatedAt?: string }[]) => ({
    listNotes: jest.fn().mockResolvedValue(list.map((n, i) => ({ id: `n${i}`, ...n }))),
  }) as any;

  it('при тесном бюджете выживают ОБЕ строки, а не одни заметки', async () => {
    // Заголовки заведомо короче потолка подписи (60) — тогда «…» в конце может
    // взяться только от среза снаружи, и проверка ниже что-то значит.
    const notes = notesOf(Array.from({ length: 5 }, (_, i) => ({
      title: `Заметка номер ${i} про дела`, content: 'x', updatedAt: `2026-12-0${i + 1}T10:00:00Z`,
    })));
    const pg = pgOf({
      summaries: Array.from({ length: 5 }, (_, i) => ({
        started_at: `2026-11-2${i}T10:00:00Z`,
        summary: `**Разговор номер ${i} про дела.** детали`,
      })),
    });

    const text = await new RecallService(pg, notes).digest('u1', 420);

    expect(text).toContain('Заметки:');
    expect(text).toContain('Прошлые разговоры:');
    expect(text.length).toBeLessThanOrEqual(420);
    // Отбрасываются ЦЕЛЫЕ элементы, а не хвост последней строки.
    expect(text.endsWith('…')).toBe(false);
    expect(text).not.toContain('Заметка номер 0');  // самые старые не влезли
  });
});

describe('ContextService.plainForModel — служебная разметка в модель не едет', () => {
  it('метка виджета звонка снимается: это 55 знаков чужого идентификатора в каждой строке', () => {
    const line = '{{voice_call: id=9141f437-d7e5-472f-a7a1-dd9458083c41}}\n\nРазговор 14 мин.\n\n**О чём говорили**';
    const out = ContextService.plainForModel(line);
    expect(out).not.toContain('voice_call');
    expect(out).not.toContain('9141f437');
    expect(out.startsWith('Разговор 14 мин.')).toBe(true);
  });

  it('у ссылки остаётся подпись, уходит адрес', () => {
    expect(ContextService.plainForModel('📎 [смета.pdf](/webhook/chat-uploads/6de37164-65b8-49b5-9dab-c3bf3d5d68ce) посмотри'))
      .toBe('📎 смета.pdf посмотри');
  });

  it('обычный текст не трогается', () => {
    expect(ContextService.plainForModel('Был в сервисе, смета 180')).toBe('Был в сервисе, смета 180');
  });
});
