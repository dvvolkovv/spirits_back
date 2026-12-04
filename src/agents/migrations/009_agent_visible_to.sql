-- 009_agent_visible_to.sql
-- Выключенный ассистент, которого видят отдельные люди. Запрос владельца
-- 04.12.2026: «верни мне Германа, только мне».
--
-- is_active (004) прячет строку от всех сразу. visible_to — список user_id,
-- которым выключенный ассистент всё равно показывается на экране выбора
-- (/webhook/agents с токеном доступа). На включённых ассистентов колонка не
-- влияет, служебные строки (AgentsService.SERVICE_AGENTS) не открывает.
-- Остальные места, где важен is_active, — блок коллег в промпте, проба без
-- входа, фолбэк ассистента по умолчанию — список не читают: для всех прочих
-- ассистент по-прежнему выключен.
--
-- Кому открыт — данные, а не схема, поэтому в файле их нет (репозиторий
-- публичный). Выдать и забрать:
--
--   UPDATE agents SET visible_to = array_append(visible_to, '<user_id>')
--    WHERE id = 8 AND NOT '<user_id>' = ANY(visible_to);
--   UPDATE agents SET visible_to = array_remove(visible_to, '<user_id>') WHERE id = 8;
--
-- Применяется вручную, как 001–007, и ДО выката кода: getAgents читает
-- колонку, и без неё /webhook/agents падает у всех.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f src/agents/migrations/009_agent_visible_to.sql

BEGIN;
-- agents читают на каждом открытии чата: не вставать в очередь за чужой
-- блокировкой надолго.
SET LOCAL lock_timeout = '5s';
ALTER TABLE agents ADD COLUMN IF NOT EXISTS visible_to text[] NOT NULL DEFAULT '{}';
COMMIT;
