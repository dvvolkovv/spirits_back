import { createHash } from 'crypto';
import type {
  DeletionErrorKind,
  DeletionJobSpec,
  DeletionResourceType,
  DeletionSkip,
  DeletionSkipReason,
} from './account-deletion.types';

export const ACCOUNT_DELETION_RETENTION_DAYS = 30;
export const ACCOUNT_DELETION_RETENTION_MS =
  ACCOUNT_DELETION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const ACCOUNT_DELETION_WORKER_DEFAULT_ENABLED = true;

const DELETION_RESOURCE_TYPE_LIST = [
  'account.core.immediate',
  'account.core.purge',
  'routine.stop',
  'routine.purge',
  'push.purge',
  'telegram.stop',
  'telegram.purge',
  'custom-agent.purge',
  'product.stop',
  'product.purge',
  'calendar.stop',
  'calendar.purge',
  'calendar.external',
  'integration.apple.stop',
  'integration.zoom.stop',
  'integration.talerid.stop',
  'voice.stop',
  'voice.purge',
  'voice-document.purge',
  'chat-file.purge',
  'chat-upload.purge',
  'image.purge',
  'video-job.purge',
  'video-upload.purge',
  'video.provider',
  'speech.purge',
  'listen.purge',
  'avatar.purge',
  'elevenlabs-voice.purge',
  'events.purge',
  'tasks.stop',
  'tasks.purge',
  'support.stop',
  'support.purge',
  'peer.stop',
  'peer.purge',
  'contacts.stop',
  'contacts.purge',
  'referral.stop',
  'referral.purge',
  'retention.stop',
  'profile-backup.purge',
  'devices.purge',
  'guest-carry.stop',
  'guest.purge',
  'auth-verification.stop',
  'legacy-auth.purge',
  'legacy-smm.stop',
  'legacy-smm.purge',
  'vk-ads.stop',
  'vk-ads.purge',
] as const satisfies readonly DeletionResourceType[];
export const DELETION_RESOURCE_TYPES: ReadonlySet<DeletionResourceType> =
  new Set(DELETION_RESOURCE_TYPE_LIST);
/**
 * Skip-only типы (T22.6): discoverer'ы эмитируют по ним только skips
 * (video — 'unsupported_external', calendar — 'owner_unverifiable'), а
 * safeDeletionJobSnapshot отклоняет JOB'ы этих типов ('unsafe_resource_type')
 * — задача никогда не создаётся и исполнитель для неё недостижим. Поэтому
 * registry.assertReady() не требует для них адаптер; экспорт — для реестра.
 */
export const SKIP_ONLY_RESOURCE_TYPES: ReadonlySet<DeletionResourceType> =
  new Set(['calendar.external', 'video.provider']);

