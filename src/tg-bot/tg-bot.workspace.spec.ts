import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TgBotService } from './tg-bot.service';
import { TgRouterService } from './tg-router.service';

/**
 * ПАМЯТЬ ЧАТА НА ФАЙЛЫ.
 *
 * Инцидент 06.09.2026, владелец 70005550007 (бот «Фин директор»). Прислал xlsx
 * с реестром расходов, ассистент его разобрал — а дальше четыре хода подряд
 * отвечал агрегатами и в итоге написал пользователю прямым текстом: «Файл до
 * меня не доходит — четвёртый раз подряд. Проверил и рабочую папку, и весь
 * диск: твоего исходника нет».
 *
 * Ассистент не выдумывал. Транскрипты Claude CLI на проде
 * (~/.claude/projects/-tmp-tg-bot-71e4341e-*) показывают строку
 * «Приложенные файлы: @/tmp/tg-attach-….docx» ровно в ОДНОМ ходе из семи, а в
 * pm2-логе за тот период ноль срабатываний `attachment download failed` и
 * `skip oversized attachment` — то есть по дороге ничего не терялось.
 *
 * Причина: вложение и рабочая папка жили ровно один ход. Файл качался в
 * os.tmpdir() и удалялся в `finally`, песочница сносилась через rmSync, а в
 * `tg_bot_messages` попадал только текст — без имени файла. Следующий ход
 * получал пустую папку и историю, в которой о файле ни слова, поэтому «сделай
 * как в файле» уходило в модель без файла: быстро, дёшево и мимо задачи.
 *
 * Тесты проверяют ТРИ независимых звена памяти. Проверять одно бессмысленно:
 * файл на диске без упоминания в истории модель не найдёт, а упоминание в
 * истории без файла на диске — ровно та ложь, из-за которой ассистент
 * оправдывался перед владельцем.
 */

const cfgId = '71e4341e-8372-47a5-8d6d-79b7be17da37';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ws-spec-'));
}

function makeBotService(grammy: any): TgBotService {
  return new TgBotService(
    {} as any, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, {} as any, {} as any, grammy as any, {} as any, {} as any,
  );
}

