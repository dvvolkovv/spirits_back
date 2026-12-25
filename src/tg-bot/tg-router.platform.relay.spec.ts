import { telegramPlatformGuide } from '../chat/platform-guide';

describe('блок «Linkeon» в Telegram', () => {
  it('старый путь — как раньше: за файлами в веб-чат', () => {
    expect(telegramPlatformGuide('ru')).toMatch(/В веб-чате Linkeon у ассистентов больше инструментов/);
  });

  it('ход через релей — те же инструменты, кроме календаря и регулярных сообщений', () => {
    const g = telegramPlatformGuide('ru', { relay: true });
    expect(g).not.toMatch(/больше инструментов, чем здесь/);
    expect(g).toMatch(/те же инструменты, что в веб-чате/);
    expect(g).toMatch(/календар/i);
    expect(g).toMatch(/регулярн/i);
    // Голосового звонка в Telegram нет и через релей.
    expect(g).toMatch(/звон/i);
  });
});
