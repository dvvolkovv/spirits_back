import { telegramPlatformGuide } from '../chat/platform-guide';

describe('блок «Linkeon» в Telegram', () => {
  it('старый путь — как раньше: за файлами в веб-чат', () => {
    expect(telegramPlatformGuide('ru')).toMatch(/В веб-чате Linkeon у ассистентов больше инструментов/);
  });

  it('ход через релей — те же инструменты, календарь — смотря что есть в ходе', () => {
    const g = telegramPlatformGuide('ru', { relay: true });
    expect(g).not.toMatch(/больше инструментов, чем здесь/);
    expect(g).toMatch(/те же инструменты, что в веб-чате/);
    expect(g).toMatch(/календар/i);
    expect(g).toMatch(/регулярн/i);
    // Голосового звонка в Telegram нет и через релей. «Звонок» есть и в списке
    // разделов кабинета — смотрим строку о том, чего здесь нет.
    const missing = g.split('\n').find((l) => /пока недоступны/.test(l)) ?? '';
    expect(missing).toMatch(/звон/i);
    // Промпт группы заморожен на сессию, а календарь включается переключателем: твёрдое
    // «недоступен» пережило бы включение.
    expect(missing).toMatch(/календар.*если инструмент/i);
  });
});
