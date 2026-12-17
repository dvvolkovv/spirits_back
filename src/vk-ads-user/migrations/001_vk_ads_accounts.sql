-- Рекламный кабинет VK, подключённый пользователем (plan 2026-12-17-vk-ads-connect-and-stats).
-- Одна строка на пользователя: подключение заменяет прежнее, а не копится рядом.
DO $$
BEGIN
  -- lock_timeout — до advisory-блокировки: он ограничивает и её ожидание.
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM pg_advisory_xact_lock(hashtext('vk-ads-accounts/001'));
  CREATE TABLE IF NOT EXISTS vk_ads_accounts (
    -- Ровно то, что JwtGuard кладёт в request.user.userId; та же колонка, что
    -- ai_profiles_consolidated.user_id, — у телефонных аккаунтов это текст.
    user_id text PRIMARY KEY,
    secrets_encrypted bytea NOT NULL,
    cabinet_name text,
    checked_at timestamptz,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
END $$;
