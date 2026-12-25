import { outputFileLines, parseLinkLine } from './relay-links';

describe('parseLinkLine', () => {
  it('разбирает собственную строку бэка', () => {
    const [l] = outputFileLines([{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }], 'https://r.linkeon.io');
    expect(parseLinkLine(l)).toEqual({ name: 'plan.xlsx', url: 'https://r.linkeon.io/files/abc/plan.xlsx' });
  });

  it('чужая строка — null', () => {
    expect(parseLinkLine('Скачать тут: https://x')).toBeNull();
  });
});
