-- Статистика рекламного кабинета, подключённого пользователем (задача 4 плана vk-ads-connect-and-stats).
-- Отдельно от vk_ads_stats: та — наш собственный контур (Виртуальный маркетолог), здесь user_id в ключе.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM pg_advisory_xact_lock(hashtext('vk-user-ads-stats/002'));
  CREATE TABLE IF NOT EXISTS vk_user_ads_stats (
    user_id text NOT NULL,
    date date NOT NULL,
    banner_id bigint NOT NULL,
    ad_plan_id bigint,
    shows integer NOT NULL DEFAULT 0,
    clicks integer NOT NULL DEFAULT 0,
    spent numeric(12,2) NOT NULL DEFAULT 0,
    fetched_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, date, banner_id)
  );
  -- Имена и состояния кампаний/объявлений. Живут у VK, а не в статистике: без них
  -- сводка не показала бы ни названия, ни паузу. Обновляются тем же часовым проходом.
  CREATE TABLE IF NOT EXISTS vk_user_ads_meta (
    user_id text NOT NULL,
    kind text NOT NULL,            -- 'plan' | 'banner'
    id bigint NOT NULL,
    plan_id bigint,                -- у объявления — его кампания
    name text NOT NULL DEFAULT '',
    state text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, kind, id)
  );
END $$;
