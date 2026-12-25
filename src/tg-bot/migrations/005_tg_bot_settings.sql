-- Переключатель хода Telegram-бота через релей и разовые отметки переноса
-- лички (спека docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md,
-- раздел 6). Новая маленькая таблица — CREATE IF NOT EXISTS дёшев на каждом
-- старте API.
--
-- relay_mode — jsonb-строка: '"off"' | '"owner"' | '"on"'. Нет строки — off.
-- private_legacy:<configId> — отметка переноса переписки лички в ленту веба.
CREATE TABLE IF NOT EXISTS tg_bot_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
