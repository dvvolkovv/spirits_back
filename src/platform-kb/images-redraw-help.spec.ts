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