const FORBIDDEN_PAYLOAD_KEYS = new Set([
  'text',
  'content',
  'prompt',
  'message',
  'note',
  'notes',
  'description',
  'body',
  'comment',
  'caption',
  'title',
  'subject',
  'summary',
  'email',
  'phone',
  'cookie',
  'jwt',
  'code',
  'session',
  'token',
  'secret',
  'secretenc',
  'password',
  'userid',
  'ownerid',
  'internalid',
  'composedplan',
  'foundfile',
  'credentials',
  'credential',
  'credentialsurl',
  'credentialurl',
  'accesstoken',
  'refreshtoken',
  'clientsecret',
]);
const TECHNICAL_PAYLOAD_KEYS = new Set([
  'nested',
  'file',
  'document',
  'payload',
  'items',
  'host',
  'slug',
  'bucket',
  'status',
  'reason',
  'attempt',
  'attempts',
  'provider',
  'kind',
  'scope',
  'dryrun',
  'deleteold',
  'timeoutms',
  'maxattempts',
  'retentiondays',
  'gracems',
  'hash',
  'contenttype',
  'path',
  'paths',
  'url',
  'urls',
  'key',
  'keys',
  'id',
  'ids',
]);
const TEXT_LIKE_KEY_PARTS = [
  'text',
  'note',
  'message',
  'comment',
  'caption',
  'description',
  'body',
  'title',
  'subject',
  'summary',
];
const TECHNICAL_KEY_FAMILIES = new Set([
  'filekey',
  'objectkey',
  's3key',
  'miniokey',
  'storagekey',
  'resourcekey',
  'documentkey',
  'voicekey',
  'mediakey',
  'cachekey',
  'dedupekey',
  'idempotencykey',
  'jobkey',
  'requestkey',
  'locatorkey',
  'hashkey',
]);
const FORBIDDEN_QUERY_PARTS = new Set([
  'token',
  'sig',
  'signature',
  'key',
  'secret',
  'password',
  'credential',
  'credentials',
  'auth',
  'authorization',
  'jwt',
  'code',
  'session',
]);
const FORBIDDEN_QUERY_KEYS = new Set([
  'token',
  'sig',
  'signature',
  'key',
  'secret',
  'password',
  'credential',
  'credentials',
  'auth',
  'authorization',
  'oauth',
  'apikey',
  'accesstoken',
  'xamzcredential',
  'xamzsignature',
  'jwt',
  'code',
  'session',
  'sessionid',
]);
const URL_WITH_USERINFO = /(?:[a-z][a-z0-9+.-]*:)?\/\/[^/\s?#]*@/i;
const RESOURCE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DELETION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DELETION_ERROR_KINDS = new Set<DeletionErrorKind>([
  'timeout',
  'external_5xx',
  'external_4xx',
  'not_found',
  'permission',
  'rate_limited',
  'db',
  'external_unknown',
  'owner_unverifiable',
  'unsupported_external',
  'cancelled',
]);
const DELETION_SKIP_REASONS = new Set<DeletionSkipReason>([
  'owner_unverifiable',
  'unsupported_external',
  'external_note_id_unavailable',
]);

function keyParts(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function unsafePayloadKey(key: string): boolean {
  const parts = keyParts(key);
  const normalized = parts.join('');
  if (FORBIDDEN_PAYLOAD_KEYS.has(normalized)) return true;
  if (['userid', 'ownerid', 'internalid'].some((part) => normalized.includes(part))) {
    return true;
  }
  if (['token', 'secret', 'password', 'credential', 'authorization', 'jwt', 'cookie',
    'email', 'phone', 'session', 'code', 'accesskey', 'encryptionkey', 'decryptionkey',
    'signingkey', 'masterkey'].some((part) => normalized.includes(part))) {
    return true;
  }
  if (/^auth(?:entication|orization|token|key|secret|code|credential|signature|sig)/
    .test(normalized)) return true;
  if (!normalized.endsWith('id')
    && TEXT_LIKE_KEY_PARTS.some((part) => normalized.includes(part))) return true;
  if (normalized.includes('apikey') || normalized.includes('privatekey')) return true;
  if (TECHNICAL_PAYLOAD_KEYS.has(normalized)) return false;
  if (normalized.endsWith('id') || normalized.endsWith('ids')) return false;
  if (TECHNICAL_KEY_FAMILIES.has(normalized)) return false;
  if (normalized.endsWith('s') && TECHNICAL_KEY_FAMILIES.has(normalized.slice(0, -1))) {
    return false;
  }
  if (normalized.endsWith('url') || normalized.endsWith('urls')) return false;
  if (normalized.endsWith('path') || normalized.endsWith('paths')) return false;
  if (normalized.endsWith('kind')) return false;
  return true;
}

function unsafeQueryKey(key: string): boolean {
  const parts = keyParts(key);
  const normalized = parts.join('');
  if (FORBIDDEN_QUERY_KEYS.has(normalized)) return true;
  if (parts.some((part) => FORBIDDEN_QUERY_PARTS.has(part))) return true;
  if (['token', 'secret', 'password', 'credential', 'signature', 'apikey', 'privatekey',
    'jwt', 'session', 'code'].some((part) => normalized.includes(part))) return true;
  return /^auth(?:entication|orization|token|key|secret|code|credential|signature|sig)/
    .test(normalized);
}

function unsafeUrl(url: URL, userId: string, depth: number): boolean {
  if (url.username || url.password) return true;
  const params = [
    ...url.searchParams.entries(),
    ...new URLSearchParams(url.hash.slice(1)).entries(),
  ];
  for (const [key, value] of params) {
    if (unsafeQueryKey(key)) return true;
    if (unsafePayloadString(value, userId, depth + 1)) return true;
  }
  return false;
}

function unsafePayloadString(value: string, userId: string, depth = 0): boolean {
  if (depth > 6) return true;
  let variant = value;
  for (let pass = 0; pass <= 5; pass += 1) {
    if (variant === userId || (userId.length >= 6 && variant.includes(userId))) return true;
    if (URL_WITH_USERINFO.test(variant)) return true;
    try {
      if (unsafeUrl(new URL(variant), userId, depth)) return true;
    } catch {
      // Проверяем встроенные URL ниже.
    }
    const normalized = variant.replace(/[\t\r\n]/g, '');
    const candidates = normalized.match(/(?:[a-z][a-z0-9+.-]*:[^\s]+|\/\/[^\s]+)/gi) ?? [];
    for (const candidate of candidates) {
      try {
        const url = candidate.startsWith('//')
          ? new URL(candidate, 'https://deletion.invalid')
          : new URL(candidate);
        if (unsafeUrl(url, userId, depth)) return true;
      } catch {
        return true;
      }
    }
    if (pass === 5) {
      try {
        if (decodeURIComponent(variant) !== variant) return true;
      } catch {
        return true;
      }
      break;
    }
    try {
      const decoded = decodeURIComponent(variant);
      if (decoded === variant) break;
      variant = decoded;
    } catch {
      return true;
    }
  }
  return false;
}

function assertSafeResourceType(resourceType: unknown): asserts resourceType is DeletionResourceType {
  if (typeof resourceType !== 'string'
    || !DELETION_RESOURCE_TYPES.has(resourceType as DeletionResourceType)) {
    throw new Error('unsafe_resource_type');
  }
}

function unsafeResourceKeyFormat(resourceKey: unknown): boolean {
  return typeof resourceKey !== 'string'
    || resourceKey.trim() !== resourceKey
    || !RESOURCE_KEY_RE.test(resourceKey);
}

function isBinaryValue(value: unknown): boolean {
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return true;
  }
  return (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (typeof Blob !== 'undefined' && value instanceof Blob);
}

type PlainJsonValue = null | boolean | number | string | PlainJsonValue[] | {
  [key: string]: PlainJsonValue;
};
const OMIT_JSON_VALUE = Symbol('omit_json_value');
type SanitizedJsonValue = PlainJsonValue | typeof OMIT_JSON_VALUE;

function assertPlainPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('unsafe_payload');
  }
  const prototype = Object.getPrototypeOf(payload);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('unsafe_payload');
}

