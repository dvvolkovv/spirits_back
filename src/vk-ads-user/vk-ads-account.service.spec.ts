import { ConfigService } from '@nestjs/config';
import { SecretsService } from '../products/secrets.service';
import { VkAdsAccountService, VkAdsDecryptError } from './vk-ads-account.service';

const KEY = 'ab'.repeat(32);
const CREDS = { clientId: 'cid-12345', clientSecret: 'S3CR3T-never-in-db' };

/**
 * Поддельный pg: таблица в памяти, различает запросы по первому слову.
 * Настоящий SecretsService — иначе тест шифрования проверял бы заглушку.
 */
function fakePg() {
  const rows = new Map<string, any>();
  const calls: Array<{ sql: string; params: any[] }> = [];
  const query = jest.fn(async (sql: string, params: any[] = []) => {
    calls.push({ sql, params });
    const s = sql.trim().toUpperCase();
    if (s.startsWith('INSERT') || (s.startsWith('WITH') && s.includes('INSERT INTO VK_ADS_ACCOUNTS'))) {
      const [uid, box, name] = params;
      rows.set(uid, { user_id: uid, secrets_encrypted: box, cabinet_name: name, checked_at: null, last_error: null, created_at: rows.size });
      return { rows: [] };
    }
    if (s.startsWith('UPDATE')) {
      const [uid, err] = params;
      const r = rows.get(uid);
      if (r) { r.checked_at = '2026-12-17T00:00:00Z'; r.last_error = err; }
      return { rows: [] };
    }
    if (s.startsWith('DELETE') || s.startsWith('WITH')) { rows.delete(params[0]); return { rows: [] }; }
    if (s.includes('SECRETS_ENCRYPTED')) {
      const r = rows.get(params[0]);
      return { rows: r ? [{ secrets_encrypted: r.secrets_encrypted }] : [] };
    }
    if (s.includes('CABINET_NAME')) {
      const r = rows.get(params[0]);
      return { rows: r ? [{ cabinet_name: r.cabinet_name, checked_at: r.checked_at, last_error: r.last_error }] : [] };
    }
    return { rows: [...rows.values()].map((r) => ({ user_id: r.user_id })) };
  });
  return { pg: { query } as any, rows, calls };
}

function setup() {
  const f = fakePg();
  const secrets = new SecretsService({ get: () => KEY } as unknown as ConfigService);
  return { ...f, secrets, svc: new VkAdsAccountService(f.pg, secrets) };
}

