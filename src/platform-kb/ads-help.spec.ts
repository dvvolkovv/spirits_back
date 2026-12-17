import { KB_ARTICLES } from './articles';
import { KB_CLIENTS } from './kb.types';
import { renderArticle } from './render';
import { SUPPORTED_LANGUAGES } from '../common/services/language.service';

/**
 * Запуска рекламы в Linkeon нет: раздел «Реклама» только показывает цифры по
 * кабинету VK пользователя. По справке (`linkeon_help`) отвечают ассистенты и
 * ИИ-поддержка: фраза вроде «запуск только по вашему подтверждению» читается
 * как «можем, только подтвердите» — и человек просит запустить то, чего нет.
 * Пока запуска нет, статья не обещает его ни в каком времени.
 */
const SAYS_NO = 'Запускать рекламу и тратить ваш бюджет Linkeon не умеет: раздел только показывает цифры.';
const PROMISE = /подтвержд|подтверд|запуск|запуст|запущ|скоро|в будущем|появится|позже|планиру|будет\s+(?:только|можно|доступ)|сможет|научится/i;

function variants(): { where: string; text: string }[] {
  const ads = KB_ARTICLES.find((a) => a.id === 'ads')!;
  const out: { where: string; text: string }[] = [];
  for (const lang of SUPPORTED_LANGUAGES) {
    for (const client of KB_CLIENTS) out.push({ where: `ads/${lang}/${client}`, text: renderArticle(ads, lang, client) });
  }
  return out;
}

describe('справка «Реклама»: нет обещания запуска', () => {
  it('статья прямо говорит, что запускать рекламу Linkeon не умеет', () => {
    const bad = variants().filter((v) => !v.text.includes(SAYS_NO)).map((v) => v.where);
    expect(bad).toEqual([]);
  });

  it('кроме этой фразы, в статье нет слов о запуске, подтверждении и будущем', () => {
    const bad = variants()
      .map((v) => ({ where: v.where, hit: v.text.split(SAYS_NO).join('').match(PROMISE)?.[0] }))
      .filter((v) => v.hit)
      .map((v) => `${v.where}: «${v.hit}»`);
    expect(bad).toEqual([]);
  });
});
