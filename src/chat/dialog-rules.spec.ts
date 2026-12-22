import { ChatService } from './chat.service';
import { resultRules } from './result-rules';
import { DIALOG_RULES } from './dialog-rules';

/** Стабильная часть промпта релея — то, что уходит в --system-prompt. */
async function stablePrefix(storeBuild: boolean, agentId = '12'): Promise<string> {
  const pg = {
    query: jest.fn(async (sql: string) => /SELECT profile_data FROM ai_profiles_consolidated/.test(sql)
      ? { rows: [{ profile_data: { automaticProfiling: true } }] }
      : { rows: [] }),
  };
  const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
  const svc = new ChatService(pg as any, null as any, null as any, null as any, language as any, undefined as any);
  return (svc as any).buildRelayStablePrefix({
    agentId, agentName: 'Роман', agentDescription: '', agentSystemPrompt: 'Ты ассистент.',
    userId: 'u1', userLanguage: 'ru', profileText: 'ПРОФИЛЬ-МАРКЕР', storeBuild,
  });
}

const count = (hay: string, needle: string) => hay.split(needle).length - 1;

describe('DIALOG_RULES — правила разговора', () => {
  it('четыре правила под своим заголовком', () => {
    expect(DIALOG_RULES.startsWith('--- Как вести разговор ---\n')).toBe(true);
    for (const n of ['1. ', '2. ', '3. ', '4. ']) expect(DIALOG_RULES).toContain(`\n${n}`);
    expect(DIALOG_RULES).not.toContain('\n5. ');
  });

  it('следующий шаг: без меню, короткий шаг — сразу, иначе один шаг или один вопрос, только выполнимое', () => {
    // Бэклог ba1fb452: ответ кончился меню «подберу на площадке или придумаю
    // подпись», человек ушёл молча.
    expect(DIALOG_RULES).toContain('Не заканчивай ответ меню');
    expect(DIALOG_RULES).toContain('сделай его в этом же ответе');
    expect(DIALOG_RULES).toContain('что вписать в поиск магазина');
    expect(DIALOG_RULES).toContain('один конкретный шаг');
    expect(DIALOG_RULES).toContain('один простой вопрос');
    expect(DIALOG_RULES).toContain('Предлагай только то, что можешь сделать сам в этой среде');
  });

  it('следующий шаг не отменяет подсказки по Linkeon и карточку вопросов', () => {
    // Оба правила стоят в промпте раньше и иначе проигрывали бы этому блоку.
    expect(DIALOG_RULES).toContain('подсказка о функции Linkeon по правилу «ПОДСКАЗКИ ПО LINKEON» — не в счёт');
    expect(DIALOG_RULES).toContain('уточнения карточкой — по правилу карточек');
  });

  it('неполный исходник: восстановить по контексту, пометить, назвать основание и уверенность, не стоять', () => {
    // Бэклог 2556df71: строки [НЕ ВИДНО] дважды отданы человеку «сверить с
    // оригиналом», которого у него нет.
    expect(DIALOG_RULES).toContain('восстанови их сам по контексту');
    expect(DIALOG_RULES).toContain('пометь в файле комментарием');
    expect(DIALOG_RULES).toContain('на чём это основано и насколько уверен');
    expect(DIALOG_RULES).toContain('работу не останавливай');
    expect(DIALOG_RULES).toContain('Не отвечай «сверьте с оригиналом» без своего варианта');
  });

  it('выбор — с рекомендацией, при карточке — в тексте перед ней', () => {
    // Карточка «слот microSD или W25Q32» ушла без рекомендации.
    expect(DIALOG_RULES).toContain('скажи, какой рекомендуешь и почему');
    expect(DIALOG_RULES).toContain('в тексте перед ней');
    expect(DIALOG_RULES).toContain('целиком дело вкуса');
  });

  it('учебные задания: решать с ходом решения, писать без маскировки авторства, предложить доработать вместе', () => {
    // Бэклог 7d438ee6, решение владельца 22.12.2026: «делать, но с разбором».
    expect(DIALOG_RULES).toContain('решай, но всегда с ходом решения');
    expect(DIALOG_RULES).toContain('как получен каждый ответ');
    expect(DIALOG_RULES).toContain('пиши, но не маскируй авторство');
    expect(DIALOG_RULES).toContain('не подделывай текст под конкретного студента');
    expect(DIALOG_RULES).toContain('не подгоняй текст под проверку на ИИ или плагиат');
    expect(DIALOG_RULES).toContain('предложи доработать вместе');
    // Отказа от учебных заданий в правиле нет: решение владельца — помогать.
    expect(DIALOG_RULES).not.toMatch(/не (решай|пиши) (за|учебн)/);
  });

  it('о деньгах ни слова — правило одно для веба и магазинной сборки (Apple 3.1.1)', () => {
    expect(DIALOG_RULES).not.toMatch(/токен|баланс|пополн|цен[аеуы] хода/i);
    expect(DIALOG_RULES).not.toMatch(/https?:\/\//i);
  });

  it('бюджет блока — 4 КБ', () => {
    expect(Buffer.byteLength(DIALOG_RULES, 'utf8')).toBeLessThanOrEqual(4096);
  });
});

describe('DIALOG_RULES в стабильной части промпта релея', () => {
  it('ровно один раз, сразу за правилами результата и до профиля', async () => {
    const prefix = await stablePrefix(false);
    const results = resultRules();
    expect(count(prefix, DIALOG_RULES)).toBe(1);
    expect(prefix.indexOf(DIALOG_RULES)).toBe(prefix.indexOf(results) + results.length + 2);
    expect(prefix.indexOf(DIALOG_RULES)).toBeLessThan(prefix.indexOf('ПРОФИЛЬ-МАРКЕР'));
  });

  it('магазинной сборке — тот же блок за её правилами результата', async () => {
    const prefix = await stablePrefix(true);
    const results = resultRules({ store: true });
    expect(count(prefix, DIALOG_RULES)).toBe(1);
    expect(prefix.indexOf(DIALOG_RULES)).toBe(prefix.indexOf(results) + results.length + 2);
  });

  it('пользовательскому ассистенту — тоже', async () => {
    const prefix = await stablePrefix(false, 'custom:6f1c2b9e-0000-4000-8000-000000000000');
    expect(count(prefix, DIALOG_RULES)).toBe(1);
  });
});
