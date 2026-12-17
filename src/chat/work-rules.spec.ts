import { ChatService } from './chat.service';
import { WORK_RULES } from './work-rules';

/** Стабильная часть промпта релея — то, что уходит в --system-prompt. */
async function stablePrefix(agentId: string, agentName = 'Роман'): Promise<string> {
  const pg = {
    query: jest.fn(async (sql: string) => /SELECT profile_data FROM ai_profiles_consolidated/.test(sql)
      ? { rows: [{ profile_data: { automaticProfiling: true } }] }
      : { rows: [] }),
  };
  const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
  const svc = new ChatService(pg as any, null as any, null as any, null as any, language as any, undefined as any);
  return (svc as any).buildRelayStablePrefix({
    agentId,
    agentName,
    agentDescription: '',
    agentSystemPrompt: 'Ты ассистент.',
    userId: 'u1',
    userLanguage: 'ru',
  });
}

const count = (hay: string, needle: string) => hay.split(needle).length - 1;

describe('WORK_RULES — правила длинной работы с файлами', () => {
  it('рабочий список — файлом с первой порции, без откладывания', () => {
    expect(WORK_RULES).toContain('РАБОЧИЕ СПИСКИ');
    expect(WORK_RULES).toContain('с первой же порции');
    expect(WORK_RULES).toContain('не откладывай файл');
    // Релей сам печатает пути/ссылки на файлы папки результата (правило
    // релея №7 запрещает это ассистенту) — значит, в файл СОХРАНЯЮТ, а не
    // «прикладывают» самостоятельно (ревью Б2 Step 6).
    expect(WORK_RULES).toContain('сохраняй обновлённую версию в папку результата');
    expect(WORK_RULES).not.toContain('прикладывай обновлённую версию');
  });

  it('папка результата названа и так, как её зовёт релей в реплике — один раз', () => {
    const count = (hay: string, needle: string) => hay.split(needle).length - 1;
    expect(count(WORK_RULES, 'Output directory for created files')).toBe(1);
  });

  it('утверждённое — числами в ОДИН файл, пересборка от утверждённой версии, сверка перед отправкой', () => {
    expect(WORK_RULES).toContain('УТВЕРЖДЁННОЕ НЕИЗМЕННО');
    expect(WORK_RULES).toContain('точными числами');
    expect(WORK_RULES).toContain('от утверждённой версии');
    expect(WORK_RULES).toContain('Перед отправкой измерь');
    // Каждый файл папки результата уходит в ответ ссылкой сам — плодить
    // файлы незачем, один и тот же дополняется.
    expect(WORK_RULES).toContain('не заводи новый на каждую правку');
  });

  it('слои — правка исходника в его структуре, проверка после правки', () => {
    expect(WORK_RULES).toContain('СЛОИ И СТРУКТУРА');
    expect(WORK_RULES).toContain('не пересобирай из картинки');
  });

  it('длинная работа — промежуточное сохраняется в один рабочий файл по ходу', () => {
    expect(WORK_RULES).toContain('ДЛИННАЯ РАБОТА');
    expect(WORK_RULES).toContain('не заводи новый на каждый шаг');
    expect(WORK_RULES).toContain('продолжит с него');
  });

  it('картинка из сети — сама картинка, а не одни ссылки; перевод надписей только по просьбе', () => {
    expect(WORK_RULES).toContain('КАРТИНКА ИЗ СЕТИ');
    expect(WORK_RULES).toContain('не отвечай одними ссылками');
    expect(WORK_RULES).toContain('только если человек просит');
    // Перевод надписей — через image_edit, и ему передают прямой адрес
    // картинки со страницы, а не описание или относительный путь.
    expect(WORK_RULES).toContain('передай в инструмент правки картинок прямой адрес изображения со страницы');
  });

  it('картинка из сети: с чужого сайта не скачать — сказать честно, предложить свои фото или генерацию с пометкой', () => {
    // Бэклог fd1fcd33: с 11.11 ходы идут в песочнице, сеть — по белому
    // списку; «скачай изображение со страницы» стало невыполнимым и толкало к
    // обречённым попыткам.
    expect(WORK_RULES).not.toContain('скачай изображение со страницы');
    expect(WORK_RULES).toContain('С других сайтов картинку из рабочей среды не скачать');
    expect(WORK_RULES).toContain('белому списку');
    expect(WORK_RULES).toContain('предложи прислать фото в чат');
    expect(WORK_RULES).toContain('с пометкой, что это нейросеть');
  });

  it('картинка из сети: настоящие фото — с Wikimedia Commons, с User-Agent и подписью автора и лицензии', () => {
    // 16.12.2026: Commons открыт в песочнице (relay-agent/sandbox-policy.mjs).
    // Без внятного User-Agent API Commons отвечает 403 — проверено с релея;
    // свободные лицензии (CC BY, CC BY-SA) требуют указать автора и лицензию.
    expect(WORK_RULES).toContain('Wikimedia Commons');
    expect(WORK_RULES).toContain('https://commons.wikimedia.org/w/api.php?action=query');
    expect(WORK_RULES).toContain('iiprop=url|extmetadata');
    expect(WORK_RULES).toContain('User-Agent: LinkeonAssistant/1.0 (https://my.linkeon.io)');
    expect(WORK_RULES).toContain('подпиши автора и лицензию');
    expect(WORK_RULES).toContain('LicenseShortName');
    // Живой ход 16.12: поиск Commons ответил cirrussearch-too-busy-error, и
    // ассистент сдался после двух мгновенных попыток, хотя через минуту поиск
    // отвечал. Временная перегрузка — повод подождать и повторить.
    expect(WORK_RULES).toContain('too-busy');
    expect(WORK_RULES).toContain('подожди 5 с и повтори');
    // Тот же живой ход после правки: на «настоящее фото» haiku взяла первую
    // находку — картину маслом начала XX века, а автора и лицензию назвала
    // только в чате, на слайде подписи не было.
    expect(WORK_RULES).toContain('не картину и не гравюру');
    expect(WORK_RULES).toContain('сверь title и ImageDescription');
    expect(WORK_RULES).toContain('На самом слайде или странице под картинкой подпиши автора и лицензию');
  });

  it('свои фото и лица: вставлять как есть, без перерисовки; отказ модерации — что нельзя и что можно', () => {
    // Бэклог fd1fcd33: фото в презентацию и отказ модели картинок на детском фото.
    expect(WORK_RULES).toContain('6. СВОИ ФОТО И ЛИЦА');
    expect(WORK_RULES).toContain('вставляй как есть');
    expect(WORK_RULES).toContain('python-pptx');
    expect(WORK_RULES).toContain('перерисовывают снимок нейросетью');
    expect(WORK_RULES).toContain('отказал по модерации');
    expect(WORK_RULES).toContain('переформулировка не поможет');
    expect(WORK_RULES).toContain('собрать коллаж без нейросети');
  });

  it('бюджет блока — 6 КБ; весь --system-prompt ≤ 128 КБ', () => {
    expect(Buffer.byteLength(WORK_RULES, 'utf8')).toBeLessThanOrEqual(6144);
  });
});

