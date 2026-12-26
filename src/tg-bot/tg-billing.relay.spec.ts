import { TgBillingService } from './tg-billing.service';
import { CASH_TOKENS_PER_USD } from '../common/billing-rates';

describe('списание хода релея', () => {
  let b: TgBillingService;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    b = new TgBillingService({} as any, {} as any);
    warn = jest.spyOn((b as any).logger, 'warn').mockImplementation(() => undefined);
  });

  it('токены хода как есть, озвучка — по курсу живых денег', () => {
    expect(b.tokensForRelayTurn(720, 0)).toBe(720);
    expect(b.tokensForRelayTurn(720, 0.01)).toBe(720 + Math.ceil(0.01 * CASH_TOKENS_PER_USD));
  });

  it('ноль — законный исход (упавший ход), без предупреждения', () => {
    expect(b.tokensForRelayTurn(0, 0)).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('отрицательное или NaN — ноль, а не списание вверх ногами', () => {
    expect(b.tokensForRelayTurn(-5, 0)).toBe(0);
    expect(b.tokensForRelayTurn(Number.NaN, 0)).toBe(0);
    // NaN в озвучке не должен превращать всё списание в NaN: deduct отдал бы
    // его в consume_user_tokens.
    expect(b.tokensForRelayTurn(720, Number.NaN)).toBe(720);
    expect(b.tokensForRelayTurn(720, -0.01)).toBe(720);
  });

  // Ноль вместо кривого числа — молча это недосписание, которого никто не
  // заметит: в журнал — какое поле и какое значение.
  it('отрицательное или NaN — предупреждение с полем и значением', () => {
    b.tokensForRelayTurn(-5, 0);
    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/turnTokens=-5\b/));
    b.tokensForRelayTurn(720, Number.NaN);
    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/cashUsd=NaN\b/));
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
