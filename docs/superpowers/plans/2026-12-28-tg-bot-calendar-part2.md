# Telegram-бот, этап 2, часть 2: напоминания и карточки — план

> **Для исполнителя:** REQUIRED SUB-SKILL: superpowers:executing-plans (или subagent-driven-development).
> Каждая задача: красный тест → коммит → код → зелёный → коммит. Тесты и сборки — на ноде в `~/ci/`.

**Goal:** «Напомни завтра в 9» приходит в личку Telegram и пушем в срок; карточки событий и дел
подтверждаются кнопками в Telegram; встречу без подключённого календаря хранит Linkeon.

**Architecture:** Подтверждение остаётся одно (`acceptProposal`, часть 1). После записи оно
заводит строку в `reminders`; раз в минуту `ReminderDispatchService` захватывает наступившие
строки одним `UPDATE … RETURNING`, сверяет их с делом и шлёт в личку и пушем. Карточки в Telegram
находят предложения хода по `calendar_proposals.chat_turn_id`, как ролики.

**Tech Stack:** NestJS 10, Postgres, grammY, React (карточка).

**Спека:** `docs/superpowers/specs/2026-12-28-tg-bot-calendar-reminders-design.md`, разделы 3, 4, 6, 7.
**Ветка:** `feat/tg-bot-reminders` поверх `871d346a` (часть 1).

## Что выяснилось до начала (28.12.2026)

- **Подключённый календарь сам не напоминает.** `caldav.ts` не пишет `VALARM`, а
  `talerid-calendar.connector.ts` не передаёт `reminder_minutes_before`. Taler ID шлёт
  напоминание, только если его попросили (`taler_id/src/calendar/calendar.service.ts:336`).
  Поэтому задача 2 просит об этом сам календарь: за 30 минут.
- **Дела Taler ID не напоминают вовсе** (в `src/tasks` напоминаний нет). Для них заводим свои
  строки, двойных сообщений не будет.
- **Ассистент не видит пришедшее напоминание.** Сессия релея живёт отдельно от
  `tg_bot_messages`, поэтому на «сделал» он не поймёт, о чём речь. Напоминание подаётся в
  следующий ход лички (задача 8).
- **Местного времени в ходе Telegram нет** (веб шлёт пояс, Telegram — нет): «через 10 минут»
  считать не от чего. Добавляется в задаче 8.
- **Повтор разворачивается максимум на 366 вхождений от якоря**: ежедневное напоминание
  замолчало бы через год. Следующий срок считает отдельная функция (задача 1).

## Файлы

| Файл | Что |
|---|---|
| `src/calendar/recurrence.ts` | + `nextOccurrence(anchor, recurrence, after)` |
| `src/calendar/linkeon-events.service.ts` (новый) | встречи без подключённого календаря |
| `src/calendar/reminders.service.ts` (новый) | таблица `reminders`: завести, захватить, закрыть, отложить |
| `src/calendar/proposal-accept.ts` | после записи — напоминание; событие без календаря — в Linkeon |
| `src/calendar/caldav.ts`, `src/talerid/talerid-calendar.connector.ts` | напоминание за 30 минут в самом календаре |
| `src/tg-bot/tg-calendar-cards.service.ts` (новый) | карточки `cal:*` |
| `src/tg-bot/reminder-dispatch.service.ts` (новый) | отправка и кнопки `rem:*` |
| `src/tg-bot/tg-send-outcome.ts` (новый) | «точно не ушло» / «неизвестно» / «запрещено» |
| `src/tg-bot/tg-i18n.ts` | тексты карточек и напоминаний |
| `src/mcp/linkeon-tool-access.ts`, `src/mcp/mcp.controller.ts` | право по `tg_calendar_mode` |
| `src/calendar/calendar-account-deletion.adapter.ts` | `reminders`, `linkeon_events` |
| фронт: `CalendarProposalCard.tsx` | «Добавить» и без подключённого календаря |

## Таблицы

