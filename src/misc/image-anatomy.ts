/**
 * Требование анатомии к генерации картинки (бэклог c5c30c48, находка «Затыков
 * недели» за неделю с 30.11.2026): у Киры на фарфоровой балерине вышло три
 * ноги, человек заметил сам и попросил переделать.
 *
 * Приписка идёт к промпту генерации (MiscService.generateRawImage: картинка
 * чата, фон баннера, обложка блога), а не к правке и склейке: правка меняет
 * только то, что попросили, и лишнее требование тронуло бы остальное — в том
 * числе на фото самого человека. В историю генераций пишется промпт человека,
 * без приписки.
 *
 * По-английски, как и промпты ассистентов (relay-agent: «Translate the user
 * request to English»). Условие «если на картинке есть» — чтобы приписка не
 * добавляла людей туда, где их не просили. Куклы и статуэтки названы явно:
 * балерина из находки была фарфоровой. Оговорка «если просили иначе» — чтобы
 * не спорить с Горынычем о трёх головах или мультяшными четырьмя пальцами.
 */
export const ANATOMY_GUARD =
  'Anatomy: if the image shows people, animals or characters (dolls and figurines too), ' +
  'draw them anatomically correct: the natural number of arms, legs, hands and fingers ' +
  '(five per hand), no extra, missing or merged limbs, natural faces — ' +
  'unless the request asks for different anatomy (fantasy creatures, deities, cartoon or caricature style).';

/** Промпт генерации с требованием анатомии — один раз, даже при повторном вызове. */
export function withAnatomyGuard(prompt: string): string {
  return prompt.includes(ANATOMY_GUARD) ? prompt : `${prompt}\n\n${ANATOMY_GUARD}`;
}
