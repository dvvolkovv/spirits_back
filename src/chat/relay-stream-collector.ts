import { BlockJoiner } from './block-separator';
import { RelayOutputFile, collectOutputFiles } from './chat-files/relay-links';
import { readDoneProvider } from './answer-provider';
import type { SdkUsageTotals } from './chat.service';

/**
 * Разбор потока релея (строки `data: {json}`) для хода внешнего канала —
 * ChatService.runChannelTurn (спека 2026-12-25-tg-bot-via-relay, раздел 1).
 * Те же правила, что в agentReply и в ходе с вложениями (uploadAndChat):
 * разделитель после шага работы (block-separator.ts), `result` — только если
 * текста ещё не было, расход и файлы хода — из `done`. В отличие от agentReply
 * здесь есть `notice` — служебная реплика платформы для человека (её показывает
 * и ход с вложениями) — и имя шага работы для статуса в чате.
 *
 * Сырые события `done` копятся в `dones`: стоимость хода считает RelayTurnCost
 * из chat.service.ts — импортировать его сюда значило бы замкнуть модули.
 */
export class RelayStreamCollector {
  readonly usage: SdkUsageTotals = {
    input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0,
  };
  costUsd = 0;
  failed = false;
  failReason: string | undefined;
  gotDone = false;
  /** Ход отвечала запасная модель (done.fallback) — к списанию потолок аварийного хода. */
  fallback = false;
  readonly outputFiles: RelayOutputFile[] = [];
  readonly dones: any[] = [];
  private readonly chunks: string[] = [];
  private readonly joiner = new BlockJoiner(() => this.chunks.join(''));
  private buffer = '';

  constructor(private readonly onTool?: (tool: string) => void) {}

  /** Кусок потока: последняя строка может быть неполной — ждёт следующего куска. */
  feed(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';
    for (const l of lines) this.line(l);
  }

  /** Конец потока: дочитать хвост без перевода строки. */
  end(): void {
    if (this.buffer) {
      this.line(this.buffer);
      this.buffer = '';
    }
  }

  text(): string {
    return this.chunks.join('');
  }

  private line(raw: string): void {
    if (!raw.startsWith('data: ')) return;
    let ev: any;
    try {
      ev = JSON.parse(raw.slice(6));
    } catch {
      return;
    }
    // `data: null` — не событие. У соседей такую строку глотает общий
    // try/catch вокруг разбора; здесь feed() зовут из обработчика потока, и
    // брошенное наружу исключение уронило бы ход.
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'delta' || ev.type === 'text') {
      if (typeof ev.text === 'string') this.chunks.push(this.joiner.text(ev.text));
    } else if (ev.type === 'notice') {
      if (typeof ev.text === 'string' && ev.text) this.chunks.push(this.joiner.text(ev.text));
    } else if (ev.type === 'tool') {
      this.joiner.tool();
      if (this.onTool && typeof ev.tool === 'string') {
        // Статус в чате — вторичен: его сбой не должен стоить ответа.
        try { this.onTool(ev.tool); } catch { /* ignore */ }
      }
    } else if (ev.type === 'result') {
      if (typeof ev.text === 'string' && ev.text && this.chunks.length === 0) this.chunks.push(ev.text);
    } else if (ev.type === 'done') {
      this.done(ev);
    }
  }

  private done(ev: any): void {
    this.gotDone = true;
    this.dones.push(ev);
    if (ev.failed === true) {
      this.failed = true;
      // Пустая причина — 'unknown', как в agentReply.
      this.failReason = typeof ev.failReason === 'string' && ev.failReason.length > 0 ? ev.failReason : 'unknown';
    }
    if (typeof ev.costUsd === 'number' && ev.costUsd > 0) this.costUsd += ev.costUsd;
    if (ev.usage && typeof ev.usage === 'object') {
      for (const k of Object.keys(this.usage) as (keyof SdkUsageTotals)[]) {
        const v = ev.usage[k];
        if (typeof v === 'number' && v > 0) this.usage[k] += v;
      }
    }
    // Липкий: хоть один `done` от запасной модели — ход аварийный, как у веб-хода.
    if (readDoneProvider(ev).fallback) this.fallback = true;
    collectOutputFiles(this.outputFiles, ev.outputFiles);
  }
}