```sql
CREATE TABLE IF NOT EXISTS linkeon_events (
  uid uuid PRIMARY KEY, user_id text NOT NULL, title text NOT NULL,
  event jsonb NOT NULL,              -- ProposedEvent: местное время, повтор, набор дат
  tz text NOT NULL, status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS linkeon_events_user ON linkeon_events(user_id);

CREATE TABLE IF NOT EXISTS reminders (
  id uuid PRIMARY KEY,               -- выводится из предложения: повторное подтверждение не задваивает
  user_id text NOT NULL, title text NOT NULL,
  source text NOT NULL,              -- linkeon_task | talerid_task | linkeon_event | snooze
  ref_uid text,                      -- дело или встреча
  anchor text NOT NULL,              -- местное время первого вхождения
  recurrence jsonb, tz text NOT NULL,
  lead_min int NOT NULL DEFAULT 0,   -- встреча — 30
  occurrence text NOT NULL,          -- местное время текущего вхождения
  next_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending',  -- pending | sending | done | cancelled | missed
  attempts int NOT NULL DEFAULT 0, claimed_at timestamptz,
  sent_at timestamptz, tg_chat_id bigint, tg_message_id bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders(next_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS reminders_user ON reminders(user_id);
```

`calendar_proposals`: + `chat_turn_id uuid`, `tg_sent_at timestamptz`, `tg_chat_id bigint`,
`tg_message_id bigint` — под проверкой `pg_attribute`, как в `video/migrations/005`, чтобы не брать
блокировку на каждом старте.

## Задачи

### Task 1: следующий срок повтора

`nextOccurrence(anchor: string, recurrence: Recurrence, after: string): string | null` — местное
время строго после `after`; `count` и `until` соблюдаются; бесконечный повтор не кончается.

- [ ] Тест (`recurrence.spec.ts`): каждый день через три года от якоря; через день сохраняет
      чётность; Пн/Ср/Пт с `interval: 2`; `count: 3` после третьего — `null`; `until` включительно;
      `after` раньше якоря — сам якорь.
- [ ] Код; сверка с `expandOccurrences` на первых 366 вхождениях перебором правил.

### Task 2: просим календарь напомнить

- [ ] Тест: `VEVENT` несёт `BEGIN:VALARM … TRIGGER:-PT30M … END:VALARM`, `VTODO` — нет;
      `create_calendar_event` получает `reminder_minutes_before: 30`.
- [ ] Код: константа `EVENT_REMINDER_MIN = 30` в `calendar.types.ts`, одна на все пути.

### Task 3: встречи без подключённого календаря

`LinkeonEventsService.create(userId, event, tz, uid)`, `list(userId, from, to): CalEvent[]`
(`source: 'linkeon'`), `remove(userId, uid)`.

- [ ] Тест на живой базе: разовая, серия, набор дат; окно; чужие не видны; повторный `create` с тем же uid — одна.
- [ ] `CalendarService.createEvent`: календаря нет → `LinkeonEventsService.create`, ответ
      `{ ok: true, storedIn: 'linkeon' }`. `listEvents…` и `deleteEvent(source='linkeon')` их знают:
      «что у меня завтра?» обязано показать встречу.
- [ ] uid записи выводится из id предложения (замечание ревью части 1: повтор после сбоя не
      создаёт вторую запись) — для Яндекса и дел Linkeon тоже.

### Task 4: таблица напоминаний

`RemindersService`: `schedule(userId, r)`, `claimDue(now, limit)`, `finish(id, …)`, `retry(id, at)`,
`advance(row)`, `snooze(userId, id, minutes)`, `cancelByRef(userId, uid)`, `releaseStuck(now)`.

Захват:

```sql
UPDATE reminders SET status = 'sending', claimed_at = now(), attempts = attempts + 1
 WHERE id IN (
   SELECT r.id FROM reminders r
     JOIN user_id u ON u.internal_id = r.user_id AND u.state = 'active'
    WHERE r.status = 'pending' AND r.next_at <= $1
    ORDER BY r.next_at LIMIT $2 FOR UPDATE OF r SKIP LOCKED)
RETURNING *
```

- [ ] Тест на живой базе: два захвата разом делят строки без пересечений; удалённый аккаунт не
      берётся; `advance` у повтора ставит следующий срок в поясе человека (Берлин через перевод
      часов — тот же местный час); у разового — `done`.
- [ ] Зависшие в `sending` больше 10 минут: исход неизвестен, повторно не шлём, повтор сдвигаем.

### Task 5: подтверждение заводит напоминание

