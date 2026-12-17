import { createHash } from 'crypto';
import {
  ACCOUNT_DELETION_REDIS_TIMEOUT_MS,
  ACCOUNT_DELETION_RETENTION_DAYS,
  ACCOUNT_DELETION_RETENTION_MS,
  ACCOUNT_DELETION_WORKER_DEFAULT_ENABLED,
  DELETION_RESOURCE_TYPES,
  DeletionCancelledError,
  DeletionRetryError,
  accountDeletionWorkerEnabled,
  assertSafeJobSpec,
  assertSafeSkip,
  deletionErrorKind,
  deletionPayloadJson,
  deletionResourceHash,
  retryDelayMs,
  safeDeletionMessage,
  accountDeletionWorkerFlagUnrecognized,
  accountDeletionWorkerSkippedTickMessage,
  accountDeletionWorkerStateMessage,
  safeDeletionSkipMessage,
  safeDeletionTickMessage,
  withDeletionTimeout,
} from './account-deletion.safe';
import type {
  AccountDeletionAdapter,
  DeletionErrorKind,
  DeletionJobSpec,
  DeletionResourceType,
  DeletionSkip,
  DeletionSkipReason,
} from './account-deletion.types';

const ALL_DELETION_RESOURCE_TYPES = [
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
  'vk-ads.stop',
  'vk-ads.purge',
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
] as const satisfies readonly DeletionResourceType[];

type KnownDeletionResourceType = typeof ALL_DELETION_RESOURCE_TYPES[number];
type AssertNever<T extends never> = T;
type MissingDeletionResourceType = AssertNever<
  Exclude<DeletionResourceType, KnownDeletionResourceType>
>;
type ExtraDeletionResourceType = AssertNever<
  Exclude<KnownDeletionResourceType, DeletionResourceType>
>;

// @ts-expect-error Опечатка не входит в исчерпывающий deletion contract.
const invalidDeletionResourceType: DeletionResourceType = 'account.core.purge.typo';
void invalidDeletionResourceType;

const ALL_DELETION_ERROR_KINDS = [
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
] as const satisfies readonly DeletionErrorKind[];
type KnownDeletionErrorKind = typeof ALL_DELETION_ERROR_KINDS[number];
type MissingDeletionErrorKind = AssertNever<
  Exclude<DeletionErrorKind, KnownDeletionErrorKind>
>;
type ExtraDeletionErrorKind = AssertNever<
  Exclude<KnownDeletionErrorKind, DeletionErrorKind>
>;

const ALL_DELETION_SKIP_REASONS = [
  'owner_unverifiable',
  'unsupported_external',
  'external_note_id_unavailable',
] as const satisfies readonly DeletionSkipReason[];
type KnownDeletionSkipReason = typeof ALL_DELETION_SKIP_REASONS[number];
type MissingDeletionSkipReason = AssertNever<
  Exclude<DeletionSkipReason, KnownDeletionSkipReason>
>;
type ExtraDeletionSkipReason = AssertNever<
  Exclude<KnownDeletionSkipReason, DeletionSkipReason>
>;

// @ts-expect-error Сырой provider message не входит в безопасный skip contract.
const invalidDeletionSkipReason: DeletionSkipReason = 'raw provider message';
void invalidDeletionSkipReason;

const CANARY = 'ЛИЧНЫЙ-ТЕКСТ';
const SECRET = 'СЕКРЕТ-НЕ-ЛОГИРОВАТЬ';
const USER_ID = '79000000001';
const DELETION_ID = '11111111-1111-4111-8111-111111111111';

function job(payload: Record<string, unknown>, resourceKey = 'abc') {
  return {
    resourceType: 'chat-file.purge' as const,
    resourceKey,
    phase: 'purge' as const,
    payload,
  };
}

