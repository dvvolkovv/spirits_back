/**
 * Ход через релей подключён в графе Nest — тем же способом, что
 * shorts.module.spec.ts: scan + instance loader, без onModuleInit (ни базы, ни
 * Telegram, ни .env). relayTurn стоит в TgBotService как @Optional: разрыв
 * графа там прошёл бы молча, и бот тихо остался бы на старом пути.
 */
import { NestContainer } from '@nestjs/core/injector/container';
import { InstanceLoader } from '@nestjs/core/injector/instance-loader';
import { Injector } from '@nestjs/core/injector/injector';
import { DependenciesScanner } from '@nestjs/core/scanner';
import { GraphInspector } from '@nestjs/core/inspector/graph-inspector';
import { MetadataScanner } from '@nestjs/core/metadata-scanner';
import { ChatModule } from '../chat/chat.module';
import { ChatService } from '../chat/chat.service';
import { TgBotModule } from './tg-bot.module';
import { TgBotService } from './tg-bot.service';
import { TgRelaySettings } from './tg-relay-settings';
import { TgRelayTurnService } from './tg-relay-turn.service';

jest.setTimeout(120000);

async function buildGraph(root: any): Promise<NestContainer> {
  const container = new NestContainer();
  const graphInspector = new GraphInspector(container);
  const scanner = new DependenciesScanner(container, new MetadataScanner(), graphInspector);
  await scanner.scan(root);
  const loader = new InstanceLoader(container, new Injector(), graphInspector);
  await loader.createInstancesOfDependencies();
  return container;
}

function find(container: NestContainer, cls: any): any {
  for (const [, mod] of container.getModules()) {
    const p = mod.providers.get(cls) || mod.controllers.get(cls);
    if (p && p.instance) return p.instance;
  }
  return undefined;
}

/** Экземпляр провайдера именно из этого модуля — а не первый попавшийся. */
function findIn(container: NestContainer, moduleCls: any, cls: any): any {
  for (const [, mod] of container.getModules()) {
    if (mod.metatype === moduleCls) return mod.providers.get(cls)?.instance;
  }
  return undefined;
}

describe('модуль бота: ход через релей подключён в графе DI', () => {
  let container: NestContainer;
  beforeAll(async () => {
    const { AppModule } = require('../app.module');
    container = await buildGraph(AppModule);
  });

  it('бот получает TgRelayTurnService — @Optional не прячет разрыв графа', () => {
    const relayTurn = find(container, TgBotService).relayTurn;
    expect(relayTurn).toBeInstanceOf(TgRelayTurnService);
    expect(relayTurn.settings).toBeInstanceOf(TgRelaySettings);
    expect(relayTurn.timezones).toBeInstanceOf(require('../common/services/timezone.service').TimezoneService);
  });

  it('ход идёт через тот же ChatService, что у ChatModule (общий учёт ходов с вебом)', () => {
    const chat = findIn(container, ChatModule, ChatService);
    expect(chat).toBeInstanceOf(ChatService);
    expect(find(container, TgBotService).relayTurn.chat).toBe(chat);
  });

  // Оба места — @Optional: без сторожа карточки молча не приходили бы, а инструмент молча отказывал.
  it('карточки календаря: сервис у бота, переключатель — у точки инструментов Linkeon', () => {
    const { TgCalendarCardsService } = require('./tg-calendar-cards.service');
    const { McpController } = require('../mcp/mcp.controller');
    const { CalendarService } = require('../calendar/calendar.service');
    const cards = find(container, TgBotService).calendarCards;
    expect(cards).toBeInstanceOf(TgCalendarCardsService);
    expect(cards.calendar).toBeInstanceOf(CalendarService);
    expect(find(container, McpController).settings).toBeInstanceOf(TgRelaySettings);
  });

  it('напоминания: отправщик собран и подключён к боту', () => {
    const { ReminderDispatchService } = require('./reminder-dispatch.service');
    const { ReminderTargetService } = require('../calendar/reminder-target.service');
    const { PushService } = require('../push/push.service');
    const d = find(container, TgBotService).reminderDispatch;
    expect(d).toBeInstanceOf(ReminderDispatchService);
    expect(d).toBe(find(container, ReminderDispatchService));
    expect(d.target).toBeInstanceOf(ReminderTargetService);
    expect(d.push).toBeInstanceOf(PushService);
    expect(d.relayTurn).toBe(find(container, TgBotService).relayTurn);
    // Расписание: без него сервис собран, но напоминаний не шлёт никто.
    expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', ReminderDispatchService.prototype.tick)).toMatchObject({ cronTime: expect.any(String) });
  });

  it('без ChatModule в imports бота граф ломается — проверка не резиновая', async () => {
    const { AppModule } = require('../app.module');
    const imports = Reflect.getMetadata('imports', TgBotModule);
    const saved = [...imports];
    const at = imports.findIndex((m: any) => m?.name === 'ChatModule');
    expect(at).toBeGreaterThanOrEqual(0);
    imports.splice(at, 1);
    try {
      await expect(buildGraph(AppModule)).rejects.toThrow(/TgRelayTurnService|ChatService/);
    } finally {
      imports.splice(0, imports.length, ...saved);
    }
  });
});

describe('старт бота: миграция 005 и предупреждение без relayTurn', () => {
  /** Сервис без конструктора: миграции и уборка папок подменены — ни базы, ни диска. */
  function make(relayTurn?: unknown) {
    const svc: any = Object.create(TgBotService.prototype);
    svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    svc.applyMigration = jest.fn(async () => {});
    svc.pruneWorkspaces = jest.fn(async () => {});
    svc.relayTurn = relayTurn;
    return svc;
  }
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('005_tg_bot_settings.sql — после 004', async () => {
    const svc = make({});
    await svc.onModuleInit();
    const files = svc.applyMigration.mock.calls.map((c: any[]) => c[0]);
    expect(files.indexOf('005_tg_bot_settings.sql')).toBe(files.indexOf('004_tg_bot_answer_watch.sql') + 1);
  });

  it('без relayTurn — предупреждение, с ним — тишина', async () => {
    const warned = (svc: any) => svc.logger.warn.mock.calls.some(([m]: any[]) => /TgRelayTurnService не подставлен/.test(m));
    const without = make(undefined);
    await without.onModuleInit();
    expect(warned(without)).toBe(true);
    const withIt = make({});
    await withIt.onModuleInit();
    expect(warned(withIt)).toBe(false);
  });
});
