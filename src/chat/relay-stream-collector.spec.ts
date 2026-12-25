import { RelayStreamCollector } from './relay-stream-collector';

const line = (ev: any) => `data: ${JSON.stringify(ev)}\n`;

describe('RelayStreamCollector', () => {
  it('текст, шаг работы, файлы и расход; строка может прийти кусками', () => {
    const steps: Array<[string, string | undefined]> = [];
    const c = new RelayStreamCollector((t, input) => steps.push([t, input]));
    const all =
      line({ type: 'delta', text: 'Собираю таблицу.' }) +
      line({ type: 'tool', tool: 'Bash', input: 'python make.py' }) +
      // input не строкой — колбэк получает undefined
      line({ type: 'tool', tool: 'Write', input: { file_path: 'plan.xlsx' } }) +
      line({ type: 'delta', text: 'Готово.' }) +
      line({
        type: 'done', costUsd: 0.5, turnCostUsd: 0.1,
        usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0 },
        outputFiles: [{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }, { name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }],
      });
    c.feed(all.slice(0, 17));
    c.feed(all.slice(17));
    c.end();
    expect(steps).toEqual([['Bash', 'python make.py'], ['Write', undefined]]);
    expect(c.text()).toBe('Собираю таблицу.\n\nГотово.');
    expect(c.gotDone).toBe(true);
    expect(c.failed).toBe(false);
    expect(c.costUsd).toBe(0.5);
    expect(c.usage.input).toBe(1000);
    expect(c.outputFiles).toEqual([{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }]);
    expect(c.dones).toHaveLength(1);
  });

  it('событие text разбирается как delta', () => {
    const c = new RelayStreamCollector();
    c.feed(line({ type: 'text', text: 'до' }) + line({ type: 'tool', tool: 'Read' }) + line({ type: 'text', text: 'после' }));
    c.end();
    expect(c.text()).toBe('до\n\nпосле');
  });

  it('result берётся, только если текста не было; notice идёт в текст', () => {
    const a = new RelayStreamCollector();
    a.feed(line({ type: 'result', text: 'итог' }) + line({ type: 'done' }));
    a.end();
    expect(a.text()).toBe('итог');

    const b = new RelayStreamCollector();
    b.feed(line({ type: 'delta', text: 'ответ' }) + line({ type: 'result', text: 'ответ' }) + line({ type: 'notice', text: 'Ответила запасная модель.' }));
    b.end();
    expect(b.text()).toBe('ответ\n\nОтветила запасная модель.');
  });

  it('notice — отдельным абзацем с обеих сторон, без второго отступа', () => {
    const a = new RelayStreamCollector();
    a.feed(line({ type: 'delta', text: 'до' }) + line({ type: 'notice', text: 'Сессия очищена.' }) + line({ type: 'delta', text: 'после' }));
    a.end();
    expect(a.text()).toBe('до\n\nСессия очищена.\n\nпосле');

    const b = new RelayStreamCollector();
    b.feed(line({ type: 'notice', text: 'Сессия очищена.' }) + line({ type: 'delta', text: 'Ответ' }));
    b.end();
    expect(b.text()).toBe('Сессия очищена.\n\nОтвет');

    const c = new RelayStreamCollector();
    c.feed(line({ type: 'delta', text: 'до' }) + line({ type: 'notice', text: '\n\n_(ответ прерван)_' }));
    c.end();
    expect(c.text()).toBe('до\n\n_(ответ прерван)_');
  });

  it('done с failed и запасной моделью', () => {
    const c = new RelayStreamCollector();
    c.feed(line({ type: 'done', failed: true, provider: 'kimi', fallback: true }));
    c.end();
    expect(c.failed).toBe(true);
    expect(c.failReason).toBe('unknown');
    expect(c.fallback).toBe(true);
  });

  it('несколько done: расход суммируется, fallback липкий, файлы без повторов', () => {
    const u = (input: number, output: number) =>
      ({ input, output, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 1, webFetch: 0 });
    const c = new RelayStreamCollector();
    c.feed(
      line({ type: 'done', costUsd: 0.25, usage: u(100, 10), provider: 'kimi', fallback: true,
        outputFiles: [{ name: 'a.pdf', url: '/files/k/a.pdf' }] }) +
      line({ type: 'done', costUsd: 0.5, usage: u(200, 20), failed: true, failReason: 'max_turns',
        outputFiles: [{ name: 'a.pdf', url: '/files/k/a.pdf' }, { name: 'b.pdf', url: '/files/k/b.pdf' }] }),
    );
    c.end();
    expect(c.costUsd).toBe(0.75);
    expect(c.usage).toEqual({ input: 300, output: 30, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 2, webFetch: 0 });
    expect(c.fallback).toBe(true);
    expect(c.outputFiles).toEqual([{ name: 'a.pdf', url: '/files/k/a.pdf' }, { name: 'b.pdf', url: '/files/k/b.pdf' }]);
    expect(c.dones).toHaveLength(2);
    expect(c.failed).toBe(true);
    expect(c.failReason).toBe('max_turns');
  });

  it('хвост без перевода строки дочитывается в end(); мусорные строки пропускаются', () => {
    const c = new RelayStreamCollector();
    c.feed('data: {битый json}\n: ping\ndata: null\n');
    c.feed(`data: ${JSON.stringify({ type: 'delta', text: 'хвост' })}`);
    c.end();
    expect(c.text()).toBe('хвост');
  });

  it('событие, на котором разбор бросает, пропускается — и в feed(), и в end()', () => {
    // name, который не приводится к строке: String() в collectOutputFiles бросает TypeError.
    const bad = { type: 'done', outputFiles: [{ url: '/files/k/x.pdf', name: { toString: 1 } }] };
    const c = new RelayStreamCollector();
    expect(() => c.feed(line(bad) + line({ type: 'delta', text: 'дальше' }))).not.toThrow();
    expect(() => { c.feed(`data: ${JSON.stringify(bad)}`); c.end(); }).not.toThrow();
    expect(c.text()).toBe('дальше');
  });

  it('строка длиннее 4 МБ без перевода строки отбрасывается до следующего \\n', () => {
    const c = new RelayStreamCollector();
    // Начало delta с 4 МБ текста: без потолка конец строки дописал бы его в ответ.
    expect(() => c.feed('data: {"type":"delta","text":"' + 'x'.repeat(4 * 1024 * 1024 + 1))).not.toThrow();
    c.feed('x'.repeat(1000)); // та же строка — всё ещё пропускается
    c.feed('"}\n' + line({ type: 'delta', text: 'после' }));
    c.end();
    expect(c.text()).toBe('после');
  });

  it('сбой колбэка шага работы не роняет разбор', () => {
    const c = new RelayStreamCollector(() => { throw new Error('статус не обновился'); });
    c.feed(line({ type: 'tool', tool: 'Write' }) + line({ type: 'delta', text: 'ок' }));
    c.end();
    expect(c.text()).toContain('ок');
  });
});
