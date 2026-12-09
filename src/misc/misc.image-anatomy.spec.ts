import 'reflect-metadata';
import axios from 'axios';
import { MiscService } from './misc.service';
import { ANATOMY_GUARD, withAnatomyGuard } from './image-anatomy';

/**
 * Бэклог c5c30c48 («Затыки недели», неделя с 30.11.2026): у Киры на
 * фарфоровой балерине вышло три ноги, человек заметил сам и попросил
 * переделать. Генерация (и фон баннера) уходит в Gemini с требованием
 * анатомии; правка — нет: она меняет только то, что попросили.
 */

const withImage = () => ({
  data: { candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData: { mimeType: 'image/png', data: Buffer.from('img').toString('base64') } }] } }] },
});

function makeService() {
  const pg = {
    query: jest.fn(async (sql: string, _params?: unknown[]) => {
      if (/SELECT tokens FROM ai_profiles_consolidated/.test(sql)) return { rows: [{ tokens: 100000 }] };
      return { rows: [] };
    }),
  };
  const storage = { upload: jest.fn(async () => 'https://my.linkeon.io/smm-media/linkeon-assets/images/out.png') };
  const svc = new MiscService(null as any, pg as any, storage as any, null as any, null as any);
  return { svc, pg };
}

/** Текст, ушедший модели в первом запросе к Gemini. */
const sentText = (post: jest.SpyInstance) => String((post.mock.calls[0][1] as any).contents[0].parts[0].text);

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

describe('анатомия на сгенерированных картинках', () => {
  it('генерация: промпт человека и требование анатомии', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(withImage() as any);
    const { svc } = makeService();
    await svc.generateImage('u-1', { prompt: 'porcelain ballerina doll, full height' });
    expect(sentText(post)).toBe(`porcelain ballerina doll, full height\n\n${ANATOMY_GUARD}`);
  });

  it('в истории генераций — промпт человека, без приписки', async () => {
    jest.spyOn(axios, 'post').mockResolvedValue(withImage() as any);
    const { svc, pg } = makeService();
    await svc.generateImage('u-1', { prompt: 'porcelain ballerina doll' });
    const saved = pg.query.mock.calls.find((c: any[]) => /INSERT INTO generated_images/.test(String(c[0])));
    expect(saved).toBeDefined();
    expect(JSON.stringify(saved![1])).not.toContain('Anatomy');
  });

  it('фон баннера — тоже с требованием анатомии', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(withImage() as any);
    const { svc } = makeService();
    await svc.generateBanner('u-1', { prompt: 'family at a festive table', title: 'Скидка' }).catch(() => undefined);
    expect(sentText(post)).toContain('family at a festive table');
    expect(sentText(post)).toContain(ANATOMY_GUARD);
  });

  it('правка — без приписки: меняется только то, что попросили', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(withImage() as any);
    const { svc } = makeService();
    const src = `data:image/png;base64,${Buffer.from('src').toString('base64')}`;
    await svc.editImage('u-1', { prompt: 'make the sky orange', sourceImageUrl: src });
    const parts = (post.mock.calls[0][1] as any).contents[0].parts;
    expect(JSON.stringify(parts)).not.toContain(ANATOMY_GUARD);
  });

  it('приписка одна, даже если промпт её уже несёт', () => {
    const once = withAnatomyGuard('cat on a sofa');
    expect(withAnatomyGuard(once)).toBe(once);
  });
});