function sanitizeJsonValue(
  value: unknown,
  userId: string,
  stack: WeakSet<object>,
  key: string,
): SanitizedJsonValue {
  if (isBinaryValue(value) || typeof value === 'bigint') throw new Error('unsafe_payload');
  if (value === null) return null;
  if (typeof value === 'string') {
    if (unsafePayloadString(value, userId)) throw new Error('unsafe_payload');
    return value;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (String(value) === userId) throw new Error('unsafe_payload');
    return value;
  }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    return OMIT_JSON_VALUE;
  }
  if (value instanceof URL) return sanitizeJsonValue(value.href, userId, stack, key);

  const objectValue = value as Record<string, unknown>;
  if (stack.has(objectValue)) throw new Error('unsafe_payload');
  stack.add(objectValue);
  try {
    const toJSON = objectValue.toJSON;
    if (typeof toJSON === 'function') {
      return sanitizeJsonValue(toJSON.call(objectValue, key), userId, stack, key);
    }
    if (Array.isArray(objectValue)) {
      return objectValue.map((item) => {
        const sanitized = sanitizeJsonValue(item, userId, stack, key);
        return sanitized === OMIT_JSON_VALUE ? null : sanitized;
      });
    }
    const result: Record<string, PlainJsonValue> = Object.create(null);
    for (const property of Object.keys(objectValue)) {
      if (property === userId
        || (userId.length >= 6 && property.includes(userId))) {
        throw new Error('unsafe_payload');
      }
      if (unsafePayloadKey(property)) throw new Error('unsafe_payload');
      const sanitized = sanitizeJsonValue(objectValue[property], userId, stack, property);
      if (sanitized !== OMIT_JSON_VALUE) result[property] = sanitized;
    }
    return result;
  } finally {
    stack.delete(objectValue);
  }
}

export function deletionPayloadJson(payload: unknown, userId: string): string {
  try {
    assertPlainPayload(payload);
    const sanitized = sanitizeJsonValue(payload, userId, new WeakSet(), '');
    if (sanitized === OMIT_JSON_VALUE || sanitized === null
      || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
      throw new Error('unsafe_payload');
    }
    const serialized = JSON.stringify(sanitized);
    if (typeof serialized !== 'string' || !serialized.startsWith('{')) {
      throw new Error('unsafe_payload');
    }
    return serialized;
  } catch {
    throw new Error('unsafe_payload');
  }
}