describe('WORK_RULES в стабильной части промпта релея', () => {
  it('штатному ассистенту — ровно один раз', async () => {
    const prefix = await stablePrefix('12');
    expect(count(prefix, WORK_RULES)).toBe(1);
  });

  it('пользовательскому ассистенту — тоже, ровно один раз', async () => {
    const prefix = await stablePrefix('custom:6f1c2b9e-0000-4000-8000-000000000000', 'Мой помощник');
    expect(count(prefix, WORK_RULES)).toBe(1);
  });

  it('стоит до профиля: профиль меняется, правила — нет (кэш релея)', async () => {
    const pg = {
    query: jest.fn(async (sql: string) => /SELECT profile_data FROM ai_profiles_consolidated/.test(sql)
      ? { rows: [{ profile_data: { automaticProfiling: true } }] }
      : { rows: [] }),
  };
    const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
    const svc = new ChatService(pg as any, null as any, null as any, null as any, language as any, undefined as any);
    const prefix: string = await (svc as any).buildRelayStablePrefix({
      agentId: '12', agentName: 'Роман', agentDescription: '', agentSystemPrompt: 'Ты ассистент.',
      userId: 'u1', userLanguage: 'ru', profileText: 'ПРОФИЛЬ-МАРКЕР',
    });
    expect(prefix.indexOf(WORK_RULES)).toBeGreaterThan(-1);
    expect(prefix.indexOf(WORK_RULES)).toBeLessThan(prefix.indexOf('ПРОФИЛЬ-МАРКЕР'));
  });
});

