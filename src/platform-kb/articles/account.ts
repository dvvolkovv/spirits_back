import type { KbArticle } from '../kb.types';
import { V } from '../values';

// источник: способы входа — spirits_front src/components/onboarding/LoginTabs.tsx:27-81; src/auth/auth.controller.ts:524-617
// источник: SMS — src/auth/sms-code.ts (SMS_CODE_TTL_SECONDS, SMS_CODE_MAX_ATTEMPTS); src/auth/sms-limits.ts (SMS_LIMIT_DEFAULTS)
// источник: письмо — src/auth/email.service.ts:27,122,282-286; код в письме — src/auth/email-code.ts (EMAIL_CODE_MAX_ATTEMPTS), ввод — spirits_front src/components/onboarding/EmailLoginPane.tsx
// источник: способы входа в настройках — spirits_front src/components/settings/LinkedAccountsView.tsx:93-174; src/identity/identity.service.ts:328-484
// источник: язык — spirits_front src/i18n/languages.ts:11-23; src/common/services/language.service.ts:56-78
// источник: удаление — src/profile/profile.service.ts:147-210; src/neo4j/neo4j.service.ts:226-240
// источник: политика остановки и очистки — src/account-deletion/ (pipeline: stop сразу, purge через ACCOUNT_DELETION_RETENTION_DAYS, реактивация отменяет)
// источник: исходники загрузок удаляются с аккаунтом — src/chat/chat-uploads/chat-upload-account-deletion.adapter.ts (chat-upload.purge через конвейер удаления, после 30-дневного окна); фото для видео video-uploads/<userId>/ — src/video/video-account-deletion.adapter.ts (video-upload.purge, весь каталог, в том числе без строки video_jobs); файлы ассистента — chat-files, прежние правила
// источник: повторная SMS при живом коде не уходит — src/auth/auth.service.ts:94-99; срок ссылки — src/auth/email.service.ts (MAGIC_LINK_TTL_SECONDS)
// источник: слияние — src/identity/identity.service.ts:348-403 (переносятся способы входа и баланс; выживает более старый)
export const account: KbArticle = {
  id: 'account',
  title: 'Аккаунт и вход',
  summary: 'аккаунт: способы входа (подключения, интеграции Google и Яндекса), SMS-код, объединение аккаунтов, язык, выход, удаление',
  related: ['profile', 'support', 'apps'],
  render: ({ q, paid, url }) => `
## Что это
Вход в Linkeon, способы входа, язык, выход и удаление аккаунта.

## Где
Вход — на my.linkeon.io. Остальное — в ${q('profile')}: в ${q('settings')} — ${q('loginMethods')} и ${q('language')}; ${q('logout')} и ${q('deleteAccount')} — в блоке ${q('account')}.
Ссылка на способы входа: ${url('loginMethods')}

## Как
- Войти: по почте, ${q('loginPhone')} (код из SMS), через Яндекс, Google или Taler ID. В мини-приложении Telegram — через Telegram.
- ${q('loginMethods')}: ${q('link')} — добавить Google, Яндекс или телефон; ${q('unlink')} — убрать любой способ, кроме последнего. Taler ID — отдельно, в блоке ${q('talerid')}.
- Если Google или Яндекс уже привязаны к другому аккаунту, предложат ${q('mergeAccounts')}: остаётся более старый из двух, даже если сейчас открыт второй. На него переходят способы входа${paid(' и баланс')}; остальные ресурсы второго аккаунта не переходят — он закрывается.
- ${q('language')} — семь языков. Ассистенты отвечают на языке профиля, а на сообщение на другом языке — на языке сообщения.
- ${q('logout')} — выход на этом устройстве.
- ${q('deleteAccount')} → ${q('deleteForever')}: стираются данные аккаунта${paid(', баланс обнуляется')}. После завершения очистки это необратимо.

## Лимиты и цены
- Код из SMS живёт ${V.smsCodeMinutes} минут; повторный запрос до истечения новую SMS не отправляет. На номер — не больше ${V.smsPerHour} SMS в час и ${V.smsPerDay} в сутки. После ${V.smsAttempts} неверных вводов код гаснет.
- Письмо для входа — не чаще раза в минуту. В нём ссылка и шестизначный код, оба одноразовые и живут ${V.magicLinkMinutes} минут. Код вводят на экране входа — там же, где запрашивали письмо: так удобно, если письмо открылось в другом браузере или на другом устройстве. После ${V.emailCodeAttempts} неверных вводов код гаснет, нужно новое письмо.

## Чего нельзя
- Объединить аккаунты по номеру телефона: если номер уже у другого аккаунта — войти под ним.

## Если не получается
- Не приходит SMS — проверить номер; новую можно запросить, когда истечёт прежний код, или войти по почте.
- Код не принимается — он истёк или погашен неверными вводами: запросить новый.
- Не приходит письмо — проверить спам, через минуту запросить снова.
- Ничего не помогло — ${q('support')} в разделе ${q('help')}.

## Как устроено
- Удаление аккаунта: переписка с ассистентами, анкета, профиль и способы входа стираются сразу после остановки активной работы. Продукты, Telegram-боты, рутины, push и подключённые интеграции останавливаются сразу. Личные файлы, медиа, продукты, свои ассистенты, календари, голос, расшифровки и другие личные ресурсы удаляются или обезличиваются через ${V.accountDeletionDays} дней. Общие комнаты, чужие события и чужие данные сохраняются.
- Ваши загрузки удаляются вместе с аккаунтом.
- Повторная регистрация до очистки отменяет её и возвращает аккаунт в активное состояние; после завершённой очистки восстановить ресурсы нельзя.
- При объединении ресурсы loser-аккаунта не переходят survivor-у и очищаются по тому же расписанию.
`,
};
