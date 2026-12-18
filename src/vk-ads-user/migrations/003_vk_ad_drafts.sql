-- Черновик рекламной кампании пользователя (план vk-ads-campaign-draft-and-launch).
-- Наш источник правды для экрана подтверждения и для аудита: что именно человек
-- видел и какую сумму подтвердил. Объекты VK создаются из этой строки и только
-- после нажатия; их идентификаторы возвращаются сюда по мере создания.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM pg_advisory_xact_lock(hashtext('vk-ad-drafts/003'));
  CREATE TABLE IF NOT EXISTS vk_ad_drafts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id text NOT NULL,
    state text NOT NULL DEFAULT 'draft',
    objective text NOT NULL DEFAULT 'site',
    title text,
    target_url text,
    amount_rub integer,              -- подтверждаемый ПОТОЛОК, он же budget_limit у VK
    date_start date,
    date_end date,
    geo_regions integer[] NOT NULL DEFAULT '{}',
    age_from integer,
    age_to integer,
    sex text,
    headline text,                   -- title_40_vkads, до 40 знаков
    body text,                       -- text_90, до 90 знаков
    cta text,
    creatives jsonb NOT NULL DEFAULT '[]'::jsonb,
    -- version растёт на КАЖДОЙ правке; подтверждение помнит ту версию, что видел
    -- человек. Разошлись — запускать нельзя: на экране была другая кампания.
    version integer NOT NULL DEFAULT 1,
    confirmed_version integer,
    confirmed_amount_rub integer,
    confirmed_at timestamptz,
    vk_plan_id bigint,
    vk_group_id bigint,
    vk_banner_id bigint,
    last_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS vk_ad_drafts_user_state_idx ON vk_ad_drafts (user_id, state);
END $$;
