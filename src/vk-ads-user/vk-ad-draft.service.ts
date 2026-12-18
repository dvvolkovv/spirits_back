import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PgService } from '../common/services/pg.service';

/**
 * Состояние черновика. `launching` и `stopping` — не украшение: между нашим
 * решением и ответом VK проходит несколько секунд и несколько вызовов, и всё
 * это время человеку нельзя говорить ни «идёт», ни «остановлено».
 */
export type DraftState = 'draft' | 'awaiting' | 'launching' | 'running' | 'stopping' | 'stopped' | 'rejected' | 'failed';

/** Макет: адрес картинки у нас (её сделал агент) и, после загрузки, id в VK. */
export type AdCreative = { url: string; vkContentId?: number; role?: string };

export type AdDraft = {
  id: string;
  userId: string;
  state: DraftState;
  objective: string;
  title: string | null;
  targetUrl: string | null;
  amountRub: number | null;
  dateStart: string | null;
  dateEnd: string | null;
  geoRegions: number[];
  ageFrom: number | null;
  ageTo: number | null;
  sex: string | null;
  headline: string | null;
  body: string | null;
  cta: string | null;
  creatives: AdCreative[];
  version: number;
  confirmedVersion: number | null;
  confirmedAmountRub: number | null;
  confirmedAt: string | null;
  vkPlanId: number | null;
  vkGroupId: number | null;
  vkBannerId: number | null;
  lastReason: string | null;
  updatedAt: string | null;
};

export type AdDraftPatch = Partial<
  Pick<
    AdDraft,
    | 'objective'
    | 'title'
    | 'targetUrl'
    | 'amountRub'
    | 'dateStart'
    | 'dateEnd'
    | 'geoRegions'
    | 'ageFrom'
    | 'ageTo'
    | 'sex'
    | 'headline'
    | 'body'
    | 'cta'
    | 'creatives'
  >
>;

/** Черновик изменился между показом и нажатием, или его состояние уже другое. */
export class VkAdDraftConflictError extends Error {
  constructor() {
    super('Черновик изменился после того, как его показали');
    this.name = 'VkAdDraftConflictError';
  }
}

/** Черновику не хватает полей, без которых кампанию не собрать. */
export class VkAdDraftIncompleteError extends Error {
  constructor(public readonly missing: string[]) {
    super(`Черновику не хватает: ${missing.join(', ')}`);
    this.name = 'VkAdDraftIncompleteError';
  }
}

const COLUMNS = `id, user_id, state, objective, title, target_url, amount_rub, date_start, date_end,
  geo_regions, age_from, age_to, sex, headline, body, cta, creatives, version,
  confirmed_version, confirmed_amount_rub, confirmed_at, vk_plan_id, vk_group_id, vk_banner_id,
  last_reason, updated_at`;

/**
 * Состояния, при которых у кампании есть объекты в VK и она МОЖЕТ тратить.
 * `failed` и `rejected` тут не по недосмотру: после сбоя мы не знаем наверняка,
 * погашена ли кампания, и слепая зона здесь означала бы «мы говорим „не
 * запустилась“, а деньги идут» (находка рецензии 18.12.2026).
 */
const LIVE_STATES = ['launching', 'running', 'stopping', 'failed', 'rejected'];

/** Состояния, в которых черновик ещё правится агентом. */
const EDITABLE_STATES = ['draft', 'awaiting', 'failed'];