describe('VkAdsAccountService', () => {
  it('save чистит цифры и названия прежнего кабинета (CTE с DELETE по user_id), чтобы не складывать два кабинета', async () => {
    const { svc, calls } = setup();
    await svc.save('u1', CREDS, 'Второй кабинет');
    const sql = calls.map((c) => c.sql).join('\n');
    expect(sql).toMatch(/DELETE FROM vk_user_ads_stats WHERE user_id = \$1/);
    expect(sql).toMatch(/DELETE FROM vk_user_ads_meta WHERE user_id = \$1/);
    // и всё это — одним запросом с записью ключей: нет окна «ключи новые, цифры старые»
    const save = calls.find((c) => /INSERT INTO vk_ads_accounts/.test(c.sql))!;
    expect(save.sql).toMatch(/DELETE FROM vk_user_ads_stats/);
    expect(save.params[0]).toBe('u1');
  });

  it('битая коробка (ротация PRODUCT_SECRETS_KEY) — VkAdsDecryptError без ключей и текста исходной ошибки', async () => {
    const { svc, rows } = setup();
    await svc.save('u1', CREDS, null);
    rows.get('u1').secrets_encrypted = Buffer.from('garbage-not-a-box');
    const e: any = await svc.credsFor('u1').then(() => null, (x) => x);
    expect(e).toBeInstanceOf(VkAdsDecryptError);
    expect(JSON.stringify([e.message, e.stack])).not.toContain(CREDS.clientSecret);
  });

  it('сохранённые ключи читаются обратно', async () => {
    const { svc } = setup();
    await svc.save('u1', CREDS, 'Кабинет');
    expect(await svc.credsFor('u1')).toEqual(CREDS);
  });

  it('credsFor без строки — null', async () => {
    expect(await setup().svc.credsFor('nobody')).toBeNull();
  });

  it('в базу уходит шифртекст, а не ключ', async () => {
    const { svc, calls } = setup();
    await svc.save('u1', CREDS, null);
    for (const c of calls) {
      for (const p of c.params) {
        const text = Buffer.isBuffer(p) ? p.toString('latin1') : String(p);
        expect(text).not.toContain(CREDS.clientSecret);
        expect(text).not.toContain(CREDS.clientId);
      }
    }
  });

  it('чужой AAD не расшифровывается', async () => {
    const { svc, rows, secrets } = setup();
    await svc.save('u1', CREDS, null);
    const box = rows.get('u1').secrets_encrypted;
    expect(() => secrets.decrypt(box, 'vk-ads:other')).toThrow();
    expect(() => secrets.decrypt(box, 'u1')).toThrow();
    expect(secrets.decrypt(box, 'vk-ads:u1')).toEqual(CREDS);
  });

  it('коробка другого пользователя в строке — credsFor падает, а не отдаёт чужое', async () => {
    const { svc, rows } = setup();
    await svc.save('u1', CREDS, null);
    await svc.save('u2', { clientId: 'x', clientSecret: 'y' }, null);
    rows.get('u2').secrets_encrypted = rows.get('u1').secrets_encrypted;
    await expect(svc.credsFor('u2')).rejects.toThrow();
  });

  it('ошибка расшифровки не несёт ключей', async () => {
    const { svc, rows } = setup();
    await svc.save('u1', CREDS, null);
    rows.get('u1').secrets_encrypted = Buffer.alloc(60, 1);
    const err = await svc.credsFor('u1').catch((e) => e);
    expect(String(err.message)).not.toContain(CREDS.clientSecret);
  });

  it('statusFor без строки — connected:false, без полей', async () => {
    expect(await setup().svc.statusFor('nobody')).toEqual({
      connected: false, cabinetName: null, checkedAt: null, lastReason: null,
    });
  });

  it('statusFor не отдаёт ни clientId, ни clientSecret', async () => {
    const { svc } = setup();
    await svc.save('u1', CREDS, 'Кабинет');
    const status = await svc.statusFor('u1');
    expect(status.connected).toBe(true);
    expect(status.cabinetName).toBe('Кабинет');
    const dump = JSON.stringify(Object.values(status));
    expect(dump).not.toContain(CREDS.clientSecret);
    expect(dump).not.toContain(CREDS.clientId);
  });

  it('markChecked с кодом bad_key — statusFor отдаёт lastReason и ни одного поля со свободным текстом', async () => {
    const { svc } = setup();
    await svc.save('u1', CREDS, 'Кабинет');
    await svc.markChecked('u1', false, 'bad_key');
    const st = await svc.statusFor('u1');
    expect(st.lastReason).toBe('bad_key');
    expect(Object.keys(st).sort()).toEqual(['cabinetName', 'checkedAt', 'connected', 'lastReason']);
    expect(st).not.toHaveProperty('lastError');
  });

  it('markChecked не пропускает свободный текст (в рантайме типы стёрты)', async () => {
    const { svc, rows } = setup();
    await svc.save('u1', CREDS, null);
    await svc.markChecked('u1', false, `AxiosError data={"client_secret":"${CREDS.clientSecret}"}` as any);
    expect(rows.get('u1').last_error).toBe('unavailable');
    expect(JSON.stringify(await svc.statusFor('u1'))).not.toContain(CREDS.clientSecret);
  });

  it('ok стирает прежнюю причину', async () => {
    const { svc } = setup();
    await svc.save('u1', CREDS, null);
    await svc.markChecked('u1', false, 'no_rights');
    expect((await svc.statusFor('u1')).lastReason).toBe('no_rights');
    await svc.markChecked('u1', true, null);
    const st = await svc.statusFor('u1');
    expect(st.lastReason).toBeNull();
    expect(st.checkedAt).not.toBeNull();
  });

  it('markChecked без строки не падает и строку не создаёт', async () => {
    const { svc, rows } = setup();
    await expect(svc.markChecked('ghost', true, null)).resolves.toBeUndefined();
    await expect(svc.markChecked('ghost', false, 'bad_key')).resolves.toBeUndefined();
    expect(rows.size).toBe(0);
  });

  it('forget стирает строку и повторный forget безвреден', async () => {
    const { svc } = setup();
    await svc.save('u1', CREDS, null);
    await svc.forget('u1');
    expect(await svc.credsFor('u1')).toBeNull();
    expect((await svc.statusFor('u1')).connected).toBe(false);
    await expect(svc.forget('u1')).resolves.toBeUndefined();
  });

  it('forget стирает все три таблицы человека и каждую — по user_id', async () => {
    // Отключение кабинета обязано унести и цифры, и названия кампаний: иначе сводка
    // после отключения продолжит их отдавать. Одним запросом — чтобы не было
    // половинного состояния «ключи ушли, цифры остались».
    const { svc, calls } = setup();
    await svc.forget('u1');
    expect(calls).toHaveLength(1);
    const sql = calls[0].sql.replace(/\s+/g, ' ');
    for (const t of ['vk_ads_accounts', 'vk_user_ads_stats', 'vk_user_ads_meta']) {
      expect(sql).toMatch(new RegExp(`DELETE FROM ${t} WHERE user_id = \\$1`));
    }
    expect(sql).not.toMatch(/vk_ads_stats/);
    expect(calls[0].params).toEqual(['u1']);
  });

  it('connectedUserIds отдаёт только подключённых', async () => {
    const { svc } = setup();
    await svc.save('u1', CREDS, null);
    await svc.save('u2', CREDS, null);
    await svc.forget('u1');
    expect(await svc.connectedUserIds()).toEqual(['u2']);
  });

  it('migrate исполняет .sql с таблицей vk_ads_accounts', async () => {
    const { svc, pg } = setup();
    await svc.migrate();
    expect(pg.query.mock.calls[0][0]).toContain('vk_ads_accounts');
  });
});