describe('account deletion safety', () => {
  it('фиксирует полный resource type contract во всех публичных полях', () => {
    const validJob: DeletionJobSpec = job({});
    const validSkip: DeletionSkip = {
      resourceType: 'calendar.external',
      reason: 'owner_unverifiable',
    };
    const adapter: AccountDeletionAdapter = {
      resourceTypes: ALL_DELETION_RESOURCE_TYPES,
      execute: async () => undefined,
    };

    expect(ALL_DELETION_RESOURCE_TYPES).toHaveLength(49);
    expect(new Set(ALL_DELETION_RESOURCE_TYPES).size).toBe(49);
    expect(validJob.resourceType).toBe('chat-file.purge');
    expect(validSkip.resourceType).toBe('calendar.external');
    expect(adapter.resourceTypes).toBe(ALL_DELETION_RESOURCE_TYPES);
  });

  it('отклоняет личный текст без раскрытия canary', () => {
    expect(() => assertSafeJobSpec(job({ text: CANARY }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it('отклоняет userId внутри технического ключа payload', () => {
    expect(() => assertSafeJobSpec(
      { ...job({ key: `${USER_ID}/source.mp4` }), resourceType: 'video-job.purge' },
      USER_ID,
    )).toThrow(/^unsafe_payload$/);
  });

  it('проверяет запрещённые ключи рекурсивно в объектах и массивах', () => {
    const forbidden = [
      'text', 'content', 'prompt', 'message', 'token', 'secret', 'secret_enc',
      'password', 'userId', 'user_id', 'composed_plan',
    ];
    for (const key of forbidden) {
      expect(() => assertSafeJobSpec(
        job({ nested: [{ [key]: CANARY }] }),
        USER_ID,
      )).toThrow(/^unsafe_payload$/);
    }
    expect(() => assertSafeJobSpec(
      job({ nested: [{ key: `prefix/${USER_ID}/source.mp4` }] }),
      USER_ID,
    )).toThrow(/^unsafe_payload$/);
  });

  it('принимает только ограниченный формат resourceKey', () => {
    for (const resourceKey of ['a', 'A._:-z', 'a'.repeat(128)]) {
      expect(() => assertSafeJobSpec(job({}, resourceKey), USER_ID)).not.toThrow();
    }
    for (const resourceKey of [
      '', '.abc', '-abc', ':abc', '_abc', 'a/b', 'a b', 'a'.repeat(129), 'личный',
    ]) {
      expect(() => assertSafeJobSpec(job({}, resourceKey), USER_ID)).toThrow(/^unsafe_resource_key$/);
    }
  });

  it('формирует журнал только из технических полей', () => {
    const line = safeDeletionMessage({
      deletionId: DELETION_ID,
      userId: USER_ID,
      resourceType: 'product.purge',
      resourceKey: 'p-1',
      attempts: 2,
      kind: 'timeout',
    });
    expect(line).toBe(`deletion=${DELETION_ID} type=product.purge key=p-1 attempt=2 kind=timeout`);
    expect(line).not.toContain(USER_ID);
    expect(line).not.toContain(CANARY);
  });

  it('ограничивает экспоненту шестью часами', () => {
    expect([1, 2, 3, 20].map(retryDelayMs)).toEqual([60_000, 120_000, 240_000, 21_600_000]);
  });

  it('после owner-approved activation держит worker включённым по умолчанию и признаёт явный флаг', () => {
    expect(ACCOUNT_DELETION_WORKER_DEFAULT_ENABLED).toBe(true);
    expect(accountDeletionWorkerEnabled({})).toBe(true);
    expect(accountDeletionWorkerEnabled({ ACCOUNT_DELETION_WORKER_ENABLED: 'true' })).toBe(true);
    expect(accountDeletionWorkerEnabled({ ACCOUNT_DELETION_WORKER_ENABLED: 'false' })).toBe(false);
  });

  it.each(['false', '0', 'off', 'no', 'FALSE', 'False', ' False ', '\tno\n', 'OFF', ' 0 '])(
    'выключатель %j — выкл (trim + регистр не важен)',
    (value) => {
      expect(accountDeletionWorkerEnabled({ ACCOUNT_DELETION_WORKER_ENABLED: value })).toBe(false);
    },
  );

  it.each(['true', '1', 'on', 'yes', 'TRUE', 'True', ' Yes ', 'On', ' 1 '])(
    'выключатель %j — вкл (trim + регистр не важен)',
    (value) => {
      expect(accountDeletionWorkerEnabled({ ACCOUNT_DELETION_WORKER_ENABLED: value })).toBe(true);
    },
  );

  it.each([undefined, '', '   ', '\t\n'])(
    'выключатель %j не задан или пуст — значение по умолчанию (вкл)',
    (value) => {
      expect(accountDeletionWorkerEnabled({ ACCOUNT_DELETION_WORKER_ENABLED: value }))
        .toBe(ACCOUNT_DELETION_WORKER_DEFAULT_ENABLED);
      expect(accountDeletionWorkerEnabled({ ACCOUNT_DELETION_WORKER_ENABLED: value })).toBe(true);
      expect(accountDeletionWorkerFlagUnrecognized({ ACCOUNT_DELETION_WORKER_ENABLED: value })).toBe(false);
    },
  );

  it.each(['disabled', 'nope', '2', 'f', 'tru e', 'fasle', 'выкл', ' Disabled '])(
    'выключатель %j непустой и не распознан — выкл (ошибка в сторону «выкл»)',
    (value) => {
      expect(accountDeletionWorkerEnabled({ ACCOUNT_DELETION_WORKER_ENABLED: value })).toBe(false);
      expect(accountDeletionWorkerFlagUnrecognized({ ACCOUNT_DELETION_WORKER_ENABLED: value })).toBe(true);
    },
  );

  it.each(['false', ' 0 ', 'true', 'YES'])('распознанное %j не помечается как нераспознанное', (value) => {
    expect(accountDeletionWorkerFlagUnrecognized({ ACCOUNT_DELETION_WORKER_ENABLED: value })).toBe(false);
  });

  it('хэширует MinIO locator с NUL-разделителем', () => {
    const bucket = 'account-assets';
    const key = 'chat/file-1.mp4';
    const expected = createHash('sha256')
      .update(`${bucket}${String.fromCharCode(0)}${key}`)
      .digest('hex');
    expect(deletionResourceHash(bucket, key)).toBe(expected);
    expect(deletionResourceHash(bucket, key)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('задаёт retention ровно 30 суток', () => {
    expect(ACCOUNT_DELETION_RETENTION_DAYS).toBe(30);
    expect(ACCOUNT_DELETION_RETENTION_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it.each([
    [{ kind: 'cancelled' }, 'cancelled'],
    [{ code: 'ETIMEDOUT' }, 'timeout'],
    [{ name: 'TimeoutError' }, 'timeout'],
    [{ response: { status: 404 } }, 'not_found'],
    [{ $metadata: { httpStatusCode: 404 } }, 'not_found'],
    [{ response: { status: 429 } }, 'rate_limited'],
    [{ response: { status: 401 } }, 'permission'],
    [{ response: { status: 403 } }, 'permission'],
    [{ response: { status: 500 } }, 'external_5xx'],
    [{ response: { status: 503 } }, 'external_5xx'],
    [{ response: { status: 400 } }, 'external_4xx'],
    [{ response: { status: 418 } }, 'external_4xx'],
    [{ code: '23505' }, 'db'],
    [{ code: 'XX000' }, 'db'],
    [{ message: CANARY }, 'external_unknown'],
  ])('классифицирует ошибку без сырого provider message', (error, kind) => {
    expect(deletionErrorKind(error)).toBe(kind);
  });

  it('оставляет в retry/cancelled ошибках только безопасный kind', () => {
    const retry = new DeletionRetryError(deletionErrorKind({
      response: { status: 503 },
      message: CANARY,
    }));
    const cancelled = new DeletionCancelledError();
    expect(retry).toMatchObject({ kind: 'external_5xx', message: 'external_5xx' });
    expect(cancelled).toMatchObject({ kind: 'cancelled', message: 'cancelled' });
    expect(Object.keys(retry)).toEqual(['kind']);
    expect(Object.keys(cancelled)).toEqual(['kind']);
    expect(retry.message).not.toContain(CANARY);
    expect(cancelled.message).not.toContain(CANARY);
  });
});

describe('account deletion quality regressions', () => {
  it.each(ALL_DELETION_ERROR_KINDS)('сохраняет безопасный kind после round-trip: %s', (kind) => {
    const error = kind === 'cancelled'
      ? new DeletionCancelledError()
      : new DeletionRetryError(kind);
    expect(deletionErrorKind(error)).toBe(kind);
    expect(deletionErrorKind({ kind })).toBe(kind);
  });

  it('отклоняет userId в resourceKey как unsafe_payload без canary', () => {
    const check = () => assertSafeJobSpec(job({}, USER_ID), USER_ID);
    expect(check).toThrow(/^unsafe_payload$/);
    expect(check).not.toThrow(USER_ID);
  });

  it.each([
    'credentialsUrl',
    'credentials_url',
    'accessToken',
    'ACCESS_TOKEN',
    'refreshToken',
    'refresh_token',
    'clientSecret',
    'client_secret_enc',
    'apiSecret',
    'awsSecretAccessKey',
    'TeXt',
    'Password',
    'composed_PLAN',
  ])('отклоняет case-insensitive secret/credential variant: %s', (key) => {
    expect(() => assertSafeJobSpec(
      job({ nested: [{ [key]: SECRET }] }),
      USER_ID,
    )).toThrow(/^unsafe_payload$/);
  });

  it('отклоняет FoundFile даже после удаления текстового поля', () => {
    expect(() => assertSafeJobSpec(job({
      FoundFile: {
        file: { key: 'chat/file.pdf' },
        createdAt: '2026-11-01T00:00:00Z',
        messageId: 1,
      },
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it('отклоняет URL с password в любом техническом payload поле', () => {
    expect(() => assertSafeJobSpec(job({
      file: { fileUrl: `https://user:${SECRET}@example.com/private` },
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it('не блокирует технические IDs и публичный URL', () => {
    expect(() => assertSafeJobSpec(job({
      voiceId: 'voice-1',
      externalBotId: 'bot-1',
      productId: 'product-1',
      fileUrl: 'https://example.com/public',
    }), USER_ID)).not.toThrow();
  });

  it.each(ALL_DELETION_SKIP_REASONS)('принимает безопасный skip reason', (reason) => {
    expect(() => assertSafeSkip({ resourceType: 'calendar.external', reason })).not.toThrow();
  });

  it.each([
    CANARY,
    USER_ID,
    `request failed: ${CANARY}`,
    'https://user:password@example.com/private',
  ])('отклоняет arbitrary skip reason без раскрытия исходной строки', (reason) => {
    const skip = { resourceType: 'calendar.external', reason } as DeletionSkip;
    expect(() => assertSafeSkip(skip)).toThrow(/^unsafe_skip_reason$/);
  });

  it.each([
    [429, 'rate_limited'],
    [401, 'permission'],
    [403, 'permission'],
    [500, 'external_5xx'],
    [503, 'external_5xx'],
    [400, 'external_4xx'],
    [418, 'external_4xx'],
  ])('классифицирует AWS httpStatusCode как response.status: %s', (status, kind) => {
    expect(deletionErrorKind({ $metadata: { httpStatusCode: status } })).toBe(kind);
  });
});

describe('account deletion hardening regressions', () => {
  it.each(['APISECRET', 'APIKEY', 'AUTHTOKEN', 'apikey'])(
    'блокирует полностью uppercase secret variant: %s',
    (key) => {
      expect(() => assertSafeJobSpec(job({ [key]: SECRET }), USER_ID))
        .toThrow(/^unsafe_payload$/);
    },
  );

  it.each(['note', 'notes', 'description', 'body', 'comment', 'caption'])(
    'блокирует text-like payload field: %s',
    (key) => {
      expect(() => assertSafeJobSpec(job({ [key]: CANARY }), USER_ID))
        .toThrow(/^unsafe_payload$/);
    },
  );

  it('блокирует любой URL userinfo, даже без password', () => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: 'https://token@example.com/x',
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it.each([
    'X-Amz-Credential',
    'X-Amz-Signature',
    'X-Amz-Security-Token',
    'X-Goog-Credential',
    'access_token',
    'accessToken',
    'token',
    'sig',
    'signature',
    'key',
    'secret',
    'password',
    'credential',
    'auth',
    'api_key',
    'authToken',
    'AUTHORIZATION',
  ])('блокирует credentials query key: %s', (queryKey) => {
    const fileUrl = `https://example.com/file?${queryKey}=technical-value`;
    expect(() => assertSafeJobSpec(job({ fileUrl }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('не блокирует public URL с обычными query params', () => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: 'https://example.com/public?download=1&author=linkeon',
    }), USER_ID)).not.toThrow();
  });

  it('анализирует URL object через его JSON representation', () => {
    const file = new URL(`https://example.com/x?access_token=${encodeURIComponent(SECRET)}`);
    expect(() => assertSafeJobSpec(job({ file }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('анализирует результат custom toJSON', () => {
    expect(() => assertSafeJobSpec(job({
      document: {
        toJSON: () => ({ fileUrl: 'https://token@example.com/x' }),
      },
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it('контролируемо отклоняет циклический payload', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.path = cyclic;
    expect(() => assertSafeJobSpec(job(cyclic), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('контролируемо отклоняет bigint', () => {
    expect(() => assertSafeJobSpec(job({ externalId: BigInt(1) }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('экспортирует runtime Set всех 49 resource types', () => {
    expect(DELETION_RESOURCE_TYPES.size).toBe(49);
    for (const resourceType of ALL_DELETION_RESOURCE_TYPES) {
      expect(DELETION_RESOURCE_TYPES.has(resourceType)).toBe(true);
    }
  });

  it.each(['account.core.purge.typo', USER_ID])(
    'отклоняет unknown/PII resource type в job без раскрытия',
    (resourceType) => {
      expect(() => assertSafeJobSpec({
        ...job({}),
        resourceType: resourceType as any,
      }, USER_ID)).toThrow(/^unsafe_resource_type$/);
    },
  );

  it.each(['account.core.purge.typo', USER_ID])(
    'отклоняет arbitrary resource type в журнале без раскрытия',
    (resourceType) => {
      expect(() => safeDeletionMessage({
        deletionId: DELETION_ID,
      userId: USER_ID,
        resourceType: resourceType as any,
        resourceKey: 'p-1',
        attempts: 2,
        kind: 'timeout',
      })).toThrow(/^unsafe_resource_type$/);
    },
  );

  it.each([
    ['EPERM', 'permission'],
    ['EACCES', 'permission'],
    ['EBUSY', 'permission'],
    ['ENOENT', 'not_found'],
    ['ENOTFOUND', 'external_unknown'],
    ['ETIMEDOUT', 'timeout'],
  ])('классифицирует Node code до SQLSTATE regex: %s', (code, kind) => {
    expect(deletionErrorKind({ code })).toBe(kind);
  });
});

describe('account deletion parser regressions', () => {
  it('нормализует tab в полном URL с userinfo', () => {
    const fileUrl = `https://user${String.fromCharCode(9)}:${SECRET}@example.com/x`;
    expect(() => assertSafeJobSpec(job({ fileUrl }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('нормализует newline в credentials query key', () => {
    const fileUrl = `https://example.com/x?access${String.fromCharCode(10)}_token=${SECRET}`;
    expect(() => assertSafeJobSpec(job({ fileUrl }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('блокирует credentials query на IPv6 URL', () => {
    const fileUrl = `https://[::1]/x?access_token=${encodeURIComponent(SECRET)}`;
    expect(() => assertSafeJobSpec(job({ fileUrl }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('не допускает fail-open для malformed URL с credentials query', () => {
    const fileUrl = `https://[::1/x?access_token=${encodeURIComponent(SECRET)}`;
    expect(() => assertSafeJobSpec(job({ fileUrl }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('разрешает публичный IPv6 URL без credentials', () => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: 'https://[::1]/public?download=1',
    }), USER_ID)).not.toThrow();
  });

  it.each([
    'adminNote',
    'noteText',
    'messageText',
    'internalComment',
    'ADMINNOTE',
    'NOTETEXT',
    'message_text',
    'INTERNALCOMMENT',
  ])('блокирует composite personal-text key: %s', (key) => {
    expect(() => assertSafeJobSpec(job({ [key]: CANARY }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('не блокирует technical IDs и contentType', () => {
    expect(() => assertSafeJobSpec(job({
      messageId: 'message-1',
      noteId: 'note-1',
      contentType: 'video/mp4',
    }), USER_ID)).not.toThrow();
  });
});

describe('account deletion embedded URL and log regressions', () => {
  it('проверяет каждый embedded URL после первого публичного', () => {
    const fileUrl = `https://example.com/?download=1 https://evil.test/x?access_token=${SECRET}`;
    expect(() => assertSafeJobSpec(job({ fileUrl }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it.each(['access_token', 'client_secret', 'X-Amz-Signature', 'api_key', 'authToken'])(
    'блокирует credentials в URL hash: %s',
    (queryKey) => {
      const fileUrl = `https://example.com/x#${queryKey}=${SECRET}`;
      expect(() => assertSafeJobSpec(job({ fileUrl }), USER_ID))
        .toThrow(/^unsafe_payload$/);
    },
  );

  it('разрешает numeric technical resourceKey в job и журнале', () => {
    expect(() => assertSafeJobSpec(job({}, '123456789'), USER_ID)).not.toThrow();
    expect(() => safeDeletionMessage({
      deletionId: DELETION_ID,
      userId: USER_ID,
      resourceType: 'product.purge',
      resourceKey: '123456789',
      attempts: 2,
      kind: 'timeout',
    })).not.toThrow();
  });

  it('запрещает resourceKey, совпадающий с обязательным userId', () => {
    const input = {
      deletionId: DELETION_ID,
      userId: USER_ID,
      resourceType: 'product.purge',
      resourceKey: USER_ID,
      attempts: 2,
      kind: 'timeout',
    } as any;
    expect(() => safeDeletionMessage(input)).toThrow(/^unsafe_resource_key$/);
  });

  it('не записывает resourceKey с недопустимым форматом', () => {
    expect(() => safeDeletionMessage({
      deletionId: DELETION_ID,
      userId: USER_ID,
      resourceType: 'product.purge',
      resourceKey: 'private/key',
      attempts: 2,
      kind: 'timeout',
    })).toThrow(/^unsafe_resource_key$/);
  });

  it('не записывает arbitrary runtime kind в журнал', () => {
    expect(() => safeDeletionMessage({
      deletionId: DELETION_ID,
      userId: USER_ID,
      resourceType: 'product.purge',
      resourceKey: 'p-1',
      attempts: 2,
      kind: CANARY as any,
    })).toThrow(/^unsafe_kind$/);
  });
});

describe('account deletion contract completeness regressions', () => {
  const phasedJob = (resourceType: any, phase: 'immediate' | 'purge') => ({
    resourceType,
    resourceKey: 'abc',
    phase,
    payload: {},
  });
  const logWith = (overrides: Record<string, unknown>) => ({
    deletionId: DELETION_ID,
    userId: USER_ID,
    resourceType: 'product.purge',
    resourceKey: 'p-1',
    attempts: 2,
    kind: 'timeout',
    ...overrides,
  } as any);

  it('разрешает согласованные phase для core/stop/purge', () => {
    for (const [resourceType, phase] of [
      ['account.core.immediate', 'immediate'],
      ['routine.stop', 'immediate'],
      ['account.core.purge', 'purge'],
      ['product.purge', 'purge'],
    ] as const) {
      expect(() => assertSafeJobSpec(phasedJob(resourceType, phase), USER_ID)).not.toThrow();
    }
  });

  it.each([
    ['chat-file.purge', 'immediate'],
    ['routine.stop', 'purge'],
    ['account.core.immediate', 'purge'],
    ['account.core.purge', 'immediate'],
  ])('запрещает несогласованную phase', (resourceType, phase) => {
    expect(() => assertSafeJobSpec(
      phasedJob(resourceType, phase as 'immediate' | 'purge'),
      USER_ID,
    )).toThrow(/^unsafe_phase$/);
  });

  it.each(['calendar.external', 'video.provider'])('запрещает skip-only resource в job', (resourceType) => {
    expect(() => assertSafeJobSpec(phasedJob(resourceType, 'purge'), USER_ID))
      .toThrow(/^unsafe_resource_type$/);
  });

  it('блокирует protocol-relative URL с userinfo', () => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: `//user:${SECRET}@example.com/x`,
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it('декодирует и проверяет nested URL в query value', () => {
    const target = encodeURIComponent(`https://evil.test/x?access_token=${SECRET}`);
    expect(() => assertSafeJobSpec(job({
      fileUrl: `https://example.com/redirect?target=${target}`,
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it('разрешает nested public URL', () => {
    const target = encodeURIComponent('https://example.com/public?download=1');
    expect(() => assertSafeJobSpec(job({
      fileUrl: `https://example.com/redirect?target=${target}`,
    }), USER_ID)).not.toThrow();
  });

  it.each(['jwt', 'code', 'session', 'session_id'])('блокирует session credentials в query: %s', (queryKey) => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: `https://example.com/x?${queryKey}=${SECRET}`,
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it.each(['jwt', 'code', 'session', 'session_id'])('блокирует session credentials в hash: %s', (queryKey) => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: `https://example.com/x#${queryKey}=${SECRET}`,
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it.each(['title', 'jwt', 'email', 'phone', 'subject', 'summary', 'cookie', 'code', 'session',
    'accessKey', 'accessKeyId', 'authKey'])(
    'блокирует personal/credential payload key: %s',
    (key) => {
      expect(() => assertSafeJobSpec(job({ [key]: CANARY }), USER_ID))
        .toThrow(/^unsafe_payload$/);
    },
  );

  it('отклоняет неизвестное поле при строгом technical allowlist', () => {
    expect(() => assertSafeJobSpec(job({ unexpected: 'technical-value' }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('разрешает technical payload fields и containers', () => {
    expect(() => assertSafeJobSpec(job({
      voiceId: 'voice-1',
      externalBotId: 'bot-1',
      productId: 'product-1',
      fileUrl: 'https://example.com/public',
      host: 'host-1',
      slug: 'slug-1',
      path: '/technical/path',
      paths: ['/technical/a'],
      bucket: 'bucket-1',
      status: 'pending',
      reason: 'external_unknown',
      attempt: 1,
      attempts: 2,
      provider: 'minio',
      kind: 'hashed',
      scope: 'account',
      dryRun: true,
      deleteOld: false,
      timeoutMs: 1000,
      maxAttempts: 5,
      retentionDays: 30,
      graceMs: 0,
      hash: 'abc123',
      url: 'https://example.com/public',
      urls: ['https://example.com/public'],
      key: 'object-key',
      keys: ['object-key'],
      id: 'technical-1',
      ids: ['technical-1'],
      messageId: 'message-1',
      noteId: 'note-1',
      contentType: 'video/mp4',
      keyKind: 'hashed',
      roomKind: 'sole',
      nested: { voiceId: 'voice-2' },
      file: { fileUrl: 'https://example.com/public' },
      document: { productId: 'product-2' },
    }), USER_ID)).not.toThrow();
  });

  it.each(['ownerId', 'internalId', 'ownerIds', 'internalIds', 'accountUserId', 'accountOwnerId'])('запрещает identity key: %s', (key) => {
    expect(() => assertSafeJobSpec(job({ [key]: 'u-owner' }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('запрещает userId в имени JSON-ключа', () => {
    expect(() => assertSafeJobSpec(job({ [`prefix${USER_ID}`]: 'technical' }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('запрещает numeric ownerId, совпадающий с userId', () => {
    expect(() => assertSafeJobSpec(job({ ownerId: Number(USER_ID) }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('запрещает numeric userId в содержимом technical ID', () => {
    expect(() => assertSafeJobSpec(job({ id: Number(USER_ID) }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('отклоняет Buffer до вызова toJSON', () => {
    const binary = Buffer.from(SECRET);
    let calls = 0;
    (binary as any).toJSON = () => {
      calls += 1;
      return { type: 'Buffer', data: [] };
    };
    expect(() => assertSafeJobSpec(job({ file: binary }), USER_ID))
      .toThrow(/^unsafe_payload$/);
    expect(calls).toBe(0);
  });

  it('отклоняет Uint8Array до сериализации', () => {
    expect(() => assertSafeJobSpec(job({ file: new Uint8Array([1, 2, 3]) }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('отклоняет ArrayBuffer до сериализации', () => {
    expect(() => assertSafeJobSpec(job({ file: new ArrayBuffer(8) }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('отклоняет Blob до сериализации', () => {
    expect(() => assertSafeJobSpec(job({ file: new Blob([SECRET]) }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it.each([null, ['voice-1'], 'voice-1'])('требует plain object top-level payload', (payload) => {
    expect(() => assertSafeJobSpec({ ...job({}), payload: payload as any }, USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('возвращает проверенный JSON после одного stateful toJSON', () => {
    let calls = 0;
    const payload = {
      toJSON: () => {
        calls += 1;
        return calls === 1 ? { voiceId: 'voice-1' } : { text: CANARY };
      },
    };
    expect(deletionPayloadJson(payload, USER_ID)).toBe('{"voiceId":"voice-1"}');
    expect(calls).toBe(1);
  });

  it('assertSafeJobSpec использует одну сериализацию', () => {
    let calls = 0;
    const document = {
      toJSON: () => {
        calls += 1;
        return calls === 1 ? { voiceId: 'voice-1' } : { text: CANARY };
      },
    };
    expect(() => assertSafeJobSpec(job({ document }), USER_ID)).not.toThrow();
    expect(calls).toBe(1);
  });

  it.each([
    [{ kind: 'not_found', response: { status: 503 } }, 'external_5xx'],
    [{ kind: 'not_found', $metadata: { httpStatusCode: 503 } }, 'external_5xx'],
  ])('даёт HTTP status приоритет над arbitrary kind', (error, kind) => {
    expect(deletionErrorKind(error)).toBe(kind);
  });

  it.each(['account.core.purge.typo', USER_ID])('проверяет resourceType в skip', (resourceType) => {
    expect(() => assertSafeSkip({
      resourceType: resourceType as any,
      reason: 'owner_unverifiable',
    })).toThrow(/^unsafe_resource_type$/);
  });

  it.each(['d-1', `${DELETION_ID}${String.fromCharCode(10)}`, 'not-a-uuid'])(
    'требует UUID deletionId в журнале',
    (deletionId) => {
      expect(() => safeDeletionMessage(logWith({ deletionId })))
        .toThrow(/^unsafe_deletion_id$/);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, '2'])(
    'требует finite nonnegative integer attempts',
    (attempts) => {
      expect(() => safeDeletionMessage(logWith({ attempts })))
        .toThrow(/^unsafe_attempts$/);
    },
  );

  it('разрешает нулевой attempt', () => {
    expect(safeDeletionMessage(logWith({ attempts: 0 }))).toContain('attempt=0');
  });
});

describe('account deletion sanitizer regressions', () => {
  const encodeRepeated = (value: string, count: number): string => {
    let encoded = value;
    for (let index = 0; index < count; index += 1) encoded = encodeURIComponent(encoded);
    return encoded;
  };

  it('отклоняет пустое имя свойства в deletionPayloadJson', () => {
    expect(() => deletionPayloadJson({ '': CANARY }, USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('отклоняет пустое имя свойства в assertSafeJobSpec', () => {
    expect(() => assertSafeJobSpec(job({ '': CANARY }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it.each([2, 3])('декодирует nested URL после %s-кратного encoding', (count) => {
    const target = encodeRepeated(`https://evil.test/x?jwt=${SECRET}`, count);
    expect(() => assertSafeJobSpec(job({
      fileUrl: `https://example.com/redirect?target=${target}`,
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it.each([2, 3])('разрешает public nested URL после %s-кратного encoding', (count) => {
    const target = encodeRepeated('https://example.com/public?download=1', count);
    expect(() => assertSafeJobSpec(job({
      fileUrl: `https://example.com/redirect?target=${target}`,
    }), USER_ID)).not.toThrow();
  });

  it('отклоняет binary после outer toJSON до вызова binary.toJSON', () => {
    const binary = Buffer.from(SECRET);
    let binaryCalls = 0;
    (binary as any).toJSON = () => {
      binaryCalls += 1;
      return { key: SECRET };
    };
    const payload = { toJSON: () => ({ file: binary }) };
    expect(() => deletionPayloadJson(payload, USER_ID))
      .toThrow(/^unsafe_payload$/);
    expect(binaryCalls).toBe(0);
  });
});

describe('account deletion numeric property regressions', () => {
  it.each(['0', '123'])('отклоняет numeric property в deletionPayloadJson: %s', (key) => {
    const value = key === '0' ? CANARY : SECRET;
    expect(() => deletionPayloadJson({ [key]: value }, USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it.each(['0', '123'])('отклоняет numeric property в assertSafeJobSpec: %s', (key) => {
    const value = key === '0' ? CANARY : SECRET;
    expect(() => assertSafeJobSpec(job({ [key]: value }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('сохраняет technical fields и массивы без numeric-key bypass', () => {
    const payload = {
      voiceId: 'voice-1',
      ids: ['technical-1', 'technical-2'],
      nested: [{ productId: 'product-1' }],
    };
    expect(deletionPayloadJson(payload, USER_ID)).toBe(
      '{"voiceId":"voice-1","ids":["technical-1","technical-2"],"nested":[{"productId":"product-1"}]}',
    );
    expect(() => assertSafeJobSpec(job(payload), USER_ID)).not.toThrow();
  });
});

describe('account deletion decoding boundary regressions', () => {
  it('отклоняет 6x encoded dangerous URL после bounded decode', () => {
    let fileUrl = `https://evil.test/x?jwt=${SECRET}`;
    for (let index = 0; index < 6; index += 1) fileUrl = encodeURIComponent(fileUrl);
    expect(() => assertSafeJobSpec(job({ fileUrl }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('разрешает стабильный public URL на decode boundary', () => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: 'https://example.com/public?download=1',
    }), USER_ID)).not.toThrow();
  });
});

describe('account deletion key and scheme regressions', () => {
  const logInput = (overrides: Record<string, unknown> = {}) => ({
    deletionId: DELETION_ID,
    userId: USER_ID,
    resourceType: 'product.purge',
    resourceKey: 'p-1',
    attempts: 2,
    kind: 'timeout',
    ...overrides,
  } as any);
  const encodeEveryCharacter = (value: string): string => Array.from(value)
    .map((character) => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`)
    .join('');

  it.each(['encryptionKey', 'decryptionKey', 'signingKey', 'masterKey', 'privateSigningKey'])(
    'отклоняет cryptographic secret key: %s',
    (key) => {
      expect(() => assertSafeJobSpec(job({ [key]: SECRET }), USER_ID))
        .toThrow(/^unsafe_payload$/);
    },
  );

  it('не разрешает произвольный key suffix', () => {
    expect(() => assertSafeJobSpec(job({ unexpectedKey: 'technical-value' }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it.each([
    'fileKey',
    'objectKey',
    's3Key',
    'minioKey',
    'storageKey',
    'resourceKey',
    'documentKey',
    'voiceKey',
    'mediaKey',
    'cacheKey',
    'dedupeKey',
    'idempotencyKey',
    'jobKey',
    'requestKey',
    'locatorKey',
    'hashKey',
    'fileKeys',
  ])('разрешает technical key family: %s', (key) => {
    expect(() => assertSafeJobSpec(job({ [key]: 'technical-key' }), USER_ID)).not.toThrow();
  });

  it('разбирает one-slash embedded URL с credentials', () => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: `redirect https:/example.com/x?access_token=${SECRET}`,
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it('разбирает opaque embedded URL с credentials', () => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: `redirect custom:path?access_token=${SECRET}`,
    }), USER_ID)).toThrow(/^unsafe_payload$/);
  });

  it('разрешает public one-slash URL', () => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: 'redirect https:/example.com/public?download=1',
    }), USER_ID)).not.toThrow();
  });

  it('разрешает public opaque URL', () => {
    expect(() => assertSafeJobSpec(job({
      fileUrl: 'redirect custom:path?download=1',
    }), USER_ID)).not.toThrow();
  });

  it.each([
    `${encodeEveryCharacter(USER_ID)}%`,
    `${encodeURIComponent(SECRET)}%`,
    'technical%',
  ])('отклоняет malformed percent-encoding без fail-open', (fileUrl) => {
    expect(() => assertSafeJobSpec(job({ fileUrl }), USER_ID))
      .toThrow(/^unsafe_payload$/);
  });

  it('разрешает корректный percent-encoded technical value', () => {
    expect(() => assertSafeJobSpec(job({ fileUrl: 'technical%20value' }), USER_ID)).not.toThrow();
  });

  it.each([USER_ID, DELETION_ID])('требует userId для журнала с resourceKey', (resourceKey) => {
    expect(() => safeDeletionMessage(logInput({ userId: undefined, resourceKey })))
      .toThrow(/^unsafe_user_id$/);
  });

  it('отклоняет пустой userId в журнале', () => {
    expect(() => safeDeletionMessage(logInput({ userId: '' })))
      .toThrow(/^unsafe_user_id$/);
  });

  it('не журналирует UUID resourceKey самого userId', () => {
    const userId = '22222222-2222-4222-8222-222222222222';
    expect(() => safeDeletionMessage(logInput({ userId, resourceKey: userId })))
      .toThrow(/^unsafe_resource_key$/);
  });

  it('не журналирует resourceKey при точном совпадении с коротким userId', () => {
    expect(() => safeDeletionMessage(logInput({ userId: 'u123', resourceKey: 'u123' })))
      .toThrow(/^unsafe_resource_key$/);
  });
});

describe('account deletion exact userId payload regressions', () => {
  it.each(['u123', '123'])('отклоняет resourceKey, точно равный короткому userId: %s', (userId) => {
    expect(() => assertSafeJobSpec(job({}, userId), userId))
      .toThrow(/^unsafe_payload$/);
  });

  it('отклоняет точное короткое строковое значение userId до и после decode', () => {
    expect(() => deletionPayloadJson({ id: 'u123' }, 'u123'))
      .toThrow(/^unsafe_payload$/);
    expect(() => deletionPayloadJson({ id: 'u%31%32%33' }, 'u123'))
      .toThrow(/^unsafe_payload$/);
  });

  it('отклоняет точное числовое значение userId независимо от его длины', () => {
    expect(() => deletionPayloadJson({ id: 123 }, '123'))
      .toThrow(/^unsafe_payload$/);
  });

  it('отклоняет allowlisted property, точно равное короткому userId', () => {
    expect(() => deletionPayloadJson({ id: 'technical' }, 'id'))
      .toThrow(/^unsafe_payload$/);
  });

  it('отклоняет persistent job с allowlisted property, равным короткому userId', () => {
    expect(() => assertSafeJobSpec(job({ id: 'technical' }), 'id'))
      .toThrow(/^unsafe_payload$/);
  });
});

describe('withDeletionTimeout — потолок ожидания внешней операции (T17D-M1)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('потолок Redis — 10 с: два стопа подряд (2×таймаут) оставляют запас синхронному DELETE под 60 с nginx', () => {
    expect(ACCOUNT_DELETION_REDIS_TIMEOUT_MS).toBe(10_000);
  });

  it('успех проходит как есть, сторожевой таймер снят', async () => {
    const value = { deleted: 3 };

    await expect(withDeletionTimeout(Promise.resolve(value), 1_000)).resolves.toBe(value);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('ошибка проходит как есть (тот же объект), сторожевой таймер снят', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const cancelled = new DeletionCancelledError();
    const retry = new DeletionRetryError('db');
    for (const error of [refused, cancelled, retry]) {
      const source = Promise.reject(error);

      await expect(withDeletionTimeout(source, 1_000)).rejects.toBe(error);
    }
    expect(jest.getTimerCount()).toBe(0);
  });

  it('по истечении срока — DeletionRetryError(timeout); вид — полем kind, не текстом', async () => {
    let outcome: unknown = 'pending';
    void withDeletionTimeout(new Promise<never>(() => undefined), 1_000).then(
      () => { outcome = 'resolved'; },
      (error: unknown) => { outcome = error; },
    );

    await jest.advanceTimersByTimeAsync(999);
    expect(outcome).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);

    expect(outcome).toBeInstanceOf(DeletionRetryError);
    expect((outcome as DeletionRetryError).kind).toBe('timeout');
    expect(deletionErrorKind(outcome)).toBe('timeout');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('поздний исход брошенной операции игнорируется: остаётся timeout', async () => {
    let lateReject!: (error: Error) => void;
    const abandoned = new Promise<number>((_resolve, reject) => { lateReject = reject; });
    let outcome: unknown = 'pending';
    void withDeletionTimeout(abandoned, 1_000).then(
      () => { outcome = 'resolved'; },
      (error: unknown) => { outcome = error; },
    );

    await jest.advanceTimersByTimeAsync(1_000);
    lateReject(new Error('late scan failure'));
    await jest.advanceTimersByTimeAsync(0);

    expect(outcome).toBeInstanceOf(DeletionRetryError);
    expect((outcome as DeletionRetryError).kind).toBe('timeout');
  });
});

/**
 * K4c — safe-форма УСПЕШНОГО пропуска: адаптер сознательно оставил объекты,
 * не принадлежащие задаче. Строка не должна походить на строку сбоя раннера:
 * префикс skipped и без kind=, по которому оператор ищет ошибки.
 */
describe('safeDeletionSkipMessage — пропуск отличим от сбоя (K4c)', () => {
  const skipWith = (overrides: Record<string, unknown> = {}) => ({
    deletionId: DELETION_ID,
    userId: USER_ID,
    resourceType: 'video-job.purge',
    resourceKey: 'video-1',
    attempts: 2,
    counts: { not_owned: 2, unsafe_key: 0 },
    ...overrides,
  }) as any;

  it('формат: префикс skipped, технические поля и счётчики, без kind=', () => {
    const line = safeDeletionSkipMessage(skipWith());
    expect(line).toBe(
      `skipped deletion=${DELETION_ID} type=video-job.purge key=video-1 attempt=2 not_owned=2 unsafe_key=0`,
    );
    expect(line).not.toContain('kind=');
    expect(line).not.toContain(USER_ID);
  });

  it('технические поля проверяются как в safeDeletionMessage', () => {
    expect(() => safeDeletionSkipMessage(skipWith({ resourceKey: `k-${USER_ID}` })))
      .toThrow(/^unsafe_resource_key$/);
    expect(() => safeDeletionSkipMessage(skipWith({ deletionId: 'd-1' })))
      .toThrow(/^unsafe_deletion_id$/);
    expect(() => safeDeletionSkipMessage(skipWith({ resourceType: 'video-job.purge.typo' })))
      .toThrow(/^unsafe_resource_type$/);
    expect(() => safeDeletionSkipMessage(skipWith({ attempts: -1 })))
      .toThrow(/^unsafe_attempts$/);
  });

  it.each([
    ['пустые', {}],
    ['имя с заглавной', { Not_owned: 1 }],
    ['имя с пробелом', { 'not owned': 1 }],
    ['имя из данных', { [USER_ID]: 1 }],
    ['отрицательный', { not_owned: -1 }],
    ['дробный', { not_owned: 1.5 }],
    ['NaN', { not_owned: Number.NaN }],
    ['строка', { not_owned: '1' }],
  ])('счётчики: %s — unsafe_count', (_label, counts) => {
    expect(() => safeDeletionSkipMessage(skipWith({ counts }))).toThrow(/^unsafe_count$/);
  });
});

describe('журнал воркера очистки — только числа и состояние (ревью Task 25, п.4)', () => {
  const TOTALS = { accounts: 2, errors: 1, done: 5, failed: 1, cancelled: 0, stale: 0 };

  it('строка тика: фиксированный порядок полей, длительность округлена', () => {
    expect(safeDeletionTickMessage({ ...TOTALS, durationMs: 1234.6 })).toBe(
      'очистка удалённых аккаунтов: тик accounts=2 errors=1 done=5 failed=1 cancelled=0 stale=0 ms=1235',
    );
  });

  it('строка тика не печатает посторонние поля и не бросает на мусорных числах', () => {
    const line = safeDeletionTickMessage({
      ...TOTALS,
      accounts: Number.NaN,
      errors: -3,
      done: 1.5,
      durationMs: Number.POSITIVE_INFINITY,
      userId: USER_ID,
      deletionId: DELETION_ID,
      resourceKey: 'routine-secret-key',
    } as any);
    expect(line).toBe(
      'очистка удалённых аккаунтов: тик accounts=0 errors=0 done=0 failed=1 cancelled=0 stale=0 ms=0',
    );
    expect(line).not.toContain(USER_ID);
    expect(line).not.toContain(DELETION_ID);
    expect(line).not.toContain('routine-secret-key');
  });

  it.each([
    [{}, 'очистка удалённых аккаунтов: включена (env=не задан)'],
    [{ ACCOUNT_DELETION_WORKER_ENABLED: 'false' }, 'очистка удалённых аккаунтов: выключена (env="false")'],
    [{ ACCOUNT_DELETION_WORKER_ENABLED: ' Off ' }, 'очистка удалённых аккаунтов: выключена (env=" Off ")'],
    [{ ACCOUNT_DELETION_WORKER_ENABLED: 'yes' }, 'очистка удалённых аккаунтов: включена (env="yes")'],
    [{ ACCOUNT_DELETION_WORKER_ENABLED: '' }, 'очистка удалённых аккаунтов: включена (env="")'],
    [{ ACCOUNT_DELETION_WORKER_ENABLED: '   ' }, 'очистка удалённых аккаунтов: включена (env="   ")'],
    [
      { ACCOUNT_DELETION_WORKER_ENABLED: 'fasle' },
      'очистка удалённых аккаунтов: выключена (env="fasle" не распознан — считается выключением; вкл: true/1/on/yes, выкл: false/0/off/no)',
    ],
  ])('строка состояния %j', (env, expected) => {
    expect(accountDeletionWorkerStateMessage(env as NodeJS.ProcessEnv)).toBe(expected);
  });

  it('строка состояния — только своя переменная, длинное значение обрезано', () => {
    const line = accountDeletionWorkerStateMessage({
      ACCOUNT_DELETION_WORKER_ENABLED: 'x'.repeat(100),
      DATABASE_URL: 'postgres://canary-secret@db/linkeon',
      JWT_SECRET: 'canary-jwt',
    });
    expect(line).toBe(
      `очистка удалённых аккаунтов: выключена (env="${'x'.repeat(32)}" не распознан — считается выключением; вкл: true/1/on/yes, выкл: false/0/off/no)`,
    );
    expect(line).not.toContain('canary');
  });

  it('пропущенный тик из-за нераспознанного значения: значение обрезано, чужих переменных нет', () => {
    expect(accountDeletionWorkerSkippedTickMessage({ ACCOUNT_DELETION_WORKER_ENABLED: 'fasle' })).toBe(
      'очистка удалённых аккаунтов: тик пропущен (env="fasle" не распознан — считается выключением; вкл: true/1/on/yes, выкл: false/0/off/no)',
    );
    const line = accountDeletionWorkerSkippedTickMessage({
      ACCOUNT_DELETION_WORKER_ENABLED: 'y'.repeat(100),
      DATABASE_URL: 'postgres://canary-secret@db/linkeon',
    });
    expect(line).toContain(`env="${'y'.repeat(32)}"`);
    expect(line).not.toContain('y'.repeat(33));
    expect(line).not.toContain('canary');
  });
});