describe('buildRelayStablePrefix — сторож размера (ревью)', () => {
  // WORK_RULES держит СВОЙ бюджет (≤ 6 КБ, тест выше), но весь stablePrefix —
  // это ещё и персона ассистента, коллеги, профиль, бизнес-карточка: по
  // кускам они могут раздуть префикс незаметно, а он уходит релею ОДНИМ
  // аргументом CLI (предел 128 КБ). 100 000 байт — заранее, с запасом.
  function makeSvc() {
    const pg = {
    query: jest.fn(async (sql: string) => /SELECT profile_data FROM ai_profiles_consolidated/.test(sql)
      ? { rows: [{ profile_data: { automaticProfiling: true } }] }
      : { rows: [] }),
  };
    const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
    return new ChatService(pg as any, null as any, null as any, null as any, language as any, undefined as any);
  }

  it('выше 100 000 байт — предупреждение в лог: длина, agentId, признак custom — без текста промпта', async () => {
    const svc = makeSvc();
    const warn = jest.spyOn((svc as any).logger, 'warn');
    // Огромный system_prompt ассистента — самый простой способ раздуть
    // префикс без похода в профиль или бизнес-карточку.
    const hugePrompt = 'x'.repeat(110_000);
    const prefix: string = await (svc as any).buildRelayStablePrefix({
      agentId: '12', agentName: 'Роман', agentDescription: '', agentSystemPrompt: hugePrompt,
      userId: 'u1', userLanguage: 'ru',
    });
    expect(Buffer.byteLength(prefix, 'utf8')).toBeGreaterThan(100_000);

    const call = warn.mock.calls.find((c) => /buildRelayStablePrefix/.test(String(c[0])));
    expect(call).toBeDefined();
    const logged = String(call![0]);
    expect(logged).toContain('12');
    // Длина — числом в сообщении, а не содержимое самого промпта (личные
    // данные профиля и бизнес-карточки в нём тоже могут быть).
    expect(logged).not.toContain(hugePrompt);
  });

  it('пользовательский ассистент, выше предела — отметка custom в предупреждении', async () => {
    const svc = makeSvc();
    const warn = jest.spyOn((svc as any).logger, 'warn');
    const hugePrompt = 'x'.repeat(110_000);
    await (svc as any).buildRelayStablePrefix({
      agentId: 'custom:6f1c2b9e-0000-4000-8000-000000000000', agentName: 'Мой помощник',
      agentDescription: '', agentSystemPrompt: hugePrompt, userId: 'u1', userLanguage: 'ru',
    });
    const call = warn.mock.calls.find((c) => /buildRelayStablePrefix/.test(String(c[0])));
    expect(call).toBeDefined();
    expect(String(call![0])).toContain('custom');
  });

  it('ниже предела (обычный ассистент) — предупреждения нет', async () => {
    const svc = makeSvc();
    const warn = jest.spyOn((svc as any).logger, 'warn');
    await (svc as any).buildRelayStablePrefix({
      agentId: '12', agentName: 'Роман', agentDescription: '', agentSystemPrompt: 'Ты ассистент.',
      userId: 'u1', userLanguage: 'ru',
    });
    const call = warn.mock.calls.find((c) => /buildRelayStablePrefix/.test(String(c[0])));
    expect(call).toBeUndefined();
  });
});
