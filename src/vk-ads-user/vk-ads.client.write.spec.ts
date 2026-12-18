import axios from 'axios';
import { VkAdsClient, VkAdsError, vkWriteReason } from './vk-ads.client';

jest.mock('axios');
const mocked = axios as jest.Mocked<typeof axios>;

const CREDS = { clientId: 'cid-PUBLIC-123', clientSecret: 'sekret-XYZ-987' };
const tokenOk = (t = 'tok1') => ({ data: { access_token: t, expires_in: 86400 } });

/** Ошибка в форме axios: тело запроса с секретом лежит в config.data — как в жизни. */
function axiosError(status: number | undefined, data: any = {}) {
  const e: any = new Error(`Request failed with status code ${status} for client_secret=${CREDS.clientSecret}`);
  e.isAxiosError = true;
  e.config = {
    url: 'https://ads.vk.com/api/v2/ad_plans.json',
    data: `grant_type=client_credentials&client_id=${CREDS.clientId}&client_secret=${CREDS.clientSecret}`,
    headers: { Authorization: 'Bearer leaked-token' },
  };
  if (status !== undefined) e.response = { status, data };
  return e;
}

/** Ответ VK на кривое тело: вложенные fields с кодом внутри (проверено живыми вызовами 17.12). */
const validationFailed = (innerCode: string) => ({
  error: {
    code: 'validation_failed',
    message: 'Validation failed',
    fields: {
      campaigns: {
        code: 'bad_items',
        items: [{ code: 'object_validation', fields: { banners: { items: [{ fields: { content: { code: innerCode } } }] } } }],
      },
    },
  },
});

describe('VkAdsClient: запись', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('post отдаёт тело ответа и шлёт Bearer', async () => {
    mocked.post.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce({ data: { id: 42, campaigns: [{ id: 7 }] } });
    const c = new VkAdsClient(CREDS);

    await expect(c.post('/ad_plans.json', { name: 'к' })).resolves.toEqual({ id: 42, campaigns: [{ id: 7 }] });

    const [url, body, cfg] = mocked.post.mock.calls[1] as any[];
    expect(url).toBe('https://ads.vk.com/api/v2/ad_plans.json');
    expect(body).toEqual({ name: 'к' });
    expect(cfg.headers.Authorization).toBe('Bearer tok1');
  });

  it('upload шлёт multipart с полем file и возвращает id', async () => {
    mocked.post.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce({ data: { id: 136728164, variants: {} } });
    const c = new VkAdsClient(CREDS);

    await expect(c.upload(Buffer.from([1, 2, 3]), 'icon.jpg')).resolves.toEqual({ id: 136728164 });

    const [url, body] = mocked.post.mock.calls[1] as any[];
    expect(url).toBe('https://ads.vk.com/api/v2/content/static.json');
    expect(body).toBeInstanceOf(FormData);
    expect((body as FormData).get('file')).not.toBeNull();
  });

  it('registerUrl отдаёт идентификатор ссылки: строкой VK её не принимает', async () => {
    mocked.post.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce({ data: { id: 137805102 } });
    const c = new VkAdsClient(CREDS);

    await expect(c.registerUrl('https://example.ru/')).resolves.toBe(137805102);
    expect((mocked.post.mock.calls[1] as any[])[1]).toEqual({ url: 'https://example.ru/' });
  });

  it('setStatus шлёт только состояние и переживает пустой ответ 204', async () => {
    mocked.post.mockResolvedValueOnce(tokenOk()).mockResolvedValueOnce({ status: 204, data: '' });
    const c = new VkAdsClient(CREDS);

    await expect(c.setStatus('/ad_plans/48437212.json', 'active')).resolves.toBeUndefined();
    expect((mocked.post.mock.calls[1] as any[])[1]).toEqual({ status: 'active' });
  });

  it('на 401 перевыпускает токен ровно один раз и повторяет запрос', async () => {
    mocked.post
      .mockResolvedValueOnce(tokenOk('old'))
      .mockRejectedValueOnce(axiosError(401))
      .mockResolvedValueOnce(tokenOk('new'))
      .mockResolvedValueOnce({ data: { id: 1 } });
    const c = new VkAdsClient(CREDS);

    await expect(c.post('/ad_plans.json', {})).resolves.toEqual({ id: 1 });
    expect(mocked.post).toHaveBeenCalledTimes(4);
    expect((mocked.post.mock.calls[3] as any[])[2].headers.Authorization).toBe('Bearer new');
  });

  it('наружу летит только VkAdsError: ни тела запроса, ни заголовков', async () => {
    mocked.post.mockResolvedValueOnce(tokenOk()).mockRejectedValueOnce(axiosError(500));
    const c = new VkAdsClient(CREDS);

    const e: any = await c.post('/ad_plans.json', {}).catch((x: any) => x);
    expect(e).toBeInstanceOf(VkAdsError);
    const dump = `${e.message}${e.stack}${JSON.stringify(e)}${JSON.stringify(Object.getOwnPropertyNames(e).map((k) => (e as any)[k]))}`;
    expect(dump).not.toContain(CREDS.clientSecret);
    expect(dump).not.toContain('leaked-token');
  });

  it('upload: отказ VK тоже приходит как VkAdsError, а не как ошибка axios', async () => {
    mocked.post.mockResolvedValueOnce(tokenOk()).mockRejectedValueOnce(axiosError(400, validationFailed('bad_width')));
    const c = new VkAdsClient(CREDS);

    const e: any = await c.upload(Buffer.from([1]), 'i.jpg').catch((x: any) => x);
    expect(e).toBeInstanceOf(VkAdsError);
    expect(e.reason).toBe('bad_creative');
  });
});

describe('vkWriteReason', () => {
  it('429 — rate_limited', () => {
    expect(vkWriteReason(429, { remaining: { 1: 0 } })).toBe('rate_limited');
  });

  it('размер или формат макета — bad_creative', () => {
    for (const code of ['bad_width', 'bad_height', 'bad_size', 'bad_format']) {
      expect(vkWriteReason(400, validationFailed(code))).toBe('bad_creative');
    }
  });

  it('нехватка денег — no_money', () => {
    expect(vkWriteReason(400, validationFailed('not_enough_money'))).toBe('no_money');
    expect(vkWriteReason(400, validationFailed('low_balance'))).toBe('no_money');
    expect(vkWriteReason(400, validationFailed('budget_limit_too_small'))).toBe('no_money');
  });

  it('прочий validation_failed — bad_draft', () => {
    expect(vkWriteReason(400, validationFailed('required'))).toBe('bad_draft');
    expect(vkWriteReason(400, { error: { code: 'validation_failed', fields: { name: { code: 'required' } } } })).toBe('bad_draft');
  });

  it('401 — bad_key, 403 — no_rights, 5xx и нет ответа — unavailable', () => {
    expect(vkWriteReason(401, {})).toBe('bad_key');
    expect(vkWriteReason(403, {})).toBe('no_rights');
    expect(vkWriteReason(500, {})).toBe('unavailable');
    expect(vkWriteReason(0, undefined)).toBe('unavailable');
  });

  it('не уходит в бесконечность на зацикленном теле', () => {
    const body: any = { error: { code: 'validation_failed', fields: {} } };
    body.error.fields.self = body;
    expect(vkWriteReason(400, body)).toBe('bad_draft');
  });
});
