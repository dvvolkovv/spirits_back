import * as fs from 'fs';
import * as path from 'path';
import { CHANNEL_TOOL_TOKEN_TTL_SECONDS, CHANNEL_TURN_DEADLINE_MS } from './relay-budget';

describe('потолок хода внешнего канала и срок токенов его инструментов', () => {
  // Токен, истёкший раньше хода, в конце долгого хода (юридические — 20–25
  // минут) отнимает у ассистента инструменты. Связь чисел — здесь, а не в
  // комментарии: два числа, выбранные порознь, разъезжаются молча.
  it('срок токенов длиннее потолка хода', () => {
    expect(CHANNEL_TOOL_TOKEN_TTL_SECONDS * 1000).toBeGreaterThan(CHANNEL_TURN_DEADLINE_MS);
  });

  // Ход Telegram считается в activeStreams, а scripts/deploy.sh
  // (wait_for_streams_drain) ждёт живые ходы не дольше STREAM_DRAIN_SECONDS —
  // по умолчанию 1800 с. Ход дольше — и выкат падает «ходы так и не
  // закончились». Число — из самого скрипта: своё здесь отстало бы от него.
  it('потолок хода меньше ожидания живых ходов в deploy.sh', () => {
    const deploy = fs.readFileSync(path.join(__dirname, '../../scripts/deploy.sh'), 'utf8');
    const m = /STREAM_DRAIN_SECONDS:-(\d+)/.exec(deploy);
    if (!m) throw new Error('scripts/deploy.sh: не найдено значение по умолчанию STREAM_DRAIN_SECONDS:-<секунды>');
    expect(CHANNEL_TURN_DEADLINE_MS).toBeLessThan(Number(m[1]) * 1000);
  });

  // signProductToolToken принимает только целое число секунд больше нуля; а
  // токен уходит за периметр — заметно короче суток.
  it('срок — целое число секунд, заметно короче суток', () => {
    expect(Number.isInteger(CHANNEL_TOOL_TOKEN_TTL_SECONDS)).toBe(true);
    expect(CHANNEL_TOOL_TOKEN_TTL_SECONDS).toBeLessThan(24 * 60 * 60);
  });

  // По исходнику, как у RELAY_TURN_BUDGET_MS (relay-budget.spec.ts): свой
  // литерал в chat.service и есть та поломка, от которой константа вынесена.
  it('chat.service берёт потолок хода отсюда, а не держит свой литерал', () => {
    const src = fs.readFileSync(path.join(__dirname, '../chat/chat.service.ts'), 'utf8');
    expect(src).toMatch(/import \{[^}]*\bCHANNEL_TURN_DEADLINE_MS\b[^}]*\} from '\.\.\/common\/relay-budget'/);
    expect(src).not.toMatch(/CHANNEL_TURN_DEADLINE_MS\s*=/);
  });
});
