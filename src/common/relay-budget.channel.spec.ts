import * as fs from 'fs';
import * as path from 'path';
import { CHANNEL_TOOL_TOKEN_TTL_SECONDS, CHANNEL_TURN_DEADLINE_MS } from './relay-budget';

describe('потолок хода внешнего канала и срок токенов его инструментов', () => {
  // Токен, истёкший раньше хода, в конце долгого хода (юридические — 20–25
  // минут) отнимает у ассистента инструменты. Связь чисел — здесь, а не в
  // комментарии: два числа, выбранные порознь, разъезжаются молча.
  it('срок токенов выведен из потолка хода и длиннее его', () => {
    expect(CHANNEL_TOOL_TOKEN_TTL_SECONDS).toBe(CHANNEL_TURN_DEADLINE_MS / 1000 + 5 * 60);
    expect(CHANNEL_TOOL_TOKEN_TTL_SECONDS * 1000).toBeGreaterThan(CHANNEL_TURN_DEADLINE_MS);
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
