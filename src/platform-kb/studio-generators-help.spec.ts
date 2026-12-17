import { KB_ARTICLES } from './articles';
import { renderArticle } from './render';

/**
 * Генераторы переехали из меню вкладками в Студию (16.12.2026): справка
 * называет путь «Студия → Изображения/Видео», а не пункт меню, которого нет.
 */
const art = (id: string) => KB_ARTICLES.find((a) => a.id === id)!;

describe('генераторы — вкладки Студии', () => {
  it('картинки: «Студия» → «Изображения», без «в меню»', () => {
    const t = renderArticle(art('images'), 'ru', 'web');
    expect(t).toContain('«Студия» → «Изображения»');
    expect(t).not.toMatch(/в меню/);
    expect(t).not.toContain('Генератор изображений');
  });

  it('видео: «Студия» → «Видео», без «в меню»', () => {
    const t = renderArticle(art('video'), 'ru', 'web');
    expect(t).toContain('«Студия» → «Видео»');
    expect(t).not.toMatch(/в меню/);
  });

  it('чат: за картинками от Маши — в «Студия» → «Изображения»', () => {
    expect(renderArticle(art('chat'), 'ru', 'web')).toContain('«Студия» → «Изображения» и «Видео»');
  });

  it('свои ассистенты: ссылка — на их вкладку', () => {
    expect(renderArticle(art('studio-assistants'), 'ru', 'web')).toContain('https://my.linkeon.io/studio?tab=agents');
  });

  it('на языке пользователя — подписи вкладок этого языка', () => {
    expect(renderArticle(art('images'), 'en', 'web')).toContain('«Studio» → «Images»');
    expect(renderArticle(art('video'), 'de', 'web')).toContain('«Studio» → «Video»');
  });
});
