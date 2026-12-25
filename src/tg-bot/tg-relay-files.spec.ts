import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RELAY_MAX_FILES, contentTypeFor, pickRelayFiles, readRelayFiles, relayFileName } from './tg-relay-files';

describe('файлы чата для хода через релей', () => {
  it('сначала вложения хода, потом папка — новые первыми, без повторов', () => {
    const picked = pickRelayFiles(
      [{ path: '/w/new.pdf', size: 10, mtimeMs: 300 }],
      [
        { path: '/w/old.txt', size: 10, mtimeMs: 100 },
        { path: '/w/new.pdf', size: 10, mtimeMs: 300 },
        { path: '/w/mid.docx', size: 10, mtimeMs: 200 },
      ],
    );
    expect(picked).toEqual(['/w/new.pdf', '/w/mid.docx', '/w/old.txt']);
  });

  it('не больше 10 файлов и 50 МБ на ход; крупный пропускается, мелкие идут дальше', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ path: `/w/${i}.txt`, size: 1, mtimeMs: i }));
    expect(pickRelayFiles([], many)).toHaveLength(RELAY_MAX_FILES);
    const big = pickRelayFiles([], [
      { path: '/w/huge.zip', size: 60 * 1024 * 1024, mtimeMs: 3 },
      { path: '/w/small.txt', size: 5, mtimeMs: 2 },
    ]);
    expect(big).toEqual(['/w/small.txt']);
  });

  it('тип по расширению', () => {
    expect(contentTypeFor('a.pdf')).toBe('application/pdf');
    expect(contentTypeFor('a.XLSX')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(contentTypeFor('a.bin')).toBe('application/octet-stream');
  });

  it('readRelayFiles читает вложения и папку чата со служебными каталогами в стороне', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgrelay-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
    fs.mkdirSync(path.join(dir, '.cache'));
    fs.writeFileSync(path.join(dir, '.cache', 'x'), 'X');
    const files = readRelayFiles([path.join(dir, 'a.txt')], dir);
    expect(files.map((f) => f.name)).toEqual(['a.txt']);
    expect(files[0].buffer.toString()).toBe('A');
    expect(files[0].contentType).toBe('text/plain');
  });

  it('имена, которые Claude CLI примет за инструкции проекта, уходят с приставкой upload-', () => {
    expect(relayFileName('CLAUDE.md')).toBe('upload-CLAUDE.md');
    expect(relayFileName('claude.MD')).toBe('upload-claude.MD');
    expect(relayFileName('CLAUDE.local.md')).toBe('upload-CLAUDE.local.md');
    expect(relayFileName('AGENTS.md')).toBe('upload-AGENTS.md');
    expect(relayFileName('.env')).toBe('upload-env');
    expect(relayFileName('.claude.json')).toBe('upload-claude.json');
    expect(relayFileName('report.pdf')).toBe('report.pdf');
    expect(relayFileName('my-claude.md')).toBe('my-claude.md');
  });

  it('readRelayFiles переименовывает такие вложения, содержимое и тип — от исходного файла', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgrelay-'));
    for (const n of ['CLAUDE.md', '.env', 'report.pdf']) fs.writeFileSync(path.join(dir, n), n);
    const files = readRelayFiles(['CLAUDE.md', '.env', 'report.pdf'].map((n) => path.join(dir, n)), null);
    expect(files.map((f) => f.name)).toEqual(['upload-CLAUDE.md', 'upload-env', 'report.pdf']);
    expect(files[0].buffer.toString()).toBe('CLAUDE.md');
    expect(files[0].contentType).toBe('text/markdown');
  });
});
