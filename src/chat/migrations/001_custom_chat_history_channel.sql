-- Канал строки ленты веб-чата: NULL — веб, 'telegram' — личка Telegram-бота,
-- которая ведёт тот же разговор, что и веб-чат (спека
-- docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md, раздел 1а).
--
-- Файл выполняется при КАЖДОМ старте API (ChatHistoryChannelSchema). Таблица
-- горячая, поэтому всё — в одном DO: транзакционный advisory lock от двух
-- одновременных стартов, lock_timeout 5 с и ALTER только если колонки ещё нет.
-- ALTER … ADD COLUMN IF NOT EXISTS берёт ACCESS EXCLUSIVE ещё ДО проверки
-- колонки: без проверки каталога каждый старт вставал бы за открытыми
-- записями в очередь, а новые записи — за ним (ловушка
-- src/tokens/migrations/002_backfill_spend_history.sql). На уже применённой
-- схеме файл не берёт ни одного замка на таблицу.
-- Проверка — по pg_attribute той таблицы, которую меняет ALTER: ::regclass,
-- как и ALTER, ищет её по search_path. Поэтому прод (public) и живой спек
-- (своя схема) проверяют и меняют одну и ту же таблицу.
-- Колонка без DEFAULT — ALTER меняет только каталог, таблицу не переписывает.
DO $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('chat/001_custom_chat_history_channel'));
  PERFORM set_config('lock_timeout', '5s', true);
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = 'custom_chat_history'::regclass AND attname = 'channel' AND NOT attisdropped
  ) THEN
    ALTER TABLE custom_chat_history ADD COLUMN IF NOT EXISTS channel varchar(16);
  END IF;
END
$$;
