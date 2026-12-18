import { KB_ARTICLES } from './articles';
import { KB_CLIENTS } from './kb.types';
import { renderArticle } from './render';
import { SUPPORTED_LANGUAGES } from '../common/services/language.service';

/**
 * Запуск рекламы появился (план vk-ads-campaign-draft-and-launch), и прежний
 * сторож «запуска нет» перевёрнут, а не снят. Снятое правило некому заметить:
 * если завтра статья снова начнёт обещать, что ассистент «сам запустит», —
 * человек попросит его об этом, получит отказ и решит, что всё сломано.
 *
 * По справке отвечают ассистенты и ИИ-поддержка, поэтому в ней обязаны стоять
 * три вещи, на которых держится вся конструкция: нажимает ЧЕЛОВЕК, тратятся
 * деньги его кабинета VK (а не токены), и названная сумма — потолок.
 */
const MUST = [
  'в работу кампанию переводит только ваше нажатие',
  'проходит модерацию VK и может быть отклонено',
  'За текст и картинку отвечает рекламодатель',
];

/**
 * Про деньги — только вне сборки из стора: там о балансе и тратах нельзя ни
 * слова (правило Apple 3.1.1, сторож в kb.spec.ts). Поэтому эти фразы живут
 * в paid(), и проверяются отдельно и только у нестороновых вариантов.
 */
const MUST_PAID = [
  'Тратятся деньги вашего рекламного кабинета VK, а не токены Linkeon',
  'потолок: больше неё VK не спишет',
];

/** Обещания, которых в статье быть не должно: ассистент запускать не умеет. */
const FORBIDDEN = /ассистент\s+(?:сам\s+)?запуст|мы\s+запустим|запустим\s+за\s+вас|автоматическ\w*\s+запуск/i;

function variants(): { where: string; text: string }[] {
  const ads = KB_ARTICLES.find((a) => a.id === 'ads')!;
  const out: { where: string; text: string }[] = [];
  for (const lang of SUPPORTED_LANGUAGES) {
    for (const client of KB_CLIENTS) out.push({ where: `ads/${lang}/${client}`, text: renderArticle(ads, lang, client) });
  }
  return out;
}

describe('справка «Реклама»: запуск объяснён честно', () => {
  it.each(MUST)('во всех языках и клиентах сказано: «%s»', (phrase) => {
    const bad = variants().filter((v) => !v.text.includes(phrase)).map((v) => v.where);
    expect(bad).toEqual([]);
  });

  it.each(MUST_PAID)('вне сборки из стора сказано: «%s»', (phrase) => {
    const bad = variants().filter((v) => !v.where.endsWith('/store')).filter((v) => !v.text.includes(phrase)).map((v) => v.where);
    expect(bad).toEqual([]);
  });

  it('в сборке из стора о деньгах ни слова — но запуск всё равно объяснён', () => {
    for (const v of variants().filter((x) => x.where.endsWith('/store'))) {
      // Про деньги проверяем ТЕКСТ СТАТЬИ, а не всю выдачу: у сборки из стора
      // своя преамбула, и в ней слово «баланс» стоит по делу — как запрет
      // говорить о нём. jest, в отличие от vitest, второго аргумента у expect
      // не принимает, поэтому вариант называем в самом сообщении.
      const body = `${v.where}: ${v.text.split('# Реклама').pop()}`;
      expect(body).not.toMatch(/токен|пополните баланс/i);
      expect(body).toContain('в работу кампанию переводит только ваше нажатие');
    }
  });

  it('нигде не обещано, что рекламу запустит ассистент или мы', () => {
    const bad = variants()
      .map((v) => ({ where: v.where, hit: v.text.match(FORBIDDEN)?.[0] }))
      .filter((v) => v.hit)
      .map((v) => `${v.where}: «${v.hit}»`);
    expect(bad).toEqual([]);
  });

  it('сказано, что под идущей кампанией кабинет не отключается', () => {
    const bad = variants().filter((v) => !/Пока кампания идёт, кабинет не отключается/.test(v.text)).map((v) => v.where);
    expect(bad).toEqual([]);
  });
});

/**
 * Статью цитируют ассистенты, а метрику на экране называют «Переходы» и «Доля
 * переходов» (ru.json, ads.clicks / ads.ctr). Человек спросит про «переходы» —
 * в статье должно быть то же слово, а не «клики».
 */
describe('справка «Реклама»: метрики названы как на экране', () => {
  it('нет «кликов», есть «переходы» и «доля переходов»', () => {
    const ads = KB_ARTICLES.find((a) => a.id === 'ads')!;
    const text = `${ads.summary}\n${renderArticle(ads, 'ru', KB_CLIENTS[0])}`;
    expect(text).not.toMatch(/клик/i);
    expect(text).toMatch(/переход/);
    expect(text).toMatch(/долю переходов/);
  });
});
