import { Injectable, Logger, Optional } from '@nestjs/common';
import { Neo4jService } from '../neo4j/neo4j.service';
import { PgService } from '../common/services/pg.service';
import { LanguageService } from '../common/services/language.service';
import { StorageService } from '../common/services/storage.service';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import axios from 'axios';
import * as fs from 'fs';
import * as os from 'os';
import { Response } from 'express';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { neutralizeAtMentions, stripWordJoiner } from '../common/agent-guards';
import { renderBannerOverlay, BannerPosition, BannerTheme } from './banner-overlay';
import { fetchMediaBytes, ownStaticPath } from '../common/net/own-media';
import { ChatUploadsService } from '../chat/chat-uploads/chat-uploads.service';
import { GEMINI_SOURCE_IMAGE_MIMES, readChatUploadImage } from '../chat/chat-uploads/upload-image-source';
import { DeletionCancelledError } from '../account-deletion/account-deletion.safe';
import {
  SelectedProfile,
  buildProsePrompt,
  buildSelectionPrompt,
  parseSearchSelection,
  selectSearchProfiles,
} from './search-cards';
import { IMAGE_TOKENS_HD, imageTokens } from './image-pricing';
import {
  automaticProfilingAllowed,
  filterSearchCandidateIds,
  listSearchCandidateIds,
  readProfileAccess,
} from '../privacy/profile-privacy';
import { withAnatomyGuard } from './image-anatomy';

const ASSETS_BUCKET = 'linkeon-assets';

/** Предел исходника правки картинок — один для внешних ссылок и для загрузок пользователя. */
const IMAGE_SOURCE_MAX_BYTES = 8 * 1024 * 1024;

// Причины отказа Gemini по модерации — тот же набор, что у классификатора
// поддержки (problem-classify.ts, USER_SIDE_PATTERNS).
const MODERATION_REASON = /^(?:(?:IMAGE_)?(?:SAFETY|PROHIBITED_CONTENT)|BLOCKLIST|SPII)$/;

/**
 * Хвост URL (путь после префикса бакета) → безопасный object key (Task 12).
 * Любое сомнение — наружу (fail-closed): пустой сегмент, '.', '..', обратный
 * слэш, NUL и не декодируемый '%' бросают вместо удаления по угаданному ключу.
 * Ключи наших объектов генерируются сервером (images/, videos/,
 * video-uploads/) и всегда проходят проверку.
 */
