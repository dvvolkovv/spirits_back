import { images } from './articles/images';
import { renderArticle } from './render';

/**
 * «Перерисовать» под ответом с картинкой (бэклог c5c30c48): справка называет
 * кнопку, чтобы ассистент и поддержка отвечали на «у человека три руки» не
 * «опишите заново», а кнопкой.
 */
describe('статья «Картинки»: «Перерисовать» в чате', () => {
  it('ru: кнопка под ответом с картинкой и что она делает', () => {
    const web = renderArticle(images, 'ru', 'web');
    expect(web).toContain('«Перерисовать»');
    expect(web).toContain('лишние или недостающие руки, ноги, пальцы');
  });

  it('подпись — на языке пользователя', () => {
    expect(renderArticle(images, 'de', 'web')).toContain('«Neu zeichnen»');
  });

  it('в «Если не получается» — искажения на картинке', () => {
    const web = renderArticle(images, 'ru', 'web');
    const fix = web.slice(web.indexOf('## Если не получается'));
    expect(fix).toContain('«Перерисовать»');
  });
});

/**
 * Отказ модерации (бэклог fd1fcd33): «переформулировать» — ложный совет, если
 * модель не берёт фото ребёнка или лицо реального человека. Справка называет,
 * что можно сделать без нейросети.
 */
describe('статья «Картинки»: отказ модерации', () => {
  it('ru: переформулировка не поможет, свои фото — как есть или коллаж', () => {
    const fix = renderArticle(images, 'ru', 'web');
    const part = fix.slice(fix.indexOf('## Если не получается'));
    expect(part).not.toContain('отклонён модерацией — переформулировать');
    expect(part).toContain('переформулировка не помогут');
    expect(part).toContain('как есть');
    expect(part).toContain('коллаж');
  });
});