describe('рабочая папка чата переживает ход', () => {
  let root: string;
  let prevRoot: string | undefined;

  beforeEach(() => {
    root = tmpRoot();
    prevRoot = process.env.TG_WORKSPACE_ROOT;
    process.env.TG_WORKSPACE_ROOT = root;
  });

  afterEach(() => {
    if (prevRoot === undefined) delete process.env.TG_WORKSPACE_ROOT;
    else process.env.TG_WORKSPACE_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('вложение ложится в папку чата, а не в os.tmpdir()', async () => {
    const grammy = {
      getFile: jest.fn(async () => ({ file_path: 'documents/file_7.xlsx' })),
      downloadFile: jest.fn(async () => Buffer.from('xlsx-bytes')),
    };
    const svc = makeBotService(grammy);

    const ws = (svc as any).chatWorkspace(cfgId);
    const msg = {
      document: { file_id: 'BQACAgIAAxkBAAIC', file_size: 16568, file_name: 'dds.xlsx', mime_type: 'application/vnd.ms-excel' },
    };

    const paths: string[] = await (svc as any).downloadIncomingAttachments(msg, ws);

    expect(paths).toHaveLength(1);
    // Внутри папки чата — значит следующий ход, у которого cwd тот же, его увидит.
    expect(path.dirname(paths[0])).toBe(ws);
    expect(fs.existsSync(paths[0])).toBe(true);
    // Имя сохраняем: юзер говорит «в файле dds.xlsx», модель должна найти его по имени.
    expect(path.basename(paths[0])).toBe('dds.xlsx');
  });

  it('папка одна и та же для двух ходов одного чата', () => {
    const svc = makeBotService({});
    expect((svc as any).chatWorkspace(cfgId)).toBe((svc as any).chatWorkspace(cfgId));
  });

  it('разные чаты не видят файлы друг друга', () => {
    const svc = makeBotService({});
    const a = (svc as any).chatWorkspace(cfgId);
    const b = (svc as any).chatWorkspace('3496b73f-7855-496d-801b-cda8459c2ca3');
    expect(a).not.toBe(b);
  });
});

describe('бота переподключили к другой группе: файлы прежней ей не достаются', () => {
  let root: string;
  let prevRoot: string | undefined;

  beforeEach(() => {
    root = tmpRoot();
    prevRoot = process.env.TG_WORKSPACE_ROOT;
    process.env.TG_WORKSPACE_ROOT = root;
    fs.mkdirSync(path.join(root, cfgId));
    fs.writeFileSync(path.join(root, cfgId, 'договор.docx'), 'секрет группы А');
    fs.mkdirSync(path.join(root, 'other-config'));
  });

  afterEach(() => {
    if (prevRoot === undefined) delete process.env.TG_WORKSPACE_ROOT;
    else process.env.TG_WORKSPACE_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** wasElsewhere — есть ли у конфига переписка в другом чате; бросок — база недоступна. */
  async function claimInto(wasElsewhere: () => Promise<any>) {
    const query = jest.fn(async (_sql: string, _p?: any[]) => wasElsewhere());
    const claim = { claim: jest.fn(async () => ({ ownerUserId: 'u1', configId: cfgId, displayName: 'Рома' })) };
    const grammy = { sendMessage: jest.fn(async () => ({ message_id: 1 })) };
    const svc = new TgBotService(
      { query } as any, {} as any, claim as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any, grammy as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(svc as any, 'langFor').mockResolvedValue('ru');
    await (svc as any).handleGroupClaim({ from: { id: 1 }, chat: { id: -2002, title: 'Б' } }, 'token');
    return { query, grammy };
  }
  const left = () => fs.readdirSync(root).sort();
  /** Ход новой группы файлов не видит, но сами файлы целы — под отложенным именем. */
  const expectSetAside = () => {
    expect(left()).not.toContain(cfgId);
    expect(left()).toContain('other-config');
    const aside = left().filter((n) => n.startsWith(`${cfgId}.moved-`));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, aside[0], 'договор.docx'), 'utf8')).toBe('секрет группы А');
  };

  it('другая группа — папка конфига отложена, чужие папки целы, бот поздоровался', async () => {
    const { query, grammy } = await claimInto(async () => ({ rows: [{ x: 1 }] }));
    expectSetAside();
    expect(query.mock.calls[0][1]).toEqual([cfgId, -2002]);
    expect(grammy.sendMessage).toHaveBeenCalled();
  });

  it('вернули в ту же группу — файлы на месте', async () => {
    await claimInto(async () => ({ rows: [] }));
    expect(left()).toEqual([cfgId, 'other-config'].sort());
  });

  it('проверить не удалось — откладываем: лишняя просьба прислать файл лучше чужого файла', async () => {
    const { grammy } = await claimInto(async () => { throw new Error('db down'); });
    expectSetAside();
    expect(grammy.sendMessage).toHaveBeenCalled();
  });
});

describe('чистка рабочих папок обходит и запасной корень', () => {
  const DAY = 86_400_000;
  const saved = { main: process.env.TG_WORKSPACE_ROOT, spare: process.env.TG_WORKSPACE_FALLBACK_ROOT };
  let main: string;
  let spare: string;

  /** Папка чата, где последний раз что-то меняли days дней назад. */
  const chatDir = (root: string, name: string, days: number) => {
    fs.mkdirSync(path.join(root, name));
    const f = path.join(root, name, 'a.txt');
    fs.writeFileSync(f, 'x');
    const at = new Date(Date.now() - days * DAY);
    fs.utimesSync(f, at, at);
  };

  beforeEach(() => {
    main = tmpRoot(); spare = tmpRoot();
    process.env.TG_WORKSPACE_ROOT = main;
    process.env.TG_WORKSPACE_FALLBACK_ROOT = spare;
  });
  afterEach(() => {
    for (const [key, value] of [['TG_WORKSPACE_ROOT', saved.main], ['TG_WORKSPACE_FALLBACK_ROOT', saved.spare]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  it('старые папки уходят из обоих корней, свежие остаются', async () => {
    for (const root of [main, spare]) { chatDir(root, 'old', 8); chatDir(root, 'fresh', 1); }
    await (makeBotService({}) as any).pruneWorkspaces();
    expect(fs.readdirSync(main)).toEqual(['fresh']);
    expect(fs.readdirSync(spare)).toEqual(['fresh']);
  });

  it('запасного корня нет — основной чистится как раньше', async () => {
    process.env.TG_WORKSPACE_FALLBACK_ROOT = path.join(spare, 'нет-такого');
    chatDir(main, 'old', 8);
    await (makeBotService({}) as any).pruneWorkspaces();
    expect(fs.readdirSync(main)).toEqual([]);
  });
});

describe('исходящие артефакты: только то, что сделано в этом ходе', () => {
  let dir: string;

  beforeEach(() => { dir = tmpRoot(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (name: string, mtimeMs: number) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, 'x');
    fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
    return p;
  };

  it('файл прошлого хода второй раз не отправляется', () => {
    const svc = makeBotService({});
    const turnStart = Date.now();

    write('dogovor-proshlyj-hod.docx', turnStart - 60_000);
    const fresh = write('dogovor.docx', turnStart + 1000);

    const out: string[] = (svc as any).scanSandboxOutputs(dir, turnStart, new Set());

    expect(out).toEqual([fresh]);
  });

  it('присланный юзером файл не возвращается ему эхом', () => {
    const svc = makeBotService({});
    const turnStart = Date.now();

    // Вложение пишется в ту же папку и в этом же ходе — по одному mtime его от
    // результата не отличить, поэтому входящие исключаются явным списком.
    const incoming = write('dds.xlsx', turnStart + 500);
    const produced = write('dds-svod.xlsx', turnStart + 900);

    const out: string[] = (svc as any).scanSandboxOutputs(dir, turnStart, new Set([incoming]));

    expect(out).toEqual([produced]);
  });
});

describe('история чата помнит, что файл был приложен', () => {
  it('в tg_bot_messages попадает имя файла, а не только текст', async () => {
    const calls: { sql: string; params: any[] }[] = [];
    const pg = { query: jest.fn(async (sql: string, params: any[] = []) => { calls.push({ sql, params }); return { rows: [] }; }) };
    const router = new TgRouterService(pg as any, {} as any, {} as any, {} as any, {} as any);

    await router.persistUserMessage({ id: cfgId } as any, {
      chatId: 777, msgId: 42, fromTgUserId: 275385039, fromTgUserName: 'Arman',
      text: 'Сделай таблицу исходя из данных в файле',
      isVoice: false,
      attachmentPaths: ['/srv/ws/71e4341e/dds.xlsx'],
    });

    const row = calls.find(c => /INSERT INTO tg_bot_messages/.test(c.sql));
    expect(row).toBeDefined();
    const content = String(row!.params[5]);
    // Без имени файла модель на следующем ходу не знает, что в папке лежит dds.xlsx.
    expect(content).toContain('dds.xlsx');
    expect(content).toContain('Сделай таблицу исходя из данных в файле');
  });
});
