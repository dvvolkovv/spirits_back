import axios from 'axios';
import { VkAdsClient, vkErrorReason } from './vk-ads.client';

jest.mock('axios');
const mocked = axios as jest.Mocked<typeof axios>;

const CREDS = { clientId: 'cid-PUBLIC-123', clientSecret: 'sekret-XYZ-987' };

const tokenOk = (t = 'tok1') => ({ data: { access_token: t, expires_in: 86400 } });

/** Ошибка в форме axios: тело запроса (с секретом) лежит в config.data — как в жизни. */
function axiosError(status: number | undefined, data: any = {}, code?: string) {
  const e: any = new Error(`Request failed with status code ${status} for client_secret=${CREDS.clientSecret}`);
  e.isAxiosError = true;
  e.code = code;
  e.config = {
    url: 'https://ads.vk.com/api/v2/oauth2/token.json',
    data: `grant_type=client_credentials&client_id=${CREDS.clientId}&client_secret=${CREDS.clientSecret}`,
    headers: { Authorization: 'Bearer leaked-token' },
  };
  if (status !== undefined) e.response = { status, data };
  return e;
}

describe('VkAdsClient', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('токен выпускается один раз на несколько запросов', async () => {
    mocked.post.mockResolvedValue(tokenOk());
    mocked.get.mockResolvedValue({ data: { ok: 1 } });
    const c = new VkAdsClient(CREDS);
    await c.get('/a.json');
    await c.get('/b.json');
    expect(mocked.post).toHaveBeenCalledTimes(1);
    expect(mocked.get).toHaveBeenCalledTimes(2);
    expect(mocked.get.mock.calls[0][0]).toBe('https://ads.vk.com/api/v2/a.json');
  });

  it('401 — перевыпуск токена и один повтор, не больше', async () => {
    mocked.post.mockResolvedValueOnce(tokenOk('old')).mockResolvedValueOnce(tokenOk('new'));
    mocked.get.mockRejectedValueOnce(axiosError(401)).mockResolvedValueOnce({ data: { ok: 1 } });
    const c = new VkAdsClient(CREDS);
    await expect(c.get('/a.json')).resolves.toEqual({ ok: 1 });
    expect(mocked.post).toHaveBeenCalledTimes(2);
    expect(mocked.get).toHaveBeenCalledTimes(2);

    // второй 401 подряд — отказ, без третьей попытки
    jest.resetAllMocks();
    mocked.post.mockResolvedValue(tokenOk());
    mocked.get.mockRejectedValue(axiosError(401));
    await expect(new VkAdsClient(CREDS).get('/a.json')).rejects.toMatchObject({ reason: 'bad_key' });
    expect(mocked.get).toHaveBeenCalledTimes(2);
  });

  it('token_limit_exceeded — чистка токенов и один повтор выпуска', async () => {
    mocked.post
      .mockRejectedValueOnce(axiosError(400, { error: 'token_limit_exceeded' }))
      .mockResolvedValueOnce({ data: {} }) // token/delete.json
      .mockResolvedValueOnce(tokenOk());
    mocked.get.mockResolvedValue({ data: { ok: 1 } });
    await expect(new VkAdsClient(CREDS).get('/a.json')).resolves.toEqual({ ok: 1 });
    expect(mocked.post.mock.calls[1][0]).toContain('/oauth2/token/delete.json');
  });

  it('verify на живом ответе отдаёт ok и имя кабинета', async () => {
    mocked.post.mockResolvedValue(tokenOk());
    mocked.get.mockImplementation(async (url: string) =>
      url.includes('/user.json') ? { data: { username: 'Кабинет Икс' } } : { data: { items: [] } },
    );
    await expect(new VkAdsClient(CREDS).verify()).resolves.toEqual({ ok: true, cabinetName: 'Кабинет Икс' });
    expect(mocked.get.mock.calls.some((c) => String(c[0]).includes('/banners.json?limit=1'))).toBe(true);
  });

  it('verify: имя получить не удалось — это успех с cabinetName: null', async () => {
    mocked.post.mockResolvedValue(tokenOk());
    mocked.get.mockImplementation(async (url: string) => {
      if (url.includes('/user.json')) throw axiosError(500);
      return { data: { items: [] } };
    });
    await expect(new VkAdsClient(CREDS).verify()).resolves.toEqual({ ok: true, cabinetName: null });
  });

  it('verify при неверных ключах — bad_key', async () => {
    mocked.post.mockRejectedValue(axiosError(400, { error: 'invalid_client' }));
    await expect(new VkAdsClient(CREDS).verify()).resolves.toEqual({ ok: false, reason: 'bad_key' });
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it('verify при 403 на чтении — no_rights', async () => {
    mocked.post.mockResolvedValue(tokenOk());
    mocked.get.mockRejectedValue(axiosError(403, { error: 'forbidden' }));
    await expect(new VkAdsClient(CREDS).verify()).resolves.toEqual({ ok: false, reason: 'no_rights' });
  });

  it('verify при 500, 429 и таймауте — unavailable', async () => {
    mocked.post.mockResolvedValue(tokenOk());
    for (const err of [axiosError(500), axiosError(429), axiosError(undefined, {}, 'ECONNABORTED')]) {
      mocked.get.mockReset();
      mocked.get.mockRejectedValue(err);
      await expect(new VkAdsClient(CREDS).verify()).resolves.toEqual({ ok: false, reason: 'unavailable' });
    }
    // и сбой самого выпуска токена (5xx / таймаут)
    mocked.post.mockReset();
    mocked.post.mockRejectedValue(axiosError(undefined, {}, 'ECONNABORTED'));
    await expect(new VkAdsClient(CREDS).verify()).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });

  it('token_limit_exceeded и после чистки — unavailable, а не bad_key', async () => {
    mocked.post
      .mockRejectedValueOnce(axiosError(400, { error: 'token_limit_exceeded' }))
      .mockResolvedValueOnce({ data: {} }) // token/delete.json
      .mockRejectedValueOnce(axiosError(400, { error: 'token_limit_exceeded' }));
    await expect(new VkAdsClient(CREDS).verify()).resolves.toEqual({ ok: false, reason: 'unavailable' });
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it('параллельные get() на холодном кэше — выпуск токена ровно один', async () => {
    let release: (v: any) => void = () => undefined;
    mocked.post.mockImplementation(() => new Promise((res) => { release = res; }));
    mocked.get.mockResolvedValue({ data: { ok: 1 } });
    const c = new VkAdsClient(CREDS);
    const all = Promise.all([c.get('/a.json'), c.get('/b.json'), c.get('/c.json')]);
    await new Promise((r) => setImmediate(r));
    release(tokenOk());
    await all;
    expect(mocked.post).toHaveBeenCalledTimes(1);
    expect(mocked.get).toHaveBeenCalledTimes(3);
  });

  it('параллельные 401 — один перевыпуск на всех', async () => {
    mocked.post.mockResolvedValueOnce(tokenOk('old')).mockResolvedValueOnce(tokenOk('new'));
    mocked.get.mockImplementation(async (u: string, cfg: any) => {
      if (!u.includes('warm') && cfg.headers.Authorization === 'Bearer old') throw axiosError(401);
      return { data: { ok: 1 } };
    });
    const c = new VkAdsClient(CREDS);
    await c.get('/warm.json').catch(() => undefined); // греем кэш токеном old
    await Promise.all([c.get('/a.json'), c.get('/b.json'), c.get('/c.json')]);
    expect(mocked.post).toHaveBeenCalledTimes(2);
  });

  it('ключи не попадают в текст брошенной ошибки и в логи', async () => {
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) =>
      jest.spyOn(require('@nestjs/common').Logger.prototype, m).mockImplementation((...a: any[]) => {
        logs.push(a.map(String).join(' '));
      }),
    );
    const scenarios: Array<() => void> = [
      () => mocked.post.mockRejectedValue(axiosError(400, { error: 'invalid_client' })),
      () => mocked.post.mockRejectedValue(axiosError(500)),
      () => {
        mocked.post.mockResolvedValue(tokenOk());
        mocked.get.mockRejectedValue(axiosError(403));
      },
    ];
    for (const arrange of scenarios) {
      jest.resetAllMocks();
      arrange();
      let thrown: any;
      try {
        await new VkAdsClient(CREDS).get('/a.json');
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeDefined();
      const dump = [
        String(thrown),
        thrown.message,
        thrown.stack,
        JSON.stringify(thrown),
        JSON.stringify(thrown, Object.getOwnPropertyNames(thrown)),
        require('util').inspect(thrown, { depth: 10 }),
      ].join('\n');
      for (const secret of [CREDS.clientSecret, CREDS.clientId, 'client_secret=', 'leaked-token']) {
        expect(dump).not.toContain(secret);
      }
      expect(thrown.cause).toBeUndefined();
    }
    for (const secret of [CREDS.clientSecret, CREDS.clientId, 'client_secret=']) {
      expect(logs.join('\n')).not.toContain(secret);
    }
    spies.forEach((s) => s.mockRestore());
  });
});

describe('vkErrorReason', () => {
  it('разбор причин', () => {
    expect(vkErrorReason(401, {})).toBe('bad_key');
    expect(vkErrorReason(400, { error: 'invalid_client' })).toBe('bad_key');
    expect(vkErrorReason(400, { error: 'token_limit_exceeded' })).toBe('unavailable');
    expect(vkErrorReason(403, {})).toBe('no_rights');
    expect(vkErrorReason(429, {})).toBe('unavailable');
    expect(vkErrorReason(500, {})).toBe('unavailable');
    expect(vkErrorReason(0, null)).toBe('unavailable');
    expect(vkErrorReason(400, 'мусор')).toBe('unavailable');
  });
});
