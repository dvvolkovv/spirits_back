import { Logger } from '@nestjs/common';
import axios from 'axios';
import type { VkAdsCreds, VkAdsFailureReason } from './vk-ads-account.service';

const API = 'https://ads.vk.com/api/v2';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
// Токен живёт у VK сутки; держим 23 часа, чтобы не упереться в протухший на границе.
const TOKEN_TTL_MS = 23 * 60 * 60 * 1000;

/**
 * Причины отказа при записи. Чтение знает три (`VkAdsFailureReason`), запись —
 * ещё четыре: кончились деньги, не годится макет, кривой черновик и упёрлись в
 * лимит обращений. Их человеку объясняют по-разному, поэтому они разные коды.
 */
export type VkWriteReason = VkAdsFailureReason | 'no_money' | 'bad_creative' | 'bad_draft' | 'rate_limited';

/** Причина записи, суженная до причин чтения: для ручек, которые знают только их. */
export function toFailureReason(reason: VkWriteReason): VkAdsFailureReason {
  return reason === 'bad_key' || reason === 'no_rights' ? reason : 'unavailable';
}

/**
 * Единственная ошибка, которая выходит из клиента. Чужой AxiosError наружу не
 * идёт никогда: в его config.data лежит тело запроса на токен вместе с
 * client_secret, а в config.headers — Bearer. Поэтому здесь только код причины,
 * HTTP-статус и фиксированный текст; ни `cause`, ни исходное сообщение не копируются.
 */
export class VkAdsError extends Error {
  constructor(
    public readonly reason: VkWriteReason,
    public readonly status: number | null,
  ) {
    super(`VK Ads: ${reason}${status ? ` (HTTP ${status})` : ''}`);
    this.name = 'VkAdsError';
  }
}

/**
 * Причина отказа по ответу VK. Неверные ключи — 401 или invalid_client/invalid_grant;
 * ключ принят, но читать нельзя — 403; всё прочее (429, 5xx, нет ответа) —
 * временная недоступность: ключи тут ни при чём, человеку нечего чинить у себя.
 */
export function vkErrorReason(status: number, body: unknown): VkAdsFailureReason {
  const code = body && typeof body === 'object' ? (body as any).error : undefined;
  // Лимит токенов — наша перегруженность слотов, а не вина ключей: раньше статуса.
  if (code === 'token_limit_exceeded') return 'unavailable';
  if (status === 401 || code === 'invalid_client' || code === 'invalid_grant') return 'bad_key';
  if (status === 403) return 'no_rights';
  return 'unavailable';
}

/**
 * Коды и сообщения из ответа VK: при отказе на запись они лежат не на верхнем
 * уровне, а внутри `fields` — у кампании, у объявления, у поля объявления
 * (проверено живыми вызовами 17.12.2026). Собираем их все, чтобы не разбирать
 * форму дерева, которая у каждого отказа своя. `seen` — от зацикленного тела.
 */
function collectCodes(body: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number): void => {
    if (!v || typeof v !== 'object' || depth > 12 || seen.has(v)) return;
    seen.add(v);
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if ((k === 'code' || k === 'message') && typeof val === 'string') out.push(val);
      else walk(val, depth + 1);
    }
  };
  walk(body, 0);
  return out;
}

/**
 * Причина отказа на запись. Порядок важен: лимит обращений — раньше всего,
 * потом разбор кодов внутри тела, и только потом статус. Иначе 400 с «не тот
 * размер картинки» стал бы безликим «кривой черновик».
 */
export function vkWriteReason(status: number, body: unknown): VkWriteReason {
  if (status === 429) return 'rate_limited';
  const codes = collectCodes(body).join(' ').toLowerCase();
  if (codes.includes('token_limit_exceeded')) return 'unavailable';
  if (/bad_width|bad_height|bad_size|bad_format|bad_image|invalid_image|image_too/.test(codes)) return 'bad_creative';
  if (/money|budget|balance|funds/.test(codes)) return 'no_money';
  if (status === 401 || /invalid_client|invalid_grant/.test(codes)) return 'bad_key';
  if (status === 403) return 'no_rights';
  if (codes.includes('validation_failed')) return 'bad_draft';
  return 'unavailable';
}

/** Статус и тело из чужой ошибки — только эти два поля, остальное (config) не трогаем. */
function statusOf(e: any): number {
  return typeof e?.response?.status === 'number' ? e.response.status : 0;
}

/**
 * Клиент VK Ads от имени произвольного кабинета: ключи приходят в конструктор,
 * process.env не читается (в отличие от src/vk-ads, который прибит к одному клиенту).
 */
export class VkAdsClient {
  private readonly log = new Logger(VkAdsClient.name);
  private token: string | null = null;
  private tokenExp = 0;
  // Выпуск в полёте: параллельные get() делят один промис, иначе каждый чеканил бы токен
  // и упирался в лимит VK (token_limit_exceeded).
  private minting: Promise<string> | null = null;

  constructor(private readonly creds: VkAdsCreds) {}