- [ ] Тест `acceptProposal`: дело со временем → строка на срок; дело без времени → нет; повтор и
      набор дат; встреча без календаря → за 30 минут; встреча в подключённом календаре → нет;
      сбой заведения напоминания не отменяет запись, но виден в ответе (`reminder: false`).
- [ ] Встреча раньше чем через 30 минут — напомнить сразу в начало, а не «в прошлом».

### Task 6: карточка в Telegram

`TgCalendarCardsService.sendForTurn({ userId, turn, lang })`, `handleCallback(cb)`.

- [ ] `propose_calendar_event` пишет `ctx.turn` в `chat_turn_id`; забор хода — одним
      `UPDATE … SET tg_sent_at = now() WHERE chat_turn_id = $1 AND user_id = $2 AND tg_sent_at IS NULL RETURNING`.
- [ ] Карточка — всегда в личку владельца. Лички нет — инструмент отвечает `no_private_chat`.
- [ ] `cal:ok|no:<uuid>`: только Telegram владельца предложения; повторное нажатие показывает
      итог; прошедшее — «это время уже прошло».
- [ ] Новое предложение с тем же названием закрывает прежнее неотвеченное, кнопки у него убираются.
- [ ] Упавший ход карточки не теряет: отправка там же, где у продуктов (`sendProductCards`).

### Task 7: отправка напоминаний

`ReminderDispatchService.tick()` раз в минуту, без наложения.

- [ ] Сверка с делом: сделано, снято — не шлём; перенесено — сдвигаем; переименовано — новое
      название; Taler ID недоступен — шлём (лучше лишнее, чем пропущенное).
- [ ] Исход Telegram (`tg-send-outcome.ts`): 429, 5xx и ошибка соединения до отправки → повтор через
      1, 5, 15 минут; 403 → только пуш; обрыв после отправки → не повторяем.
- [ ] Пуш уходит один раз, а не на каждой попытке Telegram.
- [ ] Опоздание больше 5 минут — «должно было прийти в 09:00»; больше 12 часов — не шлём.
- [ ] `rem:done:<uuid>:<YYYYMMDD>` и `rem:hour:<uuid>:<YYYYMMDD>`: дата вхождения в кнопке, чтобы вчерашняя кнопка не
      закрыла сегодняшнее. У встречи кнопок нет.

### Task 8: ассистент в курсе

- [ ] Напоминание пишется в `tg_bot_messages` и ленту веба; следующий ход лички получает строку
      «[Бот прислал напоминание: …]».
- [ ] В ходе Telegram — «Сейчас у пользователя: …» по поясу профиля; пояса нет — строки нет.
- [ ] Некуда слать (ни лички, ни пуша) — инструмент отвечает `no_channel`, ассистент говорит сразу.

### Task 9: права и переключатель

- [ ] `tg_bot_settings.tg_calendar_mode` (`off` | `on`, по умолчанию `off`, кеш 30 с, как у `relay_mode`).
- [ ] `linkeonToolDenial(name, claims, { telegramCalendar })`: в `off` — прежний отказ; гостю — всегда отказ.
      `manage_routine` остаётся закрытым до части 3.
- [ ] В `off` карточки и напоминания в Telegram не уходят, пуш уходит.

### Task 10: веб-карточка и удаление аккаунта

- [ ] Карточка без подключённого календаря: «Добавить» работает, строка «Напомню за 30 минут.
      Подключить календарь». Подключён один Taler ID — тоже «Добавить» (известная неполадка из справки).
- [ ] `reminders` и `linkeon_events` в `calendar.purge` и в сторожах покрытия таблиц.
- [ ] Справка `calendars.ts`: напоминания, встречи без календаря; убрать абзац о неполадке с Taler ID.

### Task 11: проверка и выкат (с OK владельца)

- [ ] Полные прогоны дельтой против `main`, графы модулей, tsc, сборки, ревью.
- [ ] Выкат с `tg_calendar_mode=off`; включение — отдельным OK.
- [ ] Руками: напоминание через 5 минут, «Сделано», «Через час», встреча без календаря,
      встреча в подключённом календаре с напоминанием, карточка из группы — в личку.

## Вне части 2

Регулярные сообщения в личку, `manage_routine` в Telegram, «где получать» — часть 3.
