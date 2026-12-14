import 'reflect-metadata';
import axios from 'axios';
import { Logger } from '@nestjs/common';
import { MiscService } from './misc.service';
import { isUserSideToolError } from '../problem-report/problem-classify';

/**
 * 30.11.2026, алерт «Кира: не получилось изменить картинку — Модель не вернула
 * изображение»: у одного пользователя не прошла ни одна правка (три 13.11, две
 * 30.11), у остальных в те же дни правки шли. Gemini отвечает 200 без картинки.
 * У генерации на это ретрай, причина в логе и в тексте ошибки (по ней
 * классификатор отделяет модерацию от сбоя), а правка и склейка причину
 * выбрасывали: в логе ни строки, отказ модерации уходил в поддержку сбоем,
 * случайный пустой ответ не повторялся.
 */

const SRC = `data:image/png;base64,${Buffer.from('src').toString('base64')}`;
const SRC2 = `data:image/jpeg;base64,${Buffer.from('src2').toString('base64')}`;

const withImage = () => ({
  data: { candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData: { mimeType: 'image/png', data: Buffer.from('edited').toString('base64') } }] } }] },
});
const noImage = (finishReason: string) => ({ data: { candidates: [{ finishReason, content: { parts: [] } }] } });
const blocked = (blockReason: string) => ({ data: { promptFeedback: { blockReason } } });

function makeService() {
  const pg = {
    query: jest.fn(async (sql: string) => {
      if (/SELECT tokens FROM ai_profiles_consolidated/.test(sql)) return { rows: [{ tokens: 100000 }] };
      return { rows: [] };
    }),
  };
  const storage = { upload: jest.fn(async () => 'https://my.linkeon.io/smm-media/linkeon-assets/images/out.png') };
  const svc = new MiscService(null as any, pg as any, storage as any, null as any, null as any);
  return { svc, pg };
}

const charges = (pg: { query: jest.Mock }) =>
  pg.query.mock.calls.filter((c: any[]) => /consume_user_tokens|UPDATE ai_profiles_consolidated/.test(String(c[0]))).length;

async function errorOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e: any) {
    return String(e?.message ?? e);
  }
  throw new Error('ожидали отказ');
}

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.GOOGLE_AI_API_KEY;
  process.env.GOOGLE_AI_API_KEY = 'test-key';
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.GOOGLE_AI_API_KEY;
  else process.env.GOOGLE_AI_API_KEY = savedKey;
  jest.restoreAllMocks();
});

describe('правка картинки: Gemini ответил без картинки', () => {
  it('пустой ответ повторяется: со второй попытки правка проходит, списание одно', async () => {
    const post = jest.spyOn(axios, 'post')
      .mockResolvedValueOnce(noImage('IMAGE_OTHER') as any)
      .mockResolvedValueOnce(withImage() as any);
    const { svc, pg } = makeService();
    const r = await svc.editImage('u-1', { prompt: 'удлини волосы', sourceImageUrl: SRC });
    expect(r.images[0].url).toBe('https://my.linkeon.io/smm-media/linkeon-assets/images/out.png');
    expect(post).toHaveBeenCalledTimes(2);
    expect(charges(pg)).toBe(1);
  });

  it('причина без модерации — в логе и в тексте ошибки, для поддержки это сбой; токены не списаны', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(noImage('IMAGE_OTHER') as any);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc, pg } = makeService();
    const msg = await errorOf(svc.editImage('u-1', { prompt: 'удлини волосы', sourceImageUrl: SRC }));
    expect(msg).toMatch(/^Модель не вернула изображени[йея] \(IMAGE_OTHER\)/);
    expect(isUserSideToolError(msg)).toBe(false);
    expect(post).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls.some((c) => /IMAGE_OTHER/.test(String(c[0])))).toBe(true);
    expect(charges(pg)).toBe(0);
  });

  it.each([
    ['фото на входе заблокировано', blocked('PROHIBITED_CONTENT'), 'PROHIBITED_CONTENT'],
    ['ответ заблокирован', noImage('IMAGE_PROHIBITED_CONTENT'), 'IMAGE_PROHIBITED_CONTENT'],
    ['модерация картинки', noImage('IMAGE_SAFETY'), 'IMAGE_SAFETY'],
  ])('%s — причина в тексте, это отказ по запросу, а не сбой сервиса', async (_name, resp, reason) => {
    jest.spyOn(axios, 'post').mockResolvedValue(resp as any);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc, pg } = makeService();
    const msg = await errorOf(svc.editImage('u-1', { prompt: 'удлини волосы', sourceImageUrl: SRC }));
    expect(msg).toContain(`(${reason})`);
    expect(isUserSideToolError(msg)).toBe(true);
    expect(charges(pg)).toBe(0);
    // Бэклог fd1fcd33: «измените промпт» при модерации — ложный совет.
    expect(msg).toContain('повтор и переформулировка не помогут');
    expect(msg).toContain('без нейросети');
    expect(msg).not.toContain('измените промпт');
  });

  it('сбой без модерации — по-прежнему «попробуйте ещё раз»', async () => {
    jest.spyOn(axios, 'post').mockResolvedValue(noImage('IMAGE_OTHER') as any);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc } = makeService();
    const msg = await errorOf(svc.editImage('u-1', { prompt: 'удлини волосы', sourceImageUrl: SRC }));
    expect(msg).toContain('Попробуйте ещё раз');
    expect(msg).not.toContain('не помогут');
  });
});

describe('склейка картинок: Gemini ответил без картинки', () => {
  it('пустой ответ повторяется, причина — в тексте ошибки', async () => {
    const post = jest.spyOn(axios, 'post')
      .mockResolvedValueOnce(noImage('IMAGE_RECITATION') as any)
      .mockResolvedValueOnce(withImage() as any);
    const { svc } = makeService();
    await svc.composeImage('u-1', { prompt: 'посади на этот фон', sourceImageUrls: [SRC, SRC2] });
    expect(post).toHaveBeenCalledTimes(2);

    post.mockReset().mockResolvedValue(blocked('PROHIBITED_CONTENT') as any);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const msg = await errorOf(svc.composeImage('u-1', { prompt: 'посади на этот фон', sourceImageUrls: [SRC, SRC2] }));
    expect(msg).toContain('(PROHIBITED_CONTENT)');
    expect(isUserSideToolError(msg)).toBe(true);
  });
});
