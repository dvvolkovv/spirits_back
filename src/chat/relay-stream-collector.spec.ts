import { RelayStreamCollector } from './relay-stream-collector';

const line = (ev: any) => `data: ${JSON.stringify(ev)}\n`;

describe('RelayStreamCollector', () => {
  it('текст, шаг работы, файлы и расход; строка может прийти кусками', () => {
    const tools: string[] = [];
    const c = new RelayStreamCollector((t) => tools.push(t));
    const all =
      line({ type: 'delta', text: 'Собираю таблицу.' }) +
      line({ type: 'tool', tool: 'Bash', input: 'python make.py' }) +
      line({ type: 'delta', text: 'Готово.' }) +
      line({
        type: 'done', costUsd: 0.5, turnCostUsd: 0.1,
        usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0 },
        outputFiles: [{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }, { name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }],
      });
    c.feed(all.slice(0, 17));
    c.feed(all.slice(17));
    c.end();
    expect(tools).toEqual(['Bash']);
    expect(c.text()).toContain('Собираю таблицу.');
    expect(c.text()).toContain('Готово.');
    expect(c.gotDone).toBe(true);
    expect(c.failed).toBe(false);
    expect(c.costUsd).toBe(0.5);
    expect(c.usage.input).toBe(1000);
    expect(c.outputFiles).toEqual([{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }]);
    expect(c.dones).toHaveLength(1);
  });

  it('result берётся, только если текста не было; notice идёт в текст', () => {
    const a = new RelayStreamCollector();
    a.feed(line({ type: 'result', text: 'итог' }) + line({ type: 'done' }));
    a.end();
    expect(a.text()).toBe('итог');

    const b = new RelayStreamCollector();
    b.feed(line({ type: 'delta', text: 'ответ' }) + line({ type: 'result', text: 'ответ' }) + line({ type: 'notice', text: 'Ответила запасная модель.' }));
    b.end();
    expect(b.text()).not.toMatch(/ответответ/);
    expect(b.text()).toContain('Ответила запасная модель.');
  });

  it('done с failed и запасной моделью', () => {
    const c = new RelayStreamCollector();
    c.feed(line({ type: 'done', failed: true, provider: 'kimi', fallback: true }));
    c.end();
    expect(c.failed).toBe(true);
    expect(c.failReason).toBe('unknown');
    expect(c.fallback).toBe(true);
  });

  it('хвост без перевода строки дочитывается в end(); мусорные строки пропускаются', () => {
    const c = new RelayStreamCollector();
    c.feed('data: {битый json}\n: ping\ndata: null\n');
    c.feed(`data: ${JSON.stringify({ type: 'delta', text: 'хвост' })}`);
    c.end();
    expect(c.text()).toBe('хвост');
  });

  it('сбой колбэка шага работы не роняет разбор', () => {
    const c = new RelayStreamCollector(() => { throw new Error('статус не обновился'); });
    c.feed(line({ type: 'tool', tool: 'Write' }) + line({ type: 'delta', text: 'ок' }));
    c.end();
    expect(c.text()).toContain('ок');
  });
});
