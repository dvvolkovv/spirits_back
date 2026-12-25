-- Метка хода чата (uuid), в котором generate_video создал задание. По ней ход
-- Telegram-бота через релей (ChatService.runChannelTurn) находит свои ролики,
-- а не по владельцу и времени: ходы разных групп одного владельца, его
-- веб-ход и форма видео пишут в video_jobs тот же user_id, и ролик ушёл бы не
-- в тот чат (задача 23 плана tg-bot-via-relay). NULL — веб, форма, поддержка,
-- старый путь бота: метки хода у них нет. Индекса нет сознательно: ищем по
-- user_id + chat_turn_id, а idx_video_jobs_user_created (user_id, created_at)
-- уже сужает поиск до заданий владельца.
--
-- Файл выполняется при КАЖДОМ старте API (VideoService.onModuleInit). Форма —
-- как у src/chat/migrations/001_custom_chat_history_channel.sql: всё в одном
-- DO — транзакционный advisory lock от двух одновременных стартов,
-- lock_timeout 5 с и ALTER только если колонки ещё нет. ALTER … ADD COLUMN IF
-- NOT EXISTS берёт ACCESS EXCLUSIVE ещё ДО проверки колонки: без проверки
-- каталога каждый старт вставал бы за открытыми записями в очередь, а новые
-- записи — за ним. На уже применённой схеме файл не берёт ни одного замка на
-- таблицу. Проверка — по pg_attribute той таблицы, которую меняет ALTER
-- (::regclass, как и ALTER, ищет её по search_path): прод (public) и живой
-- спек (своя схема) проверяют и меняют одну и ту же таблицу.
-- Колонка без DEFAULT — ALTER меняет только каталог, таблицу не переписывает.
DO $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('video/005_video_jobs_chat_turn'));
  PERFORM set_config('lock_timeout', '5s', true);
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = 'video_jobs'::regclass AND attname = 'chat_turn_id' AND NOT attisdropped
  ) THEN
    ALTER TABLE video_jobs ADD COLUMN IF NOT EXISTS chat_turn_id uuid;
  END IF;
END
$$;
