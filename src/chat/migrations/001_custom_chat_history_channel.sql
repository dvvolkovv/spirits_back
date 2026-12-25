-- Канал строки ленты веб-чата: NULL — веб, 'telegram' — личка Telegram-бота,
-- которая ведёт тот же разговор, что и веб-чат (спека
-- docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md, раздел 1а).
--
-- Файл выполняется при КАЖДОМ старте API (ChatHistoryChannelSchema). Таблица
-- горячая, поэтому всё — в одном DO: транзакционный advisory lock от двух
-- одновременных стартов, lock_timeout 5 с и ALTER только если колонки ещё нет.
-- Иначе каждый старт вставал бы за открытыми записями в очередь на
-- ACCESS EXCLUSIVE (ловушка src/tokens/migrations/002_backfill_spend_history.sql).
-- Колонка без DEFAULT — ALTER меняет только каталог, таблицу не переписывает.
-- Схема — current_schema() (в API это public): так живой спек проверяет файл
-- в своей схеме, не задевая чужие спеки той же базы.
DO $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('chat/001_custom_chat_history_channel'));
  PERFORM set_config('lock_timeout', '5s', true);
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'custom_chat_history' AND column_name = 'channel'
  ) THEN
    ALTER TABLE custom_chat_history ADD COLUMN channel varchar(16);
  END IF;
END
$$;
