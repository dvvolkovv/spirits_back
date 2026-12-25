import { BlockJoiner } from './block-separator';
import { RelayOutputFile, collectOutputFiles } from './chat-files/relay-links';
import { readDoneProvider } from './answer-provider';
import type { SdkUsageTotals } from './chat.service';

/**
 * Потолок недочитанной строки, в символах. Строка релея — одно событие JSON;
 * самые длинные — `done` со списком файлов и `tool` с обрезанными релеем
 * аргументами, это килобайты. Мегабайты без перевода строки — сбой потока, и
 * копить их в памяти без конца нельзя: сверх потолка буфер сбрасывается, а всё
 * до следующего `\n` пропускается. Если так пропал `done`, runChannelTurn
 * увидит ход без него (no_done): failed и 0 токенов — безопасный исход.
 */
const MAX_LINE_CHARS = 4 * 1024 * 1024;

/**
 * Разбор потока релея (строки `data: {json}`) для хода внешнего канала —
 * ChatService.runChannelTurn (спека 2026-12-25-tg-bot-via-relay, раздел 1).
 * Те же правила, что в agentReply и в ходе с вложениями (uploadAndChat):
 * разделитель после шага работы (block-separator.ts), `result` — только если
 * текста ещё не было, расход и файлы хода — из `done`. В отличие от agentReply
 * здесь есть `notice` — служебная реплика платформы для человека (её показывает
 * и ход с вложениями) — и шаг работы для статуса в чате.
 *
 * Никогда не бросает: feed() зовут прямо из обработчика потока, и исключение
 * оттуда уронило бы ход. Битое событие пропускается, как у соседей (у них
 * разбор события целиком под try/catch).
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
  /** Строка переросла MAX_LINE_CHARS — пропускаем её остаток до `\n`. */
  private skipping = false;

  /** onTool — шаг работы: имя инструмента и, если релей прислал строкой, его обрезанные аргументы. */
  constructor(private readonly onTool?: (tool: string, input?: string) => void) {}

  /** Кусок потока: последняя строка может быть неполной — ждёт следующего куска. */
  feed(chunk: string): void {
    let s = chunk;
    if (this.skipping) {
      const nl = s.indexOf('\n');
      if (nl < 0) return;
      this.skipping = false;
      s = s.slice(nl + 1);
    }
    // Делим только по переводам строки нового куска: кусок без них лишь
    // дописывается, и длинная строка не перебирается заново на каждом куске.
    const last = s.lastIndexOf('\n');
    if (last < 0) {
      this.buffer += s;
    } else {
      const lines = (this.buffer + s.slice(0, last)).split('\n');
      this.buffer = s.slice(last + 1);
      for (const l of lines) this.safeLine(l);
    }
    if (this.buffer.length > MAX_LINE_CHARS) {
      this.buffer = '';
      this.skipping = true;
    }
  }

  /** Конец потока: дочитать хвост без перевода строки. */
  end(): void {
    const tail = this.buffer;
    this.buffer = '';
    if (tail) this.safeLine(tail);
  }

  text(): string {
    return this.chunks.join('');
  }

  private safeLine(raw: string): void {
    try {
      this.line(raw);
    } catch {
      /* битое событие — пропускаем */
    }
  }

  private line(raw: string): void {
    if (!raw.startsWith('data: ')) return;
    let ev: any;
    try {
      ev = JSON.parse(raw.slice(6));
    } catch {
      return;
    }
    if (ev.type === 'delta' || ev.type === 'text') {
      if (typeof ev.text === 'string') this.chunks.push(this.joiner.text(ev.text));
    } else if (ev.type === 'notice') {
      if (typeof ev.text === 'string' && ev.text) {
        // Реплика платформы («сессия очищена», «ответ прерван») — отдельным
        // абзацем с обеих сторон: ответ в Telegram — простой текст, и без
        // отступов она склеилась бы с ответом. Если `\n\n` на стыке уже есть,
        // BlockJoiner второго не поставит. Сознательное отличие от веб-разбора
        // (там разделитель только после шага работы): текст хода Telegram не
        // сверяется с потоком в historyMerge.ts.
        this.joiner.tool();
        this.chunks.push(this.joiner.text(ev.text));
        this.joiner.tool();
      }
    } else if (ev.type === 'tool') {
      this.joiner.tool();
      if (this.onTool && typeof ev.tool === 'string') {
        // Статус в чате — вторичен: его сбой не должен стоить ответа.
        try {
          this.onTool(ev.tool, typeof ev.input === 'string' ? ev.input : undefined);
        } catch { /* ignore */ }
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
