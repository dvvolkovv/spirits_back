import { DEFAULT_TZ } from '../timezone';
import { TimezoneService } from './timezone.service';

describe('TimezoneService: пояс человека из профиля', () => {
  const make = (row: any) => {
    const pg = { query: jest.fn(async (_sql: string, _params?: unknown[]): Promise<any> => { if (row instanceof Error) throw row; return { rows: row ? [row] : [], rowCount: 1 }; }) };
    return { pg, svc: new TimezoneService(pg as any) };
  };
  it('известный пояс — known; пустой, кривой и сбой базы — прежний пояс и known: false', async () => {
    expect(await make({ tz: 'Europe/Moscow' }).svc.forUser('u')).toEqual({ tz: 'Europe/Moscow', known: true });
    for (const row of [null, { tz: null }, { tz: 'мусор' }, new Error('db down')]) {
      expect(await make(row).svc.forUser('u')).toEqual({ tz: DEFAULT_TZ, known: false });
    }
  });
  it('set: пишет только настоящий пояс', async () => {
    const { svc, pg } = make(null);
    expect(await svc.set('u', 'Asia/Dubai')).toBe(true);
    expect(pg.query.mock.calls[0][1]).toEqual(['u', 'Asia/Dubai']);
    expect(await svc.set('u', 'Дубай')).toBe(false);
    expect(pg.query).toHaveBeenCalledTimes(1);
  });
});