function iso(v: unknown): string | null {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

/** Дата без времени: date из Postgres приходит то строкой, то Date — наружу всегда YYYY-MM-DD. */
function day(v: unknown): string | null {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

export function toDraft(r: any): AdDraft {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    state: r.state as DraftState,
    objective: String(r.objective ?? 'site'),
    title: r.title ?? null,
    targetUrl: r.target_url ?? null,
    amountRub: r.amount_rub === null || r.amount_rub === undefined ? null : Number(r.amount_rub),
    dateStart: day(r.date_start),
    dateEnd: day(r.date_end),
    geoRegions: Array.isArray(r.geo_regions) ? r.geo_regions.map(Number) : [],
    ageFrom: r.age_from ?? null,
    ageTo: r.age_to ?? null,
    sex: r.sex ?? null,
    headline: r.headline ?? null,
    body: r.body ?? null,
    cta: r.cta ?? null,
    creatives: Array.isArray(r.creatives) ? (r.creatives as AdCreative[]) : [],
    version: Number(r.version ?? 1),
    confirmedVersion: r.confirmed_version ?? null,
    confirmedAmountRub: r.confirmed_amount_rub ?? null,
    confirmedAt: iso(r.confirmed_at),
    vkPlanId: r.vk_plan_id === null || r.vk_plan_id === undefined ? null : Number(r.vk_plan_id),
    vkGroupId: r.vk_group_id === null || r.vk_group_id === undefined ? null : Number(r.vk_group_id),
    vkBannerId: r.vk_banner_id === null || r.vk_banner_id === undefined ? null : Number(r.vk_banner_id),
    lastReason: r.last_reason ?? null,
    updatedAt: iso(r.updated_at),
  };
}

/**
 * Черновик кампании: единственный источник правды для экрана подтверждения.
 *
 * Два правила держат заслон запуска:
 *  • любая правка поднимает `version` и стирает подтверждение — показанное и
 *    подтверждённое всегда одна и та же кампания;
 *  • `confirm` — ОДИН запрос, который и проверяет (состояние, версия, сумма), и
 *    переводит в `launching`. Разделить проверку и перевод значит пустить два
 *    нажатия из двух вкладок.
 */
@Injectable()
export class VkAdDraftService {
  constructor(private readonly pg: PgService) {}

  async migrate(): Promise<void> {
    // .sql в dist не копируется (nest-cli.json) — второй путь ведёт в src.
    const candidates = [
      path.join(__dirname, 'migrations', '003_vk_ad_drafts.sql'),
      path.join(__dirname, '..', '..', 'src', 'vk-ads-user', 'migrations', '003_vk_ad_drafts.sql'),
    ];
    const migrationPath = candidates.find((c) => fs.existsSync(c));
    if (!migrationPath) throw new Error('vk-ad-drafts migration 003 not found');
    await this.pg.query(fs.readFileSync(migrationPath, 'utf8'));
  }

  /**
   * Создать черновик или поправить текущий. Правится только тот, который ещё не
   * ушёл в VK (`draft`/`awaiting`): запущенная кампания — уже не черновик.
   */
  async upsert(userId: string, patch: AdDraftPatch): Promise<AdDraft> {
    const p = [
      userId,
      patch.objective ?? null,
      patch.title ?? null,
      patch.targetUrl ?? null,
      patch.amountRub ?? null,
      patch.dateStart ?? null,
      patch.dateEnd ?? null,
      patch.geoRegions ?? null,
      patch.ageFrom ?? null,
      patch.ageTo ?? null,
      patch.sex ?? null,
      patch.headline ?? null,
      patch.body ?? null,
      patch.cta ?? null,
      patch.creatives ? JSON.stringify(patch.creatives) : null,
      EDITABLE_STATES,
    ];
    const { rows } = await this.pg.query(
      `WITH existing AS (
         SELECT id FROM vk_ad_drafts
          WHERE user_id = $1 AND state = ANY($16::text[])
          ORDER BY updated_at DESC LIMIT 1
       ), upd AS (
         UPDATE vk_ad_drafts SET
           objective = COALESCE($2::text, vk_ad_drafts.objective),
           title = COALESCE($3::text, vk_ad_drafts.title),
           target_url = COALESCE($4::text, vk_ad_drafts.target_url),
           amount_rub = COALESCE($5::integer, vk_ad_drafts.amount_rub),
           date_start = COALESCE($6::date, vk_ad_drafts.date_start),
           date_end = COALESCE($7::date, vk_ad_drafts.date_end),
           geo_regions = COALESCE($8::integer[], vk_ad_drafts.geo_regions),
           age_from = COALESCE($9::integer, vk_ad_drafts.age_from),
           age_to = COALESCE($10::integer, vk_ad_drafts.age_to),
           sex = COALESCE($11::text, vk_ad_drafts.sex),
           headline = COALESCE($12::text, vk_ad_drafts.headline),
           body = COALESCE($13::text, vk_ad_drafts.body),
           cta = COALESCE($14::text, vk_ad_drafts.cta),
           creatives = COALESCE($15::jsonb, vk_ad_drafts.creatives),
           state = 'draft',
           version = vk_ad_drafts.version + 1,
           confirmed_version = NULL,
           confirmed_amount_rub = NULL,
           confirmed_at = NULL,
           updated_at = now()
          WHERE id = (SELECT id FROM existing)
          RETURNING ${COLUMNS}
       ), ins AS (
         INSERT INTO vk_ad_drafts
           (user_id, objective, title, target_url, amount_rub, date_start, date_end,
            geo_regions, age_from, age_to, sex, headline, body, cta, creatives)
         SELECT $1, COALESCE($2::text, 'site'), $3::text, $4::text, $5::integer, $6::date, $7::date,
                COALESCE($8::integer[], '{}'::integer[]), $9::integer, $10::integer, $11::text,
                $12::text, $13::text, $14::text, COALESCE($15::jsonb, '[]'::jsonb)
          WHERE NOT EXISTS (SELECT 1 FROM existing)
          RETURNING ${COLUMNS}
       )
       SELECT * FROM upd UNION ALL SELECT * FROM ins`,
      p,
    );
    return toDraft(rows[0]);
  }

  /** Чужой id неотличим от несуществующего: и то и другое — null. */
  async get(userId: string, id: string): Promise<AdDraft | null> {
    const { rows } = await this.pg.query(
      `SELECT ${COLUMNS} FROM vk_ad_drafts WHERE user_id = $1 AND id = $2`,
      [userId, id],
    );
    return rows[0] ? toDraft(rows[0]) : null;
  }

  async list(userId: string): Promise<AdDraft[]> {
    const { rows } = await this.pg.query(
      `SELECT ${COLUMNS} FROM vk_ad_drafts WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50`,
      [userId],
    );
    return rows.map(toDraft);
  }

  /** Кампании, которые у VK живут и могут тратить деньги. */
  async runningFor(userId: string): Promise<AdDraft[]> {
    const { rows } = await this.pg.query(
      `SELECT ${COLUMNS} FROM vk_ad_drafts
        WHERE user_id = $1
          AND (state IN ('launching', 'running', 'stopping')
               OR (vk_plan_id IS NOT NULL AND state IN ('failed', 'rejected')))
        ORDER BY updated_at DESC`,
      [userId],
    );
    return rows.map(toDraft);
  }

  /** Черновик, который сейчас правится: его и показывает агенту инструмент. */
  async editableFor(userId: string): Promise<AdDraft | null> {
    const { rows } = await this.pg.query(
      `SELECT ${COLUMNS} FROM vk_ad_drafts
        WHERE user_id = $1 AND state = ANY($2::text[])
        ORDER BY updated_at DESC LIMIT 1`,
      [userId, EDITABLE_STATES],
    );
    return rows[0] ? toDraft(rows[0]) : null;
  }

  /** Чего не хватает, чтобы собрать кампанию. Пустой список — можно показывать человеку. */
  missingFields(d: AdDraft): string[] {
    const miss: string[] = [];
    if (!d.targetUrl) miss.push('ссылка');
    if (!d.amountRub || d.amountRub <= 0) miss.push('сумма');
    if (!d.dateStart) miss.push('дата начала');
    if (!d.dateEnd) miss.push('дата окончания');
    if (!d.headline) miss.push('заголовок');
    if (!d.body) miss.push('текст');
    if (!d.creatives.length) miss.push('макет');
    return miss;
  }

  async submit(userId: string, id: string): Promise<AdDraft> {
    const d = await this.get(userId, id);
    if (!d) throw new VkAdDraftIncompleteError(['черновик не найден']);
    const miss = this.missingFields(d);
    if (miss.length) throw new VkAdDraftIncompleteError(miss);
    const { rows } = await this.pg.query(
      `UPDATE vk_ad_drafts SET state = 'awaiting', updated_at = now()
        WHERE user_id = $1 AND id = $2 AND state = ANY($3::text[])
        RETURNING ${COLUMNS}`,
      [userId, id, EDITABLE_STATES],
    );
    if (!rows[0]) throw new VkAdDraftConflictError();
    return toDraft(rows[0]);
  }

  /**
   * Подтверждение человеком: один запрос, иначе два нажатия из двух вкладок
   * пройдут оба. Версия и сумма — ровно те, что были на экране.
   */
  async confirm(userId: string, id: string, version: number, amountRub: number): Promise<AdDraft> {
    const { rows } = await this.pg.query(
      `UPDATE vk_ad_drafts SET
         state = 'launching',
         confirmed_version = vk_ad_drafts.version,
         confirmed_amount_rub = vk_ad_drafts.amount_rub,
         confirmed_at = now(),
         last_reason = NULL,
         updated_at = now()
        WHERE user_id = $1 AND id = $2 AND state IN ('awaiting', 'failed') AND version = $3 AND amount_rub = $4
        RETURNING ${COLUMNS}`,
      [userId, id, version, amountRub],
    );
    if (!rows[0]) throw new VkAdDraftConflictError();
    return toDraft(rows[0]);
  }

  /** Идентификаторы объектов VK — по мере создания: по ним повторный запуск не пересобирает. */
  async setVkIds(id: string, ids: { planId?: number; groupId?: number; bannerId?: number }): Promise<void> {
    await this.pg.query(
      `UPDATE vk_ad_drafts SET
         vk_plan_id = COALESCE($2::bigint, vk_plan_id),
         vk_group_id = COALESCE($3::bigint, vk_group_id),
         vk_banner_id = COALESCE($4::bigint, vk_banner_id),
         updated_at = now()
        WHERE id = $1`,
      [id, ids.planId ?? null, ids.groupId ?? null, ids.bannerId ?? null],
    );
  }

  async setState(id: string, state: DraftState, reason: string | null = null): Promise<void> {
    await this.pg.query(
      `UPDATE vk_ad_drafts SET state = $2, last_reason = $3, updated_at = now() WHERE id = $1`,
      [id, state, reason],
    );
  }

  /** Кампании со своими объектами в VK — для часовой сверки состояний. */
  async liveWithVkIds(userId: string): Promise<AdDraft[]> {
    const { rows } = await this.pg.query(
      `SELECT ${COLUMNS} FROM vk_ad_drafts
        WHERE user_id = $1 AND vk_plan_id IS NOT NULL AND state = ANY($2::text[])`,
      [userId, LIVE_STATES],
    );
    return rows.map(toDraft);
  }

  /** Удаление одного черновика владельцем. Чужой id не трогается. */
  async remove(userId: string, id: string): Promise<boolean> {
    const r = await this.pg.query('DELETE FROM vk_ad_drafts WHERE user_id = $1 AND id = $2', [userId, id]);
    return (r.rowCount ?? 0) > 0;
  }

  async purgeForUser(userId: string): Promise<void> {
    await this.pg.query('DELETE FROM vk_ad_drafts WHERE user_id = $1', [userId]);
  }
}
