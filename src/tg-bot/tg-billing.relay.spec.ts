import { TgBillingService } from './tg-billing.service';
import { CASH_TOKENS_PER_USD } from '../common/billing-rates';

describe('списание хода релея', () => {
  const b = Object.create(TgBillingService.prototype) as TgBillingService;
  it('токены хода как есть, озвучка — по курсу живых денег', () => {
    expect(b.tokensForRelayTurn(720, 0)).toBe(720);
    expect(b.tokensForRelayTurn(720, 0.01)).toBe(720 + Math.ceil(0.01 * CASH_TOKENS_PER_USD));
  });
  it('отрицательное или NaN — ноль, а не списание вверх ногами', () => {
    expect(b.tokensForRelayTurn(-5, 0)).toBe(0);
    expect(b.tokensForRelayTurn(Number.NaN, 0)).toBe(0);
    // NaN в озвучке не должен превращать всё списание в NaN: deduct отдал бы
    // его в consume_user_tokens.
    expect(b.tokensForRelayTurn(720, Number.NaN)).toBe(720);
    expect(b.tokensForRelayTurn(720, -0.01)).toBe(720);
  });
});