  private form(): string {
    return new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.creds.clientId,
      client_secret: this.creds.clientSecret,
    }).toString();
  }

  // Лимит одновременных токенов на клиента: при token_limit_exceeded стираем все и выпускаем заново.
  private async deleteAllTokens(): Promise<void> {
    try {
      await axios.post(`${API}/oauth2/token/delete.json`, this.form(), { headers: FORM, timeout: 15000 });
      this.log.warn('VK Ads: токены клиента удалены ради лимита активных');
    } catch (e: any) {
      // Только статус: само e несёт config.data с секретом.
      this.log.error(`VK Ads token/delete не удался (HTTP ${statusOf(e) || 'нет ответа'})`);
    }
  }

  private async postToken(): Promise<string> {
    const r = await axios.post(`${API}/oauth2/token.json`, this.form(), { headers: FORM, timeout: 15000 });
    const t = r?.data?.access_token;
    if (!t) throw new VkAdsError('unavailable', null);
    this.token = t;
    this.tokenExp = Date.now() + TOKEN_TTL_MS;
    return t;
  }

  private async mintToken(): Promise<string> {
    try {
      try {
        return await this.postToken();
      } catch (e: any) {
        if (e instanceof VkAdsError || e?.response?.data?.error !== 'token_limit_exceeded') throw e;
        await this.deleteAllTokens();
        return await this.postToken();
      }
    } catch (e: any) {
      if (e instanceof VkAdsError) throw e;
      const status = statusOf(e);
      // На выпуске токена 400 — это отказ по ключам (invalid_client), а не «сломался VK».
      const body = e?.response?.data;
      const reason: VkAdsFailureReason =
        body?.error === 'token_limit_exceeded' ? 'unavailable' : status === 400 ? 'bad_key' : vkErrorReason(status, body);
      this.log.error(`VK Ads: выпуск токена не удался — ${reason} (HTTP ${status || 'нет ответа'})`);
      throw new VkAdsError(reason, status || null);
    }
  }

  private async getToken(force = false): Promise<string> {
    if (!force && this.token && Date.now() < this.tokenExp) return this.token;
    if (!this.minting) {
      this.minting = this.mintToken().finally(() => {
        this.minting = null;
      });
    }
    return this.minting;
  }

  private async fetch(path: string, token: string): Promise<any> {
    const r = await axios.get(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 });
    return r.data;
  }

  async get<T>(path: string): Promise<T> {
    let token = await this.getToken();
    try {
      try {
        return await this.fetch(path, token);
      } catch (e: any) {
        // Токен могли отозвать (в т.ч. чужой delete-all): один перевыпуск и один повтор.
        if (statusOf(e) !== 401) throw e;
        // Если соседний запрос уже перевыпустил токен, берём его, а не чеканим ещё один.
        token = this.token && this.token !== token && Date.now() < this.tokenExp ? this.token : await this.getToken(true);
        return await this.fetch(path, token);
      }
    } catch (e: any) {
      if (e instanceof VkAdsError) throw e;
      const status = statusOf(e);
      throw new VkAdsError(vkErrorReason(status, e?.response?.data), status || null);
    }
  }

  /**
   * Один запрос на запись. Чужая ошибка здесь НЕ ловится: её ловит обёртка
   * `write`, иначе на 401 было бы некуда возвращаться за повтором.
   */
  private async send(path: string, body: unknown, token: string, form: boolean): Promise<any> {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (!form) headers['Content-Type'] = 'application/json';
    const r = await axios.post(`${API}${path}`, body as any, { headers, timeout: 30000 });
    return r.data;
  }

  /** Повтор ровно один и только на 401 — как у `get`: токен могли отозвать. */
  private async write(path: string, body: unknown, form: boolean): Promise<any> {
    let token = await this.getToken();
    try {
      try {
        return await this.send(path, body, token, form);
      } catch (e: any) {
        if (statusOf(e) !== 401) throw e;
        token = this.token && this.token !== token && Date.now() < this.tokenExp ? this.token : await this.getToken(true);
        return await this.send(path, body, token, form);
      }
    } catch (e: any) {
      if (e instanceof VkAdsError) throw e;
      const status = statusOf(e);
      throw new VkAdsError(vkWriteReason(status, e?.response?.data), status || null);
    }
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    return (await this.write(path, body, false)) as T;
  }

  /** Макет грузится отдельным multipart-запросом: полем `file`, только jpg/png. */
  async upload(file: Buffer, filename: string): Promise<{ id: number }> {
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(file)]), filename);
    const data = await this.write('/content/static.json', fd, true);
    return { id: Number(data?.id) };
  }

  /** Ссылка объявления — отдельный объект VK: строкой её не принимают (read_only_field). */
  async registerUrl(url: string): Promise<number> {
    const data = await this.write('/urls.json', { url }, false);
    return Number(data?.id);
  }

  /** Единственный переход, который тратит деньги, — `blocked → active`. Он всегда отдельным вызовом. */
  async setStatus(path: string, status: 'active' | 'blocked'): Promise<void> {
    await this.write(path, { status }, false);
  }

  async verify(): Promise<
    { ok: true; cabinetName: string | null } | { ok: false; reason: VkAdsFailureReason }
  > {
    try {
      // Право чтения доказываем самым дешёвым запросом по данным, которые нам и нужны.
      await this.get('/banners.json?limit=1');
    } catch (e: any) {
      return { ok: false, reason: e instanceof VkAdsError ? toFailureReason(e.reason) : 'unavailable' };
    }
    // Имя — украшение: не получили, всё равно успех.
    let cabinetName: string | null = null;
    try {
      const u: any = await this.get('/user.json');
      const n = u?.username ?? u?.user?.username ?? u?.additional_info?.client_name;
      cabinetName = typeof n === 'string' && n.trim() ? n.trim() : null;
    } catch {
      cabinetName = null;
    }
    return { ok: true, cabinetName };
  }
}