export class DeletionCancelledError extends Error {
  readonly kind = 'cancelled' as const;

  constructor() {
    super('cancelled');
  }
}

export class DeletionRetryError extends Error {
  constructor(public readonly kind: DeletionErrorKind) {
    super(kind);
  }
}

/**
 * T17D-M1: потолок ожидания Redis в стоп-адаптерах удаления (guest-carry.stop,
 * auth-verification.stop — deleteByPrefix). ioredis создан без commandTimeout:
 * на полуживом TCP SCAN не завершается никогда, тик держит advisory lock — весь
 * конвейер удаления и синхронный DELETE стоят до рестарта. 10 с — на порядки
 * выше полного SCAN прода (8 мс). Чем ограничено сверху:
 * (а) синхронный DELETE /webhook/profile и stopOnly при merge проходят ОБА
 *     Redis-стопа подряд (runner.runImmediateStops): худший случай 2×10 с плюс
 *     остальные стопы должен с запасом уложиться в 60 с nginx — иначе клиент
 *     получит 504 вместо честного 503 «повторите позже»;
 * (б) таймаут много меньше lease задачи (5 мин, account-deletion.jobs.ts,
 *     claimNext). Heartbeat раннера (30 с) не ограничение: при более долгом
 *     ожидании он лишь продлит lease, это безвредно.
 */
export const ACCOUNT_DELETION_REDIS_TIMEOUT_MS = 10_000;

/**
 * T17D-M1: обещание с потолком ожидания для внешней операции удаления. По
 * истечении ms — DeletionRetryError('timeout') (вид несёт поле kind, текст не
 * разбирается), исход до срока — как есть. Сама операция не отменяется:
 * брошенный SCAN/UNLINK может доработать позже. Ключи адресованы userId, поэтому
 * поздний UNLINK после реактивации аккаунта (Task 20) теоретически возможен;
 * ущерб — потеря carry-пересказа пробы или дедуп-флага отправленного письма.
 * Удаление идемпотентно: следующий retry повторит deleteByPrefix целиком.
 * Зачем потолок и почему 10 с — см. ACCOUNT_DELETION_REDIS_TIMEOUT_MS. Копия
 * приёма common/with-timeout.ts: тот реджектит обычным Error и общий с
 * guest-trial/chat, поэтому не меняется.
 */
export function withDeletionTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeletionRetryError('timeout')), ms);
    // Сторожевой таймер не должен сам по себе держать event loop живым.
    timer.unref?.();
    p.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export function retryDelayMs(attempts: number): number {
  return Math.min(21_600_000, 60_000 * 2 ** Math.max(attempts - 1, 0));
}

export function deletionResourceHash(bucket: string, key: string): string {
  return createHash('sha256')
    .update(`${bucket}${String.fromCharCode(0)}${key}`)
    .digest('hex');
}

export interface SafeDeletionJobSnapshot {
  readonly resourceType: DeletionResourceType;
  readonly resourceKey: string;
  readonly phase: DeletionJobSpec['phase'];
  readonly payloadJson: string;
}

export function safeDeletionJobSnapshot(
  job: DeletionJobSpec,
  userId: string,
): SafeDeletionJobSnapshot {
  const snapshot = Object.freeze({
    resourceType: job.resourceType,
    resourceKey: job.resourceKey,
    phase: job.phase,
    payload: job.payload,
  });
  assertSafeResourceType(snapshot.resourceType);
  if (SKIP_ONLY_RESOURCE_TYPES.has(snapshot.resourceType)) {
    throw new Error('unsafe_resource_type');
  }
  const expectedPhase = snapshot.resourceType === 'account.core.immediate'
    || snapshot.resourceType.endsWith('.stop') ? 'immediate' : 'purge';
  if (snapshot.phase !== expectedPhase) throw new Error('unsafe_phase');
  const payloadJson = deletionPayloadJson(snapshot.payload, userId);
  if (typeof snapshot.resourceKey === 'string'
    && (snapshot.resourceKey === userId
      || (userId.length >= 6 && snapshot.resourceKey.includes(userId)))) {
    throw new Error('unsafe_payload');
  }
  if (unsafeResourceKeyFormat(snapshot.resourceKey)) {
    throw new Error('unsafe_resource_key');
  }
  return Object.freeze({
    resourceType: snapshot.resourceType,
    resourceKey: snapshot.resourceKey,
    phase: snapshot.phase,
    payloadJson,
  });
}