export function ownedObjectKeyOrThrow(rest: string): string {
  const rawPath = String(rest ?? '').split(/[?#]/)[0];
  let key: string;
  try {
    key = decodeURIComponent(rawPath);
  } catch {
    throw new Error('unsafe_object_key');
  }
  const bad = key.length === 0
    || key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'
      || seg.includes('\\') || seg.includes('\0'));
  if (bad) throw new Error('unsafe_object_key');
  return key;
}

/**
 * Фолбэк-сообщения поиска/совместимости. Уходят во фронт как готовый контент
 * стрима (не как код ошибки), поэтому локализуются здесь, а не в ru.json.
 */
const SEARCH_MESSAGES: Record<string, { noResults: string; noTargets: string; noData: string }> = {
  ru: {
    noResults: 'К сожалению, по вашему запросу не найдено подходящих людей. Попробуйте изменить запрос или расширить критерии поиска.',
    noTargets: 'Не указаны пользователи для анализа.',
    noData: 'Не удалось сравнить профили — нет данных с персональными описаниями (gloss/embedding).',
  },
  en: {
    noResults: 'Unfortunately, no matching people were found for your query. Try rephrasing it or widening your search criteria.',
    noTargets: 'No users specified for analysis.',
    noData: 'Could not compare the profiles — there is no data with personal descriptions (gloss/embedding).',
  },
  es: {
    noResults: 'Lamentablemente, no se ha encontrado a nadie que coincida con tu búsqueda. Prueba a reformularla o a ampliar los criterios.',
    noTargets: 'No se han indicado usuarios para el análisis.',
    noData: 'No se han podido comparar los perfiles: no hay datos con descripciones personales (gloss/embedding).',
  },
  de: {
    noResults: 'Leider wurden zu deiner Anfrage keine passenden Personen gefunden. Formuliere die Anfrage um oder erweitere die Suchkriterien.',
    noTargets: 'Es wurden keine Nutzer für die Analyse angegeben.',
    noData: 'Die Profile konnten nicht verglichen werden — es liegen keine Daten mit persönlichen Beschreibungen (Gloss/Embedding) vor.',
  },
  fr: {
    noResults: "Malheureusement, aucune personne correspondant à votre requête n'a été trouvée. Essayez de la reformuler ou d'élargir vos critères.",
    noTargets: "Aucun utilisateur n'a été indiqué pour l'analyse.",
    noData: 'Impossible de comparer les profils : il n’y a pas de données avec des descriptions personnelles (gloss/embedding).',
  },
  zh: {
    noResults: '很抱歉，没有找到符合你查询条件的人。请尝试调整查询内容或放宽搜索条件。',
    noTargets: '未指定要分析的用户。',
    noData: '无法比较这些档案——缺少带有个人描述（gloss/embedding）的数据。',
  },
};

const searchMsg = (lang: string) => SEARCH_MESSAGES[lang] || SEARCH_MESSAGES.ru;

/** Карточки поиска уходят в поток кусками — см. writePaced. */
const STREAM_PIECE_CHARS = 200;
const STREAM_PIECE_GAP_MS = 10;

/**
 * «Мало токенов» — с кодом: тексту ошибки нельзя доверять как признаку
 * (локализация меняет текст), а боту нужно сказать человеку причину на его
 * языке. Сам текст прежний — по нему сравнивают в products/product-tool.
 */
function insufficientTokens(): Error {
  return Object.assign(new Error('Недостаточно токенов'), { code: 'INSUFFICIENT_TOKENS' });
}

class CompatibilityUnavailableError extends Error {
  constructor(readonly code: 'PROFILE_NOT_AVAILABLE' | 'PROFILE_DATA_UNAVAILABLE') {
    super(code);
  }
}

@Injectable()
export class MiscService {
  private readonly logger = new Logger(MiscService.name);
  private s3: S3Client;
  private readonly s3Bucket = process.env.AWS_S3_BUCKET || 'linkeon.io';

  constructor(
    private readonly neo4j: Neo4jService,
    private readonly pg: PgService,
    private readonly storage: StorageService,
    private readonly language: LanguageService,
    // Загрузки чата как исходник правки (spec 2026-11-16-chat-uploads-media-notes).
    // Последним и @Optional: спеки собирают сервис позиционно. Без него ссылка
    // на загрузку отклоняется понятной ошибкой, остальное работает как раньше.
    @Optional() private readonly chatUploads?: ChatUploadsService,
  ) {
    this.s3 = new S3Client({
      region: process.env.AWS_REGION || 'ru-central1',
      endpoint: process.env.AWS_ENDPOINT || 'https://storage.yandexcloud.net',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
      },
      forcePathStyle: true,
    });
  }

  private async uploadToS3(buffer: Buffer, ext: string): Promise<string> {
    const filename = `images/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const contentType = ext === 'png' ? 'image/png' : 'image/jpeg';
    await this.s3.send(new PutObjectCommand({
      Bucket: this.s3Bucket,
      Key: filename,
      Body: buffer,
      ContentType: contentType,
    }));
    // Return presigned URL valid for 7 days
    const url = await getSignedUrl(this.s3, new GetObjectCommand({
      Bucket: this.s3Bucket,
      Key: filename,
    }), { expiresIn: 7 * 24 * 3600 });
    return url;
  }

  async searchMate(userId: string, query: string, res: Response): Promise<void> {
    res.status(200);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const userLanguage = await this.language.resolveUserLanguage(userId);
    const matches = await this.searchProfiles(query, userId);
    const noResults = () => {
      const content = `${searchMsg(userLanguage).noResults}\n\nsearch_result:[]`;
      res.write(JSON.stringify({ type: 'item', content }) + '\n');
      res.end();
    };

    if (matches.length === 0) return noResults();

    // Обогащаем matches surrogate ID из PG (ai_profiles_consolidated.id).
    // Phone в JSON выдачу НЕ попадает — только userId (integer).
    const phones = matches.map((m) => m.phone);
    const idMap = new Map<string, number>();
    if (phones.length) {
      const idRes = await this.pg.query(
        `SELECT user_id, id FROM ai_profiles_consolidated WHERE user_id = ANY($1)`,
        [phones],
      );
      for (const r of idRes.rows) idMap.set(r.user_id, r.id);
    }
    for (const m of matches) m.userId = idMap.get(m.phone) ?? null;

    const beforeSelection = await filterSearchCandidateIds(
      this.pg,
      userId,
      matches.map((m) => m.phone),
    ).catch((e) => {
      this.logger.error(`search privacy recheck before selection error: ${e.message}`);
      return new Set<string>();
    });
    const allowedMatches = matches.filter((m) => beforeSelection.has(m.phone));
    if (!allowedMatches.length) return noResults();

    // Два вызова, а не один: кого показать — отдельно, проза — по уже собранным
    // карточкам. Почему так — в шапке search-cards.ts.
    const userMessage = `Запрос поиска: "${query}"`;
    let selected: SelectedProfile[];
    try {
      const answer = await this.completeLLM(buildSelectionPrompt(allowedMatches, userLanguage), userMessage);
      const selection = parseSearchSelection(answer);
      if (!selection) throw new Error(`selection is not a JSON array (${answer.length} chars)`);
      selected = selectSearchProfiles(allowedMatches, selection);
    } catch (e: any) {
      this.logger.error(`search selection error: ${e.message}`);
      res.write(JSON.stringify({ type: 'item', content: 'Ошибка при обработке запроса.' }) + '\n');
      res.end();
      return;
    }
    if (!selected.length) return noResults();

    const beforeProse = await filterSearchCandidateIds(
      this.pg,
      userId,
      selected.map((s) => (s.found as any).phone),
    ).catch((e) => {
      this.logger.error(`search privacy recheck before prose error: ${e.message}`);
      return new Set<string>();
    });
    selected = selected.filter((s) => beforeProse.has((s.found as any).phone));
    if (!selected.length) return noResults();

    const proseSelectionSize = selected.length;
    let prose = '';
    try {
      prose = await this.completeLLM(buildProsePrompt(selected, userLanguage), userMessage);
    } catch (e: any) {
      // Проза необязательна: после финальной перепроверки отдаём карточки и без неё.
      this.logger.error(`search prose error: ${e.message}`);
    }
    const beforeCards = await filterSearchCandidateIds(
      this.pg,
      userId,
      selected.map((s) => (s.found as any).phone),
    ).catch((e) => {
      this.logger.error(`search privacy recheck before cards error: ${e.message}`);
      return new Set<string>();
    });
    selected = selected.filter((s) => beforeCards.has((s.found as any).phone));
    if (!selected.length) return noResults();
    if (selected.length !== proseSelectionSize) {
      // Пока модель писала, часть доступов отозвали. Старая проза могла назвать
      // этих людей, поэтому безопаснее отдать оставшиеся карточки без комментария.
      prose = '';
    }
    if (prose) {
      res.write(JSON.stringify({ type: 'item', content: prose }) + '\n');
    }
    const cards = selected.map((s) => s.card);
    await this.writePaced(res, `\n\nsearch_result:${JSON.stringify(cards)}`);
    res.end();
  }

  /**
   * Пишет текст item-событиями по STREAM_PIECE_CHARS символов с паузой — так,
   * как раньше шли дельты модели. Веб и приложение на Capacitor режут поток по
   * '\n' в пределах одного чтения, без хвоста между чтениями, и теряют строку,
   * разрезанную границей чтения. nginx перед API (proxy_buffering off) читает
   * из сокета буфером в страницу, поэтому строка на несколько килобайт пришла
   * бы к ним разрезанной — и вместе с ней пропали бы все карточки.
   */
  private async writePaced(res: Response, content: string): Promise<void> {
    const chars = Array.from(content);
    for (let i = 0; i < chars.length; i += STREAM_PIECE_CHARS) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, STREAM_PIECE_GAP_MS));
      res.write(JSON.stringify({ type: 'item', content: chars.slice(i, i + STREAM_PIECE_CHARS).join('') }) + '\n');
    }
  }

  async analyzeCompatibility(userId: string, targetUsers: string[], res: Response): Promise<void> {
    let resolvedPhones: string[];
    try {
      resolvedPhones = await this.resolveCompatibilityPhones(targetUsers);
      await this.assertCompatibilityAllowed(userId, resolvedPhones);
    } catch (error) {
      const code = error instanceof CompatibilityUnavailableError ? error.code : 'PROFILE_NOT_AVAILABLE';
      const status = code === 'PROFILE_DATA_UNAVAILABLE' ? 422 : 404;
      res.status(status).json({ code });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const userLanguage = await this.language.resolveUserLanguage(userId);

    if (!targetUsers.length) {
      res.write(JSON.stringify({ type: 'item', content: searchMsg(userLanguage).noTargets }) + '\n');
      res.end();
      return;
    }

    const blocks: string[] = [];
    for (const targetPhone of resolvedPhones) {
      if (targetPhone === userId) continue;
      const pair = await this.comparePairByEmbeddings(userId, targetPhone);
      if (!pair) continue;
      blocks.push(this.formatPairBlock(targetPhone, pair));
    }

    if (!blocks.length) {
      res.write(JSON.stringify({ type: 'item', content: searchMsg(userLanguage).noData }) + '\n');
      res.end();
      return;
    }

    try {
      await this.assertCompatibilityAllowed(userId, resolvedPhones);
    } catch {
      res.write(JSON.stringify({ type: 'item', content: searchMsg(userLanguage).noData }) + '\n');
      res.end();
      return;
    }

    const systemPrompt = `Ты — эксперт по анализу совместимости людей на платформе my.linkeon.io.

Для каждой пары профилей ниже уже произведён per-node семантический матчинг по persistent canonical-группам профиля (Value/Interest/Desire/Belief/Intent/Skill). Для каждой группы показан персональный gloss (что ИМЕННО этот человек под ней понимает) — полагайся именно на gloss, а не на общие слова.

${blocks.join('\n\n---\n\n')}

На основе приведённых данных напиши анализ совместимости. Для каждой сравниваемой пары:

1. **Общий процент совместимости** — возьми из поля "overall_score" (оно уже рассчитано как взвешенный cosine) и округли до целого.
2. **Что общего** — используй раздел "Overlaps": для 3-5 главных пересечений напиши 1-2 предложения, ссылаясь на *персональные gloss обеих сторон* side-by-side. Не "оба ценят семью", а конкретно "для А это … тогда как для Б это …, и оба сходятся на …".
3. **Различия** — раздел "Only-A" (есть у пользователя, не нашли у собеседника) и "Only-B" (наоборот). Сформулируй нейтрально: не оценочно "у Б не хватает", а "А делает акцент на X, Б на X не фокусируется — это может быть точкой роста/диалога".
4. **Рекомендации по взаимодействию** — 2-3 конкретных совета, опирающихся на overlaps и differences.

Используй markdown (заголовки, списки). НЕ используй таблицы.

ВАЖНО про приватность: в тексте НИКОГДА не упоминай телефонные номера, phone, userId, цифровые идентификаторы пользователей. Обращайся как "Вы" (для себя) и "Собеседник" / "ваш собеседник" (для другого) или просто по имени, если оно попадается в gloss.
${LanguageService.buildDirective(userLanguage)}`;

    await this.streamLLM(systemPrompt, 'Проанализируй совместимость этих людей', res);
  }

  private async resolveCompatibilityPhones(targetUsers: string[]): Promise<string[]> {
    const phones: string[] = [];
    for (const target of targetUsers) {
      const raw = String(target).trim();
      if (/^\d+$/.test(raw) && raw.length < 10) {
        // Короткая цифра — surrogate userId (phone всегда >= 10 цифр).
        const result = await this.pg.query(
          'SELECT user_id FROM ai_profiles_consolidated WHERE id = $1',
          [Number(raw)],
        );
        if (!result.rows[0]?.user_id) {
          throw new CompatibilityUnavailableError('PROFILE_NOT_AVAILABLE');
        }
        phones.push(result.rows[0].user_id);
      } else {
        phones.push(raw);
      }
    }
    return phones;
  }

  private async assertCompatibilityAllowed(userId: string, phones: string[]): Promise<void> {
    for (const targetPhone of phones) {
      if (targetPhone === userId) continue;
      const access = await readProfileAccess(this.pg, userId, targetPhone);
      if (!access.exists || !access.visible) {
        throw new CompatibilityUnavailableError('PROFILE_NOT_AVAILABLE');
      }
      if (!access.automaticProfiling || !(await automaticProfilingAllowed(this.pg, userId))) {
        throw new CompatibilityUnavailableError('PROFILE_DATA_UNAVAILABLE');
      }
    }
  }

  /** Считает per-node cosine-matching между двумя профилями по всем 6 категориям. */
  private async comparePairByEmbeddings(
    phoneA: string,
    phoneB: string,
  ): Promise<null | {
    overallScore: number;
    perCategory: Record<string, {
      overlaps: Array<{ aName: string; aGloss: string; bName: string; bGloss: string; sim: number }>;
      onlyA: Array<{ name: string; gloss: string; maxSim: number }>;
      onlyB: Array<{ name: string; gloss: string; maxSim: number }>;
    }>;
  }> {
    const session = (this.neo4j as any).getSession();
    if (!session) return null;
    const categories = [
      { label: 'Value',    rel: 'HAS_VALUE',    weight: 3.0 },
      { label: 'Desire',   rel: 'HAS_DESIRE',   weight: 2.5 },
      { label: 'Interest', rel: 'HAS_INTEREST', weight: 2.0 },
      { label: 'Intent',   rel: 'HAS_INTENT',   weight: 2.0 },
      { label: 'Belief',   rel: 'HAS_BELIEF',   weight: 1.2 },
      { label: 'Skill',    rel: 'HAS_SKILL',    weight: 1.0 },
    ];

    try {
      const perCategory: any = {};
      let scoreSum = 0, weightSum = 0;

      for (const { label, rel, weight } of categories) {
        // A → B: для каждого a-node ищем max cosine среди b-nodes.
        const matrix = await session.run(
          `MATCH (a:Profile {phone: $phoneA})-[:${rel}]->(an:${label})
           WHERE an.embedding IS NOT NULL
           OPTIONAL MATCH (b:Profile {phone: $phoneB})-[:${rel}]->(bn:${label})
           WHERE bn.embedding IS NOT NULL
           WITH an, collect({node: bn, sim: CASE WHEN bn IS NULL THEN 0.0
                                                ELSE vector.similarity.cosine(an.embedding, bn.embedding) END}) AS pairs
           RETURN an.name AS aName, an.gloss AS aGloss, pairs`,
          { phoneA, phoneB },
        );

        const overlaps: any[] = [];
        const onlyA: any[] = [];
        const usedB = new Set<string>();
        const aRows = matrix.records.map((r: any) => ({
          aName: r.get('aName'),
          aGloss: r.get('aGloss'),
          pairs: r.get('pairs'),
        }));

        // Для каждого a-узла выбираем ТОП b-узел по cosine.
        for (const row of aRows) {
          const sorted = row.pairs
            .map((p: any) => ({
              bName: p.node?.properties?.name ?? null,
              bGloss: p.node?.properties?.gloss ?? null,
              sim: typeof p.sim === 'number' ? p.sim : (p.sim?.toNumber?.() ?? 0),
            }))
            .filter((p: any) => p.bName)
            .sort((x: any, y: any) => y.sim - x.sim);
          const top = sorted[0];
          if (top && top.sim >= 0.72) {
            overlaps.push({ aName: row.aName, aGloss: row.aGloss, bName: top.bName, bGloss: top.bGloss, sim: top.sim });
            usedB.add(top.bName);
          } else {
            onlyA.push({ name: row.aName, gloss: row.aGloss, maxSim: top?.sim ?? 0 });
          }
        }

        // Only-B: найдём узлы B которых нет в usedB.
        const bResult = await session.run(
          `MATCH (b:Profile {phone: $phoneB})-[:${rel}]->(bn:${label})
           WHERE bn.embedding IS NOT NULL AND NOT bn.name IN $used
           OPTIONAL MATCH (a:Profile {phone: $phoneA})-[:${rel}]->(an:${label})
           WHERE an.embedding IS NOT NULL
           WITH bn, collect(CASE WHEN an IS NULL THEN 0.0 ELSE vector.similarity.cosine(bn.embedding, an.embedding) END) AS sims
           WITH bn, CASE WHEN size(sims) = 0 THEN 0.0 ELSE reduce(m = 0.0, s IN sims | CASE WHEN s > m THEN s ELSE m END) END AS maxSim
           RETURN bn.name AS name, bn.gloss AS gloss, maxSim
           ORDER BY maxSim ASC`,
          { phoneA, phoneB, used: Array.from(usedB) },
        );
        const onlyB = bResult.records.map((r: any) => ({
          name: r.get('name'),
          gloss: r.get('gloss'),
          maxSim: typeof r.get('maxSim') === 'number' ? r.get('maxSim') : r.get('maxSim').toNumber?.() ?? 0,
        }));

        overlaps.sort((x: any, y: any) => y.sim - x.sim);
        perCategory[label] = {
          overlaps: overlaps.slice(0, 5),
          onlyA: onlyA.sort((x, y) => x.maxSim - y.maxSim).slice(0, 5),
          onlyB: onlyB.slice(0, 5),
        };

        // Вклад в общий счёт: средний cos (0 для нематченных).
        const allAScores = aRows.map((row: any) => {
          const ms = row.pairs.map((p: any) => typeof p.sim === 'number' ? p.sim : (p.sim?.toNumber?.() ?? 0));
          return ms.length ? Math.max(...ms) : 0;
        });
        if (allAScores.length) {
          const avg = allAScores.reduce((a: number, b: number) => a + b, 0) / allAScores.length;
          scoreSum += avg * weight;
          weightSum += weight;
        }
      }

      const overallScore = weightSum > 0 ? scoreSum / weightSum : 0;
      return { overallScore, perCategory };
    } catch (e) {
      this.logger.error(`comparePairByEmbeddings error: ${e.message}`);
      return null;
    } finally {
      await session.close();
    }
  }

  private formatPairBlock(phoneB: string, pair: any): string {
    // phoneA не нужно печатать — это сам юзер ("Вы").
    // phoneB не раскрываем в prose — просто "Собеседник".
    const lines: string[] = [];
    lines.push(`## Пара: Вы (А) ↔ Собеседник (Б)`);
    lines.push(`overall_score: ${pair.overallScore.toFixed(3)} (взвешенное среднее max-cosine по категориям)`);
    for (const [label, data] of Object.entries<any>(pair.perCategory)) {
      if (!data.overlaps.length && !data.onlyA.length && !data.onlyB.length) continue;
      lines.push(`\n### ${label}`);
      if (data.overlaps.length) {
        lines.push(`Overlaps:`);
        for (const o of data.overlaps) {
          lines.push(`  - "${o.aName}" (А) ↔ "${o.bName}" (Б), sim=${o.sim.toFixed(2)}`);
          lines.push(`    А: ${o.aGloss}`);
          lines.push(`    Б: ${o.bGloss}`);
        }
      }
      if (data.onlyA.length) {
        lines.push(`Only-A (у А есть, у Б не нашли близкого):`);
        for (const n of data.onlyA) lines.push(`  - "${n.name}" (maxSim=${n.maxSim.toFixed(2)}): ${n.gloss}`);
      }
      if (data.onlyB.length) {
        lines.push(`Only-B (у Б есть, у А не нашли близкого):`);
        for (const n of data.onlyB) lines.push(`  - "${n.name}" (maxSim=${n.maxSim.toFixed(2)}): ${n.gloss}`);
      }
    }
    return lines.join('\n');
  }

  /**
   * Upload an image buffer to MinIO bucket `linkeon-assets` under images/<filename>.<ext>.
   * Returns the public URL — same URL works for both browsers (via nginx /smm-media/)
   * and the worker (no presign needed, bucket is public-read).
   */
  // public: блог собирает баннер из этих кирпичей напрямую, минуя биллинг —
  // у него нет пользователя, с которого списывать токены.
  /**
   * @param tag метка в начале имени (`images/<метка>-<время>-…`) для картинок,
   *        которые не генерация, — бодиграф Райи. Кабинет узнаёт генерацию по
   *        имени без метки и только под ней показывает «Перерисовать»
   *        (spirits_front redraw.ts). Префикс `images/` тот же: по нему
   *        работают миниатюры панели файлов (chat-files/thumbnails.ts).
   */
  async uploadAssetImage(buffer: Buffer, ext: string, tag?: string): Promise<string> {
    const contentType = ext === 'png' ? 'image/png'
      : ext === 'webp' ? 'image/webp'
      : 'image/jpeg';
    const key = `images/${tag ? `${tag}-` : ''}${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    return this.storage.upload({
      bucket: ASSETS_BUCKET,
      key,
      body: buffer,
      contentType,
      cacheControl: 'public, max-age=2592000',
    });
  }

  /** Save user-uploaded image to MinIO assets and history (zero cost). */
  async saveUploadedImage(userId: string, buffer: Buffer, mimetype: string): Promise<string> {
    const ext = /jpe?g/i.test(mimetype) ? 'jpg' : (mimetype.includes('webp') ? 'webp' : 'png');
    const url = await this.uploadAssetImage(buffer, ext);
    await this.saveGeneratedImage(userId, '[uploaded]', url, 0);
    return url;
  }

  async saveGeneratedImage(userId: string, prompt: string, url: string, tokens: number): Promise<void> {
    await this.pg.query(
      'INSERT INTO generated_images (user_id, prompt, image_url, tokens_spent) VALUES ($1, $2, $3, $4)',
      [userId, prompt, url, tokens],
    );
  }

  async getImageHistory(userId: string): Promise<any[]> {
    const res = await this.pg.query(
      'SELECT id, prompt, image_url, tokens_spent, created_at FROM generated_images WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [userId],
    );
    // Defensive filter: drop rows whose local file no longer exists on disk
    // (rsync --delete or manual cleanup can desync the DB). Saves the frontend
    // from rendering broken <img> placeholders for ghost rows.
    const fs = await import('fs');
    const path = await import('path');
    return res.rows.filter((row: any) => {
      const url: string = row.image_url ?? '';
      if (url.startsWith('http')) return true; // remote URL — trust it
      if (!url.startsWith('/static/')) return true; // unknown shape — keep
      const localPath = path.join(process.cwd(), 'public', url.replace('/static/', ''));
      try {
        return fs.statSync(localPath).isFile();
      } catch {
        return false;
      }
    });
  }

  async deleteGeneratedImage(userId: string, imageId: number): Promise<void> {
    await this.pg.query('DELETE FROM generated_images WHERE id = $1 AND user_id = $2', [imageId, userId]);
  }

  // ==================== ACCOUNT DELETION (Task 12) ====================

  /**
   * Строгое стирание сгенерированной картинки при удалении аккаунта.
   *
   * Отличается от deleteGeneratedImage принципиально: тот удаляет только row
   * (объект остаётся висеть в MinIO/Yandex S3/на диске), а purge обязан
   * подтвердить удаление КАЖДОГО owned объекта до удаления строки. Ошибки не
   * подавляются (никакого Promise.allSettled): любой неподтверждённый исход
   * пробрасывается наружу — адаптер account-deletion превратит его в retry, и
   * row с техническим id переживёт попытку, чтобы повтор нашёл объект.
   *
   * Несуществующий объект/файл (404/NoSuchKey/ENOENT) — подтверждённое
   * отсутствие, успех. Строка отсутствует (уже стёрта или поколение не то) —
   * тоже успех: повтор идемпотентен. Внутри transaction generation
   * перепроверяется: аккаунт оживили — DeletionCancelledError, row не трогаем.
   */
  async deleteGeneratedImageForDeletion(
    userId: string,
    imageId: number,
    deletionId: string,
  ): Promise<void> {
    const res = await this.pg.query(
      `SELECT id, image_url FROM generated_images
        WHERE id = $1 AND user_id = $2
          AND EXISTS (
            SELECT 1 FROM user_id u
            WHERE u.internal_id = $2 AND u.state = 'deleted' AND u.deletion_id = $3
          )`,
      [imageId, userId, deletionId],
    );
    const row = res.rows[0];
    if (!row) return;

    // Объекты — ДО row: провал удаления объекта оставляет строку на месте.
    await this.deleteOwnedImageObjectForDeletion(String(row.image_url ?? ''));

    const client = await this.pg.getClient();
    try {
      await client.query('BEGIN');
      const gen = await client.query(
        `SELECT 1 FROM user_id u
          WHERE u.internal_id = $1 AND u.state = 'deleted' AND u.deletion_id = $2`,
        [userId, deletionId],
      );
      if ((gen.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        throw new DeletionCancelledError();
      }
      await client.query(
        `DELETE FROM generated_images
          WHERE id = $1 AND user_id = $2
            AND EXISTS (
              SELECT 1 FROM user_id u
              WHERE u.internal_id = $2 AND u.state = 'deleted' AND u.deletion_id = $3
            )`,
        [imageId, userId, deletionId],
      );
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { /* уже вне транзакции */ }
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * Удалить объект сгенерированной картинки, если он НАШ. Ключи никогда не
   * вычисляются из произвольного URL: MinIO — только точный префикс своего
   * assets-бакета, локальный файл — только через checked ownStaticPath
   * (escape/symlink-выход за public/ бросает UnsafeUrlError), легаси — только
   * точный host настроенного Yandex S3 + свой бакет. Внешний URL — не наш
   * объект: удаляется только row.
   */
  private async deleteOwnedImageObjectForDeletion(imageUrl: string): Promise<void> {
    const raw = String(imageUrl ?? '').trim();
    if (!raw) return;

    // 1. MinIO linkeon-assets — текущие генерации (uploadAssetImage).
    const prefix = this.storage.publicUrl(ASSETS_BUCKET, '');
    if (raw.startsWith(prefix)) {
      const key = ownedObjectKeyOrThrow(raw.slice(prefix.length));
      await this.storage.deleteConfirmed({ bucket: ASSETS_BUCKET, key });
      return;
    }

    // 2. Локальный /static/… — только checked own path; escape бросает.
    const own = ownStaticPath(raw);
    if (own) {
      await fs.promises.unlink(own.file).catch((e: any) => {
        if (e?.code !== 'ENOENT') throw e; // отсутствие файла — подтверждено
      });
      return;
    }

    // 3. Легаси Yandex S3 (uploadToS3, presigned URL) — свой настроенный
    //    S3-клиент strict, НЕ MinIO.
    const legacyKey = this.legacyYandexObjectKey(raw);
    if (legacyKey !== null) {
      await this.deleteLegacyYandexObjectConfirmed(legacyKey);
      return;
    }

    // 4. Внешний URL — объекта у нас нет.
  }

  /** Точный host настроенного Yandex S3 + свой бакет; иначе не легаси-key. */
  private legacyYandexObjectKey(rawUrl: string): string | null {
    let u: URL;
    try { u = new URL(rawUrl); } catch { return null; }
    let endpoint: URL;
    try {
      endpoint = new URL(process.env.AWS_ENDPOINT || 'https://storage.yandexcloud.net');
    } catch { return null; }
    if (u.host !== endpoint.host) return null;
    const prefix = `/${this.s3Bucket}/`;
    if (!u.pathname.startsWith(prefix)) return null;
    return ownedObjectKeyOrThrow(u.pathname.slice(prefix.length));
  }

  /** Strict-удаление в настроенном Yandex S3: 404/NoSuchKey — отсутствие. */
  private async deleteLegacyYandexObjectConfirmed(key: string): Promise<void> {
    try {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.s3Bucket, Key: key }));
    } catch (e: any) {
      if (e?.name === 'NoSuchKey' || e?.name === 'NotFound'
        || e?.$metadata?.httpStatusCode === 404) return;
      throw e;
    }
  }

  async checkTokenBalance(userId: string, required: number): Promise<{ ok: boolean }> {
    const res = await this.pg.query('SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1', [userId]);
    return { ok: Number(res.rows[0]?.tokens || 0) >= required };
  }

  /**
   * Списание ПОСЛЕ уже выполненной работы. Возвращает, сколько списалось
   * фактически — может быть меньше запрошенного, если баланса не хватило.
   *
   * Идёт через consume_user_tokens, а не прямым UPDATE, по двум причинам.
   *
   * Первая: прямой `tokens = tokens - $1` уводил баланс в минус. Проверка
   * баланса у вызывающих — отдельный запрос, между ним и списанием проходят
   * секунды генерации, и параллельные вызовы читают один и тот же достаточный
   * баланс, после чего каждый списывает. На 2026-08-08 один пользователь так
   * оказался на −7 363. Процедура берёт строку под FOR UPDATE и списывает не
   * больше остатка, поэтому проверка и списание атомарны. Тот же диагноз см. в
   * SpeechService — там обошли локально своим условным UPDATE.
   *
   * Вторая: процедура пишет в token_transactions. У прямых UPDATE записи не
   * было, и по тому же пользователю нельзя было понять, за что списали — ноль
   * строк в истории.
   *
   * Отказывать здесь нельзя: работа выполнена и результат отдан. Поэтому берём
   * сколько есть, иначе услуга окажется бесплатной. Случай «не хватило»
   * вызывающий может отработать по возвращённому числу.
   */
  async deductTokens(userId: string, amount: number, description?: string): Promise<number> {
    if (!(amount > 0)) return 0;
    try {
      const r = await this.pg.query(
        `SELECT consume_user_tokens($1, $2, $3) AS res`,
        [userId, amount, description ?? null],
      );
      const raw = r.rows[0]?.res;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const used = Number(parsed?.tokens_used ?? 0);
      if (used < amount) {
        this.logger.warn(`deductTokens: ${userId} запрошено ${amount}, списано ${used} — не хватило баланса`);
      }
      return used;
    } catch (e: any) {
      // Процедуры может не оказаться на старой базе. В минус всё равно не уходим.
      this.logger.warn(`consume_user_tokens недоступна (${e.message}) — списываю с полом`);
      // Запасной путь СО СТРОКОЙ В РЕЕСТРЕ. Вторая причина в шапке метода
      // («процедура пишет в token_transactions, у прямых UPDATE записи не
      // было») к этой ветке до 21.09.2026 не относилась: она списывала мимо
      // реестра ровно так же, как тот UPDATE, от которого уходили.
      const done = await this.pg.query(
        `WITH before AS (
            SELECT COALESCE(tokens, 0) AS tokens FROM ai_profiles_consolidated
             WHERE user_id = $2 FOR UPDATE
         ), charged AS (
            UPDATE ai_profiles_consolidated
               SET tokens = GREATEST(0, COALESCE(tokens, 0) - $1), updated_at = now()
             WHERE user_id = $2
            RETURNING tokens AS balance_after
         )
         INSERT INTO token_transactions
                (user_id, transaction_type, amount, balance_after, description, metadata)
         SELECT $2, 'consumed', -(before.tokens - charged.balance_after), charged.balance_after,
                $3, jsonb_build_object('kind', 'fallback_direct_deduct')
           FROM before, charged
         RETURNING -amount AS used`,
        [amount, userId, description ?? null],
      );
      // Сколько списалось НА САМОМ ДЕЛЕ: пол мог забрать меньше запрошенного,
      // а прежняя редакция возвращала `amount` всегда — вызывающий считал
      // услугу оплаченной целиком.
      return Number(done.rows[0]?.used ?? 0);
    }
  }

  async generateImage(userId: string, body: any): Promise<any> {
    const { prompt, quality } = body;
    if (!prompt) throw new Error('Missing prompt');

    // Соотношение сторон под площадку (Imagen поддерживает фикс. набор). По
    // умолчанию 1:1. Под рекламные форматы VK полезны 9:16 (истории/клипы),
    // 3:4 (вертикаль в ленте), 16:9 (горизонт). Неизвестное → 1:1.
    const ALLOWED_RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'];
    const aspectRatio = ALLOWED_RATIOS.includes(body?.aspect_ratio) ? body.aspect_ratio : '1:1';

    const apiKey = process.env.GOOGLE_AI_API_KEY;
    if (!apiKey) throw new Error('Google AI API key not configured');

    const tokenCost = imageTokens(quality);

    // Check token balance
    const balanceRes = await this.pg.query(
      'SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1',
      [userId],
    );
    const currentTokens = Number(balanceRes.rows[0]?.tokens || 0);
    if (currentTokens < tokenCost) {
      throw insufficientTokens();
    }

    try {
      const { b64Image, mimeType } = await this.generateRawImage(prompt, aspectRatio, quality);

      const ext = mimeType.includes('jpeg') ? 'jpg' : 'png';
      const imageUrl = await this.uploadAssetImage(Buffer.from(b64Image, 'base64'), ext);

      // Deduct tokens
      await this.deductTokens(userId, tokenCost, 'image');

      // Save to history
      await this.saveGeneratedImage(userId, prompt, imageUrl, tokenCost);

      return { images: [{ url: imageUrl }], tokensSpent: tokenCost };
    } catch (e: any) {
      if (e.response?.data) {
        this.logger.error(`Image gen API error: ${JSON.stringify(e.response.data).slice(0, 500)}`);
      }
      throw new Error(e.message || 'Image generation failed');
    }
  }

  private static readonly IMAGE_ATTEMPTS = 3;

  /**
   * Сырая генерация картинки: Nano Banana 2 (std) / Nano Banana Pro (hd).
   * Возвращает base64 + mime. Не списывает токены и не пишет историю — это делают
   * вызывающие методы (generateImage / generateBanner).
   *
   * Imagen 4.0 Ultra отсюда убран: Google снял `imagen-4.0-ultra-generate-001`
   * (404 «no longer available, use models/gemini-3.1-flash-image»; последняя
   * удачная генерация — 16.08.2026 19:00). Вызов уже двое суток гарантированно
   * падал в 404 и просто съедал round-trip перед фолбэком.
   *
   * Ответ без картинки повторяется — см. requestGeminiImage.
   */
  async generateRawImage(
    prompt: string,
    aspectRatio: string,
    quality?: string,
  ): Promise<{ b64Image: string; mimeType: string }> {
    const apiKey = process.env.GOOGLE_AI_API_KEY;
    if (!apiKey) throw new Error('Google AI API key not configured');

    const geminiModel = quality === 'hd' ? 'gemini-3-pro-image-preview' : 'gemini-3.1-flash-image-preview';
    const { b64Image, mimeType, attempt } = await this.requestGeminiImage(
      geminiModel,
      // Требование анатомии — только генерации, не правке (image-anatomy.ts).
      [{ text: withAnatomyGuard(prompt) }],
      // imageConfig.aspectRatio — соотношение сторон раньше уходило только в
      // параметры Imagen, поэтому вместе с ним оно молча перестало работать:
      // что бы юзер ни выбрал, приходил квадрат. Gemini его понимает
      // (16:9 → 1376×768, 1:1 → 1024×1024), так что передаём здесь.
      { responseModalities: ['IMAGE'], imageConfig: { aspectRatio } },
      90000,
    );
    this.logger.log(`${geminiModel} generated image (attempt ${attempt})`);
    return { b64Image, mimeType };
  }

  /**
   * Запрос картинки у Gemini (генерация, правка, склейка) с ретраем ответа без
   * картинки.
   *
   * Ретрай: модель периодически отдаёт HTTP 200 с `finishReason:
   * IMAGE_RECITATION` и пустым `parts` — это фильтр Google на близкое
   * воспроизведение обучающих данных, а не ошибка запроса. Отказ
   * недетерминированный (на генеричном промпте ловился в половине вызовов),
   * повтор того же промпта обычно проходит, поэтому здесь именно ретрай, а не
   * сообщение «измените промпт».
   *
   * Причина отказа — в логе и в тексте ошибки: по ней классификатор алертов
   * (problem-classify.ts) отделяет модерацию от сбоя. Правка и склейка до
   * 30.11.2026 ходили в Gemini сами, без ретрая и без причины: в логе ни
   * строки, отказ модерации (PROHIBITED_CONTENT) уходил в поддержку сбоем.
   * Таймаут и HTTP-ошибка не повторяются — их разбирают вызывающие.
   */
  private async requestGeminiImage(
    model: string,
    parts: any[],
    generationConfig: Record<string, unknown>,
    timeout: number,
  ): Promise<{ b64Image: string; mimeType: string; attempt: number }> {
    const apiKey = process.env.GOOGLE_AI_API_KEY;
    let lastReason = 'no candidates';

    for (let attempt = 1; attempt <= MiscService.IMAGE_ATTEMPTS; attempt++) {
      const geminiResp = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        { contents: [{ parts }], generationConfig },
        { headers: { 'Content-Type': 'application/json' }, timeout },
      );
      const candidate = geminiResp.data?.candidates?.[0];
      const respParts = candidate?.content?.parts || [];
      const imgPart = respParts.find((p: any) => p.inlineData?.data);
      if (imgPart) {
        return {
          b64Image: imgPart.inlineData.data,
          mimeType: imgPart.inlineData.mimeType || 'image/png',
          attempt,
        };
      }

      // Без картинки. Раньше эта ветка не логировалась вообще: запрос падал, а в
      // логе не было ни строки, и отказ выглядел как «ничего не происходило».
      lastReason =
        candidate?.finishReason ||
        geminiResp.data?.promptFeedback?.blockReason ||
        'no image part';
      this.logger.warn(
        `${model} returned no image (attempt ${attempt}/${MiscService.IMAGE_ATTEMPTS}, reason=${lastReason})`,
      );
    }

    // Начало «Модель не вернула изображений (причина)» не трогать: по нему
    // классификатор поддержки отделяет модерацию от сбоя (problem-classify.ts).
    // Совет при модерации — без «измените промпт»: фото ребёнка или лицо
    // реального человека модель не возьмёт ни с какой формулировкой (бэклог fd1fcd33).
    throw new Error(
      MODERATION_REASON.test(lastReason)
        ? `Модель не вернула изображений (${lastReason}). Это отказ модерации: повтор и переформулировка не помогут. Так бывает с фото детей и лицами реальных людей — можно обойтись без нейросети: вставить фото как есть, обрезать, подписать, собрать коллаж вручную.`
        : `Модель не вернула изображений (${lastReason}). Попробуйте ещё раз или измените промпт.`,
    );
  }

  /**
   * Генерация баннера с ИДЕАЛЬНЫМ текстом: фон генерится БЕЗ букв (модели плохо
   * рендерят кириллицу), а заголовок/подзаголовок/CTA накладываются программно
   * через canvas (см. banner-overlay.ts). Стоимость = как у обычной картинки.
   */
  async generateBanner(userId: string, body: any): Promise<any> {
    const scene: string = (body?.prompt || '').trim();
    const title: string = (body?.title || '').trim();
    const subtitle: string = (body?.subtitle || '').trim();
    const cta: string = (body?.cta || '').trim();
    if (!scene) throw new Error('Missing prompt');
    if (!title && !subtitle && !cta) throw new Error('Нужен хотя бы заголовок, подзаголовок или CTA');

    const ALLOWED_RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'];
    const aspectRatio = ALLOWED_RATIOS.includes(body?.aspect_ratio) ? body.aspect_ratio : '1:1';
    const quality = body?.quality;
    const position: BannerPosition = ['top', 'center', 'bottom'].includes(body?.position) ? body.position : 'bottom';
    const theme: BannerTheme = body?.theme === 'light' ? 'light' : 'dark';
    const accent: string | undefined = body?.accent;

    const tokenCost = imageTokens(quality);
    const balanceRes = await this.pg.query(
      'SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1',
      [userId],
    );
    const currentTokens = Number(balanceRes.rows[0]?.tokens || 0);
    if (currentTokens < tokenCost) throw insufficientTokens();

    // Фон БЕЗ текста — критично, иначе модель «подмешает» кривые буквы.
    const where =
      position === 'top' ? 'в верхней части'
      : position === 'center' ? 'по центру'
      : 'в нижней части';
    const bgPrompt =
      `${scene}\n\n` +
      `СТРОГО: на изображении НЕ должно быть никакого текста, букв, слов, надписей, ` +
      `логотипов, цифр, подписей или водяных знаков. Чистый фон без текста. ` +
      `Оставь спокойную, неперегруженную область ${where} кадра под наложение текста ` +
      `(ровный тон или мягкое боке, без важных деталей и лиц в этой зоне). ` +
      `Профессиональная композиция для рекламного баннера. ` +
      `No text, no letters, no words, no captions, no watermark, no logo.`;

    try {
      const { b64Image } = await this.generateRawImage(bgPrompt, aspectRatio, quality);
      const bgBuffer = Buffer.from(b64Image, 'base64');
      const bannerBuffer = await renderBannerOverlay(bgBuffer, { title, subtitle, cta, position, theme, accent });
      const imageUrl = await this.uploadAssetImage(bannerBuffer, 'png');

      await this.deductTokens(userId, tokenCost, 'image');
      const histLabel = `[banner] ${title || subtitle || cta} — ${scene}`.slice(0, 500);
      await this.saveGeneratedImage(userId, histLabel, imageUrl, tokenCost);

      return { images: [{ url: imageUrl }], tokensSpent: tokenCost };
    } catch (e: any) {
      if (e.response?.data) {
        this.logger.error(`Banner gen API error: ${JSON.stringify(e.response.data).slice(0, 500)}`);
      }
      throw new Error(e.message || 'Banner generation failed');
    }
  }

  /**
   * Resolve `/static/…` | `/webhook/chat-uploads/<id>` | absolute URL | data: URL → { b64, mime }.
   *
   * Ссылку выбирает человек (POST /imageedit и соседи) или модель (инструменты
   * чата, маркеры TG-бота), поэтому качаем через fetchMediaBytes: свой
   * /static/ и свой MinIO читаются напрямую, чужое — с защитой от SSRF
   * (внутренние адреса, редиректы туда, DNS rebinding). Раньше `/static/…`
   * склеивался в путь без проверки, и `/static/generated/../../…` читал любой
   * файл сервера.
   *
   * Загрузка пользователя (относительная или на нашем домене, с подписью или
   * без) читается из приватного бакета, а не по HTTP: только владельцем хода
   * (userId), только форматы Gemini (png, jpeg, webp, heic, heif), тот же
   * предел. Чужая, удалённая или не картинка — ошибка с причиной
   * (upload-image-source.ts). Сбой реестра или хранилища — «хранилище загрузок
   * не ответило (вид)»: текст S3 с ключом и именем файла в result.error, к
   * модели и в алерт поддержки не попадает.
   */
  private async fetchImageAsBase64(srcUrl: string, userId: string): Promise<{ b64: string; mime: string }> {
    if (srcUrl.startsWith('data:')) {
      const m = srcUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!m) throw new Error('Invalid data URL');
      return { mime: m[1], b64: m[2] };
    }

    const upload = await readChatUploadImage(this.chatUploads, {
      url: srcUrl, userId, maxBytes: IMAGE_SOURCE_MAX_BYTES, allowedMimes: GEMINI_SOURCE_IMAGE_MIMES,
    });
    if (upload) return upload;

    const media = await fetchMediaBytes(srcUrl, { maxBytes: IMAGE_SOURCE_MAX_BYTES, timeoutMs: 30000, allowHttp: true });
    const mime = (media.contentType || 'image/png').split(';')[0].trim();
    if (!mime.startsWith('image/')) throw new Error('URL did not return an image');
    return { b64: media.data.toString('base64'), mime };
  }

  /** Edit existing image using Nano Banana 2 (std) or Pro (hd). Same token cost as generate. */
  async editImage(userId: string, body: any): Promise<any> {
    const { prompt, sourceImageUrl, quality } = body;
    if (!prompt) throw new Error('Missing prompt');
    if (!sourceImageUrl) throw new Error('Missing sourceImageUrl');

    const apiKey = process.env.GOOGLE_AI_API_KEY;
    if (!apiKey) throw new Error('Google AI API key not configured');

    const tokenCost = imageTokens(quality);

    const balanceRes = await this.pg.query(
      'SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1',
      [userId],
    );
    const currentTokens = Number(balanceRes.rows[0]?.tokens || 0);
    if (currentTokens < tokenCost) throw insufficientTokens();

    const fs = require('fs');
    const path = require('path');
    const publicDir = path.join(process.cwd(), 'public', 'generated');
    if (!fs.existsSync(publicDir)) fs.mkdirSync(publicDir, { recursive: true });

    // Fetch source image
    const source = await this.fetchImageAsBase64(sourceImageUrl, userId);

    const geminiModel = quality === 'hd' ? 'gemini-3-pro-image-preview' : 'gemini-3.1-flash-image-preview';

    try {
      const { b64Image, mimeType: outMime } = await this.requestGeminiImage(
        geminiModel,
        [{ text: prompt }, { inlineData: { mimeType: source.mime, data: source.b64 } }],
        { responseModalities: ['IMAGE'] },
        300000,
      );

      const ext = outMime.includes('jpeg') ? 'jpg' : 'png';
      const imageUrl = await this.uploadAssetImage(Buffer.from(b64Image, 'base64'), ext);

      this.logger.log(`${geminiModel} edited image`);

      await this.deductTokens(userId, tokenCost, 'image');
      await this.saveGeneratedImage(userId, `[edit] ${prompt}`, imageUrl, tokenCost);

      return { images: [{ url: imageUrl }], tokensSpent: tokenCost };
    } catch (e: any) {
      if (e.response?.data) {
        this.logger.error(`Image edit API error: ${JSON.stringify(e.response.data).slice(0, 500)}`);
      }
      if (/timeout/i.test(e?.message || '') || e?.code === 'ECONNABORTED') {
        throw new Error('Google не успел обработать картинку за 5 минут. Попробуйте повторить — обычно помогает.');
      }
      throw new Error(e.message || 'Image edit failed');
    }
  }

  /** Upscale / enhance existing image to 4K via Nano Banana Pro. Always HD (10k tokens). */
  async upscaleImage(userId: string, body: any): Promise<any> {
    const { sourceImageUrl } = body;
    if (!sourceImageUrl) throw new Error('Missing sourceImageUrl');

    const tokenCost = IMAGE_TOKENS_HD; // upscale всегда через Pro model → hd pricing
    const prompt = 'Enhance this image to 4K resolution. Sharpen fine details, improve texture clarity, reduce noise and compression artifacts. Preserve composition, colors, subject, lighting and style identically — do not add, remove, or change any content. Output only the upscaled image.';

    // Delegate to editImage-style call but force hd/Pro
    return this.editImage(userId, { prompt, sourceImageUrl, quality: 'hd' });
  }

  /** Compose a new image from 2-3 source images + prompt using Nano Banana 2 (std) / Pro (hd). */
  async composeImage(userId: string, body: any): Promise<any> {
    const { prompt, sourceImageUrls, quality } = body;
    if (!prompt) throw new Error('Missing prompt');
    if (!Array.isArray(sourceImageUrls) || sourceImageUrls.length < 2) {
      throw new Error('compose_image requires at least 2 sourceImageUrls');
    }
    if (sourceImageUrls.length > 3) {
      throw new Error('compose_image supports at most 3 sourceImageUrls');
    }

    const apiKey = process.env.GOOGLE_AI_API_KEY;
    if (!apiKey) throw new Error('Google AI API key not configured');

    const tokenCost = imageTokens(quality);

    const balanceRes = await this.pg.query(
      'SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1',
      [userId],
    );
    const currentTokens = Number(balanceRes.rows[0]?.tokens || 0);
    if (currentTokens < tokenCost) throw insufficientTokens();

    const fs = require('fs');
    const path = require('path');
    const publicDir = path.join(process.cwd(), 'public', 'generated');
    if (!fs.existsSync(publicDir)) fs.mkdirSync(publicDir, { recursive: true });

    // Fetch all source images in parallel
    const sources = await Promise.all(sourceImageUrls.map((u: string) => this.fetchImageAsBase64(u, userId)));

    const geminiModel = quality === 'hd' ? 'gemini-3-pro-image-preview' : 'gemini-3.1-flash-image-preview';

    try {
      const parts: any[] = [{ text: prompt }];
      for (const s of sources) parts.push({ inlineData: { mimeType: s.mime, data: s.b64 } });

      const { b64Image, mimeType: outMime } = await this.requestGeminiImage(
        geminiModel, parts, { responseModalities: ['IMAGE'] }, 300000,
      );

      const ext = outMime.includes('jpeg') ? 'jpg' : 'png';
      const imageUrl = await this.uploadAssetImage(Buffer.from(b64Image, 'base64'), ext);

      this.logger.log(`${geminiModel} composed image from ${sources.length} sources`);

      await this.deductTokens(userId, tokenCost, 'image');
      await this.saveGeneratedImage(userId, `[compose ${sources.length}] ${prompt}`, imageUrl, tokenCost);

      return { images: [{ url: imageUrl }], tokensSpent: tokenCost };
    } catch (e: any) {
      if (e.response?.data) {
        this.logger.error(`Image compose API error: ${JSON.stringify(e.response.data).slice(0, 500)}`);
      }
      if (/timeout/i.test(e?.message || '') || e?.code === 'ECONNABORTED') {
        throw new Error('Google не успел обработать картинки за 5 минут. Попробуйте повторить — обычно помогает.');
      }
      throw new Error(e.message || 'Image compose failed');
    }
  }

  /** 1536-dim embedding для поиска по gloss-индексам (совпадает с embed-glosses.mjs). */
  private async getGlossQueryEmbedding(query: string): Promise<number[] | null> {
    const key = process.env.OPENAI_API_KEY;
    if (!key) return null;
    try {
      const axios = require('axios');
      const res = await axios.post(
        'https://api.openai.com/v1/embeddings',
        { model: 'text-embedding-3-small', input: query },
        { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, timeout: 15000 },
      );
      return res.data?.data?.[0]?.embedding || null;
    } catch (e: any) {
      this.logger.error(`getGlossQueryEmbedding error: ${e.message}`);
      return null;
    }
  }

  private async searchProfiles(query: string, excludePhone: string): Promise<any[]> {
    const session = (this.neo4j as any).getSession();
    if (!session) return [];
    try {
      const candidatePhones = await listSearchCandidateIds(this.pg, excludePhone);
      if (candidatePhones.size === 0) return [];

      const queryEmbedding = await this.getGlossQueryEmbedding(query);
      if (!queryEmbedding) {
        this.logger.warn('No query embedding — skipping semantic search');
        return [];
      }

      // Per-category vector search, aggregate by profile.
      // Weights reflect relative importance for "mate search":
      //   Value/Desire самые важные (то, к чему человек стремится и во что верит);
      //   Interest/Intent средние; Belief/Skill — как поддерживающие сигналы.
      const cypher = `
        WITH $embedding AS emb
        CALL {
          WITH emb
          MATCH (p:Profile)-[:HAS_VALUE]->(node:Value)
          WHERE p.phone IN $candidatePhones AND node.embedding IS NOT NULL
            AND size(node.embedding) = 1536
          WITH p, node, vector.similarity.cosine(node.embedding, emb) AS score
          ORDER BY score DESC
          LIMIT 20
          RETURN p, node, score, 'Value' AS category, 3.0 AS weight
          UNION
          WITH emb
          MATCH (p:Profile)-[:HAS_DESIRE]->(node:Desire)
          WHERE p.phone IN $candidatePhones AND node.embedding IS NOT NULL
            AND size(node.embedding) = 1536
          WITH p, node, vector.similarity.cosine(node.embedding, emb) AS score
          ORDER BY score DESC
          LIMIT 20
          RETURN p, node, score, 'Desire' AS category, 2.5 AS weight
          UNION
          WITH emb
          MATCH (p:Profile)-[:HAS_INTEREST]->(node:Interest)
          WHERE p.phone IN $candidatePhones AND node.embedding IS NOT NULL
            AND size(node.embedding) = 1536
          WITH p, node, vector.similarity.cosine(node.embedding, emb) AS score
          ORDER BY score DESC
          LIMIT 20
          RETURN p, node, score, 'Interest' AS category, 2.0 AS weight
          UNION
          WITH emb
          MATCH (p:Profile)-[:HAS_INTENT]->(node:Intent)
          WHERE p.phone IN $candidatePhones AND node.embedding IS NOT NULL
            AND size(node.embedding) = 1536
          WITH p, node, vector.similarity.cosine(node.embedding, emb) AS score
          ORDER BY score DESC
          LIMIT 20
          RETURN p, node, score, 'Intent' AS category, 2.0 AS weight
          UNION
          WITH emb
          MATCH (p:Profile)-[:HAS_BELIEF]->(node:Belief)
          WHERE p.phone IN $candidatePhones AND node.embedding IS NOT NULL
            AND size(node.embedding) = 1536
          WITH p, node, vector.similarity.cosine(node.embedding, emb) AS score
          ORDER BY score DESC
          LIMIT 20
          RETURN p, node, score, 'Belief' AS category, 1.2 AS weight
          UNION
          WITH emb
          MATCH (p:Profile)-[:HAS_SKILL]->(node:Skill)
          WHERE p.phone IN $candidatePhones AND node.embedding IS NOT NULL
            AND size(node.embedding) = 1536
          WITH p, node, vector.similarity.cosine(node.embedding, emb) AS score
          ORDER BY score DESC
          LIMIT 20
          RETURN p, node, score, 'Skill' AS category, 1.0 AS weight
        }
        WITH p, collect({category: category, name: node.name, gloss: node.gloss, score: score, weight: weight}) AS matches
        WITH p, matches,
             reduce(s = 0.0, m IN matches | s + m.score * m.weight) AS totalScore
        ORDER BY totalScore DESC
        LIMIT 10
        RETURN p.phone AS phone, COALESCE(p.name, '') AS name, matches, totalScore
      `;

      const result = await session.run(cypher, {
        embedding: queryEmbedding,
        exclude: excludePhone,
        candidatePhones: Array.from(candidatePhones),
      });
      return result.records.map((r: any) => {
        const matches = r.get('matches').map((m: any) => ({
          category: m.category,
          name: m.name,
          gloss: m.gloss,
          score: typeof m.score === 'number' ? m.score : (m.score.toNumber?.() ?? 0),
        })).sort((a: any, b: any) => b.score - a.score);
        const totalScore = typeof r.get('totalScore') === 'number' ? r.get('totalScore') : r.get('totalScore').toNumber?.() ?? 0;
        return {
          phone: r.get('phone'),
          name: r.get('name'),
          totalScore,
          matches,
        };
      });
    } catch (e) {
      this.logger.error(`searchProfiles error: ${e.message}`);
      return [];
    } finally {
      await session.close();
    }
  }

  /**
   * Ответ модели по кусочкам (text_delta). Единственный вызов SDK в сервисе:
   * его делят поиск (выбор карточек и проза) и совместимость.
   */
  private async *llmText(systemPrompt: string, userMessage: string): AsyncGenerator<string> {
    for await (const event of query({
      // Безопасность: (1) обезвреживаем @-упоминания в НЕДОВЕРЕННОМ тексте
      // (поисковый запрос/данные профилей) — иначе `@/…/.env` инлайнится в
      // промпт мимо tools; (2) промпт НЕ должен начинаться с пользовательского
      // текста — ведущий `/` мог бы уйти как slash-команда, поэтому первой
      // строкой ставим фиксированную метку.
      prompt: `Запрос пользователя:\n${neutralizeAtMentions(userMessage)}`,
      options: {
        model: 'claude-haiku-4-5',
        systemPrompt: neutralizeAtMentions(systemPrompt),
        // Безопасность (25.09.2026): здесь нужен чистый текстовый вывод, тулы
        // не используются вовсе. Раньше стоял bypassPermissions без указания
        // tools — при таком сочетании SDK отдаёт модели ПОЛНЫЙ набор Claude
        // Code (Bash, Read, Write, WebFetch…), и userMessage (поисковый
        // запрос/данные для сравнения профилей) мог заставить её прочитать
        // ~/spirits_back/.env: процесс API идёт под пользователем, владеющим
        // этим файлом. `tools: []` убирает встроенные тулы целиком (проверено
        // пробой: INIT_TOOLS []), после чего bypassPermissions разрешать
        // нечего. cwd тоже уводим в нейтральный tmp — не в каталог бэкенда с
        // .env и его 40KB CLAUDE.md.
        tools: [],
        cwd: os.tmpdir(),
        permissionMode: 'bypassPermissions',
        settingSources: [],
        includePartialMessages: true,
      } as any,
    })) {
      if (event.type === 'stream_event') {
        const inner = (event as any).event;
        if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta'
            && typeof inner.delta.text === 'string') {
          // Снимаем U+2060 на выходе: joiner из входной нейтрализации не должен
          // доехать до пользователя (одиночный кодепоинт не рвётся на границе
          // дельт — SDK отдаёт уже декодированные строки).
          yield stripWordJoiner(inner.delta.text);
        }
      }
    }
  }

  /** Ответ модели целиком — для выбора карточек поиска, пользователю он не показывается. */
  private async completeLLM(systemPrompt: string, userMessage: string): Promise<string> {
    let answer = '';
    for await (const text of this.llmText(systemPrompt, userMessage)) answer += text;
    return answer;
  }

  /** Ответ модели в поток по мере генерации, item-событиями. Поток не закрывает, ошибку пробрасывает. */
  private async pipeLLM(systemPrompt: string, userMessage: string, res: Response): Promise<void> {
    for await (const text of this.llmText(systemPrompt, userMessage)) {
      res.write(JSON.stringify({ type: 'item', content: text }) + '\n');
    }
  }

  private async streamLLM(systemPrompt: string, userMessage: string, res: Response): Promise<void> {
    try {
      await this.pipeLLM(systemPrompt, userMessage, res);
    } catch (e: any) {
      this.logger.error(`LLM error: ${e.message}`);
      res.write(JSON.stringify({ type: 'item', content: 'Ошибка при обработке запроса.' }) + '\n');
    }
    res.end();
  }
}
