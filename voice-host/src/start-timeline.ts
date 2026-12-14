/**
 * Первые секунды звонка — одной строкой лога.
 *
 * Бэклог f1f04ce5 (14.12.2026): люди кладут трубку в первые секунды, а по
 * базе тишину не измерить — started_at звонка ставится до старта агента, ts
 * реплики пишется после того, как она доиграла. Строка даёт, через сколько
 * от задания вошёл человек и сколько он слушал тишину до первого звука.
 */
export class StartTimeline {
  private humanAt: number | null = null;
  private spokeAt: number | null = null;

  constructor(private readonly jobAt: number) {}

  /** Человек в комнате; считается первый вход. */
  human(at: number): void {
    if (this.humanAt === null) this.humanAt = at;
  }

  /** Ассистент заговорил. Строка — только на первую речь, дальше null. */
  speaking(at: number): string | null {
    if (this.spokeAt !== null) return null;
    this.spokeAt = at;
    const sec = (ms: number) => (ms / 1000).toFixed(1);
    const human = this.humanAt === null
      ? 'человека в комнате ещё нет'
      : `человек вошёл +${sec(this.humanAt - this.jobAt)} с, тишина после входа ${sec(at - this.humanAt)} с`;
    return `[старт] первая речь +${sec(at - this.jobAt)} с от задания; ${human}`;
  }
}