export function safeJobPayloadJson(job: DeletionJobSpec, userId: string): string {
  return safeDeletionJobSnapshot(job, userId).payloadJson;
}

export function assertSafeJobSpec(job: DeletionJobSpec, userId: string): void {
  safeDeletionJobSnapshot(job, userId);
}

export function assertSafeSkip(skip: DeletionSkip): void {
  assertSafeResourceType(skip.resourceType);
  if (!DELETION_SKIP_REASONS.has(skip.reason)) throw new Error('unsafe_skip_reason');
}

const WORKER_FLAG_OFF = new Set(['false', '0', 'off', 'no']);
const WORKER_FLAG_ON = new Set(['true', '1', 'on', 'yes']);

type WorkerFlagState = 'default' | 'on' | 'off' | 'unrecognized';

function workerFlagState(env: NodeJS.ProcessEnv): WorkerFlagState {
  const raw = env.ACCOUNT_DELETION_WORKER_ENABLED;
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === '') return 'default';
  if (WORKER_FLAG_OFF.has(value)) return 'off';
  if (WORKER_FLAG_ON.has(value)) return 'on';
  return 'unrecognized';
}

/**
 * Аварийный выключатель часового тика (Gate D: по умолчанию включён).
 * Значение сравнивается после trim().toLowerCase(): false/0/off/no — выкл,
 * true/1/on/yes — вкл; нет переменной, пусто или одни пробелы —
 * ACCOUNT_DELETION_WORKER_DEFAULT_ENABLED. Любое другое непустое значение
 * (опечатка «fasle», «disabled», «выкл») — ВЫКЛ: аварийному выключателю
 * безопаснее ошибиться в сторону «выкл»; координатор пишет об этом warn.
 */
export function accountDeletionWorkerEnabled(env: NodeJS.ProcessEnv): boolean {
  const state = workerFlagState(env);
  if (state === 'default') return ACCOUNT_DELETION_WORKER_DEFAULT_ENABLED;
  return state === 'on';
}

/** Непустое значение выключателя, не входящее ни в «вкл», ни в «выкл». */
export function accountDeletionWorkerFlagUnrecognized(env: NodeJS.ProcessEnv): boolean {
  return workerFlagState(env) === 'unrecognized';
}

/** Сводка одного тика координатора: только счётчики, без идентификаторов. */
export interface DeletionTickTotals {
  /** Аккаунтов, взятых тиком (dueAccounts). */
  accounts: number;
  /** Аккаунтов, обработка которых бросила (planner/persist/runner). */
  errors: number;
  /** Исходы задач раннера за тик. failed уйдёт на повтор по backoff. */
  done: number;
  failed: number;
  cancelled: number;
  /** Строка изменилась под раннером (lease/attempts/статус): исход не записан. */
  stale: number;
}

const WORKER_LOG_PREFIX = 'очистка удалённых аккаунтов';
const WORKER_ENV_SHOWN_MAX = 32;

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Строка журнала после тика, взявшего lock. Никогда не бросает (зовётся из
 * finally рядом со снятием lock) и печатает только перечисленные счётчики:
 * посторонние поля входа в строку не попадают.
 */
export function safeDeletionTickMessage(totals: DeletionTickTotals & { durationMs: number }): string {
  const ms = typeof totals.durationMs === 'number' && Number.isFinite(totals.durationMs)
    && totals.durationMs >= 0 ? Math.round(totals.durationMs) : 0;
  return `${WORKER_LOG_PREFIX}: тик accounts=${safeCount(totals.accounts)}`
    + ` errors=${safeCount(totals.errors)} done=${safeCount(totals.done)}`
    + ` failed=${safeCount(totals.failed)} cancelled=${safeCount(totals.cancelled)}`
    + ` stale=${safeCount(totals.stale)} ms=${ms}`;
}

const WORKER_FLAG_UNRECOGNIZED_NOTE =
  'не распознан — считается выключением; вкл: true/1/on/yes, выкл: false/0/off/no';

function shownWorkerEnv(env: NodeJS.ProcessEnv): string {
  const raw = env.ACCOUNT_DELETION_WORKER_ENABLED;
  return typeof raw === 'string'
    ? JSON.stringify(raw.slice(0, WORKER_ENV_SHOWN_MAX))
    : 'не задан';
}

/**
 * Строка журнала при старте процесса: состояние выключателя и значение ТОЛЬКО
 * ACCOUNT_DELETION_WORKER_ENABLED (обрезанное до 32 символов). Для
 * нераспознанного значения — пометка; координатор пишет её в warn.
 */
