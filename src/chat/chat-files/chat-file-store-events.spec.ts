import * as fs from 'fs';
import * as path from 'path';
import { ChatFileStore, copyFailReason } from './chat-file-store';
import { storeRelayLinks } from './relay-links';

describe('copyFailReason', () => {
  it.each([
    ['Access Denied.', 'access_denied'],
    ['ответ больше допустимого (104857600 байт)', 'too_large'],
    ['сервер ответил кодом 404', 'not_found'],
    ['превышено время ожидания (30 с)', 'timeout'],
    ['бюджет хода исчерпан', 'timeout'],
    ['копия не уложилась в свои сроки — место отдано другим', 'timeout'],
    ['соединение оборвалось', 'other'],
  ])('%s → %s', (msg, want) => {
    expect(copyFailReason(new Error(msg))).toBe(want);
  });
});

describe('ChatFileStore.persist: события для статистики', () => {
  const make = () => {
    const events = { track: jest.fn() };
    const store = new ChatFileStore({} as any, events as any);
    jest.spyOn(store, 'persistOne')
      .mockResolvedValueOnce('https://pub/linkeon-chat-files/x/a.pdf')
      .mockRejectedValueOnce(new Error('сервер ответил кодом 404'));
    return { store, events };
  };
  const URLS = ['https://r.linkeon.io/files/k/a.pdf', 'https://r.linkeon.io/files/k/b.pdf'];

  it('с владельцем хода — chat_file_stored и chat_file_copy_failed с причиной', async () => {
    const { store, events } = make();
    await store.persist(URLS, { userId: 'u-1' });
    expect(events.track).toHaveBeenCalledWith('chat_file_stored', { userId: 'u-1' });
    expect(events.track).toHaveBeenCalledWith('chat_file_copy_failed', { userId: 'u-1', props: { reason: 'not_found' } });
  });

  it('без владельца (перенос старых файлов) — событий нет', async () => {
    const { store, events } = make();
    await store.persist(URLS);
    expect(events.track).not.toHaveBeenCalled();
  });
});

describe('владелец хода доходит до persist', () => {
  it('storeRelayLinks передаёт userId вместе с бюджетом', async () => {
    const store = { persist: jest.fn(async () => new Map<string, string>()) };
    await storeRelayLinks(['[Скачать a.pdf](https://r.linkeon.io/files/k/a.pdf)'], 'https://r.linkeon.io', store, () => {}, { budgetMs: 5000, userId: 'u-1' });
    expect(store.persist).toHaveBeenCalledWith(['https://r.linkeon.io/files/k/a.pdf'], { budgetMs: 5000, userId: 'u-1' });
  });

  /** Аргументы каждого вызова `<callee>(` в исходнике — до парной закрывающей скобки. */
  const callArgs = (src: string, callee: string): string[] => {
    const out: string[] = [];
    for (let at = src.indexOf(callee); at !== -1; at = src.indexOf(callee, at + 1)) {
      const start = at + callee.length;
      let depth = 1;
      let i = start;
      for (; i < src.length && depth > 0; i++) {
        if (src[i] === '(') depth++;
        else if (src[i] === ')') depth--;
      }
      out.push(src.slice(start, i - 1));
    }
    return out;
  };
  // Последний аргумент — объект опций, и в нём есть userId (сокращённо или `userId: …`).
  const passesUserId = (args: string) => /\{[^{}]*\buserId\b[^{}]*\}\s*,?\s*$/.test(args);

  it('chat.service и ручка загрузки передают userId — в каждом вызове', () => {
    const svc = fs.readFileSync(path.join(__dirname, '..', 'chat.service.ts'), 'utf8');
    const ctrl = fs.readFileSync(path.join(__dirname, '..', 'chat.controller.ts'), 'utf8');
    // Число вызовов не фиксируем: путей хода с файлами становится больше
    // (runChannelTurn — ход Telegram), а смысл один — владелец доходит до persist.
    const svcCalls = callArgs(svc, 'this.storeRelayLinks(');
    const ctrlCalls = callArgs(ctrl, 'this.chatService.storeRelayLinks(');
    expect(svcCalls.length).toBeGreaterThan(0);
    expect(ctrlCalls.length).toBeGreaterThan(0);
    for (const args of [...svcCalls, ...ctrlCalls]) expect({ args, userId: passesUserId(args) }).toEqual({ args, userId: true });
  });

  it('сторож вызовов ловит вызов без userId', () => {
    const src = 'a = await this.storeRelayLinks(outputFileLines(f, U), U, { budgetMs: b() });';
    expect(callArgs(src, 'this.storeRelayLinks(').map(passesUserId)).toEqual([false]);
    const ok = 'a = await this.storeRelayLinks(lines, U, { userId: p.userId });';
    expect(callArgs(ok, 'this.storeRelayLinks(').map(passesUserId)).toEqual([true]);
  });
});