export function accountDeletionWorkerStateMessage(env: NodeJS.ProcessEnv): string {
  const state = accountDeletionWorkerEnabled(env) ? 'включена' : 'выключена';
  const note = accountDeletionWorkerFlagUnrecognized(env) ? ` ${WORKER_FLAG_UNRECOGNIZED_NOTE}` : '';
  return `${WORKER_LOG_PREFIX}: ${state} (env=${shownWorkerEnv(env)}${note})`;
}

/**
 * warn на каждом тике, пропущенном из-за нераспознанного значения: опечатка в
 * .env не должна гасить очистку молча (явное false/0/off/no — молчит).
 */
export function accountDeletionWorkerSkippedTickMessage(env: NodeJS.ProcessEnv): string {
  return `${WORKER_LOG_PREFIX}: тик пропущен (env=${shownWorkerEnv(env)} ${WORKER_FLAG_UNRECOGNIZED_NOTE})`;
}

interface SafeDeletionLogFields {
  deletionId: string;
  resourceType: DeletionResourceType;
  resourceKey: string;
  attempts: number;
  userId: string;
}

/** Технические поля журнала после проверки — общая часть safe-форм. */
function safeDeletionLogFields(input: SafeDeletionLogFields): string {
  assertSafeResourceType(input.resourceType);
  if (typeof input.userId !== 'string' || input.userId.trim().length === 0) {
    throw new Error('unsafe_user_id');
  }
  if (typeof input.deletionId !== 'string'
    || input.deletionId.length !== 36 || !DELETION_ID_RE.test(input.deletionId)) {
    throw new Error('unsafe_deletion_id');
  }
  if (unsafeResourceKeyFormat(input.resourceKey)
    || input.resourceKey === input.userId
    || (typeof input.userId === 'string' && input.userId.length >= 6
      && input.resourceKey.includes(input.userId))) {
    throw new Error('unsafe_resource_key');
  }
  if (!Number.isFinite(input.attempts) || !Number.isInteger(input.attempts) || input.attempts < 0) {
    throw new Error('unsafe_attempts');
  }
  return `deletion=${input.deletionId} type=${input.resourceType} key=${input.resourceKey} attempt=${input.attempts}`;
}

export function safeDeletionMessage(input: SafeDeletionLogFields & {
  kind: DeletionErrorKind;
}): string {
  const fields = safeDeletionLogFields(input);
  if (!DELETION_ERROR_KINDS.has(input.kind)) throw new Error('unsafe_kind');
  return `${fields} kind=${input.kind}`;
}

const SKIP_COUNT_NAME_RE = /^[a-z][a-z_]{0,31}$/;

/**
 * K4c — safe-форма УСПЕШНОГО пропуска: адаптер сознательно оставил объекты,
 * не принадлежащие задаче (не сбой и не retry). Отличима от строк сбоя
 * раннера: префикс `skipped` и без `kind=`, по которому оператор ищет
 * ошибки. Технические поля проверяются так же, как в safeDeletionMessage
 * (без userId); счётчики — только имена [a-z_] и целые ≥ 0, хотя бы один.
 */
export function safeDeletionSkipMessage(input: SafeDeletionLogFields & {
  counts: Readonly<Record<string, number>>;
}): string {
  const fields = safeDeletionLogFields(input);
  const counts = input.counts && typeof input.counts === 'object'
    ? Object.entries(input.counts)
    : [];
  if (counts.length === 0) throw new Error('unsafe_count');
  const parts = counts.map(([name, value]) => {
    if (!SKIP_COUNT_NAME_RE.test(name) || typeof value !== 'number'
      || !Number.isInteger(value) || value < 0) {
      throw new Error('unsafe_count');
    }
    return `${name}=${value}`;
  });
  return `skipped ${fields} ${parts.join(' ')}`;
}

export function deletionErrorKind(error: any): DeletionErrorKind {
  const status = error?.response?.status ?? error?.$metadata?.httpStatusCode ?? 0;
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'permission';
  if (status >= 500) return 'external_5xx';
  if (status >= 400) return 'external_4xx';
  if (typeof error?.kind === 'string' && DELETION_ERROR_KINDS.has(error.kind)) {
    return error.kind;
  }
  if (error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError') return 'timeout';
  if (['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) return 'permission';
  if (error?.code === 'ENOENT') return 'not_found';
  if (typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) return 'db';
  return 'external_unknown';
}
