import { verifyProductToolToken } from '../products/product-tool.token';
import { productsRelayFields } from '../chat/products-relay-fields';
import { ProductsMcpController } from './products-mcp.controller';

const ctrl = Object.create(ProductsMcpController.prototype) as ProductsMcpController;
const names = (channel: any, opts: any = {}) => ctrl.listTools(channel, opts).map((t: any) => t.name);

describe('продукты в ходе Telegram через релей', () => {
  it('productsRelayFields подписывает канал telegram', () => {
    const f = productsRelayFields('u1', { client: 'telegram', scope: 'help' }, 'telegram');
    const c = verifyProductToolToken(f.products_token);
    expect(c.channel).toBe('telegram');
    expect(c.scope).toBe('help');
  });

  it('без канала — веб, как раньше', () => {
    expect(verifyProductToolToken(productsRelayFields('u1').products_token).channel).toBe('web');
  });

  it('Telegram с полными правами — набор веба', () => {
    expect(names('telegram')).toEqual(names('web'));
    expect(names('telegram')).toEqual(expect.arrayContaining(['manage_product', 'find_files', 'open_page', 'report_problem', 'linkeon_help']));
  });

  it('Telegram с правами help — справка и страница по ссылке, ничего личного', () => {
    expect(names('telegram', { scope: 'help' }).sort()).toEqual(['linkeon_help', 'open_page']);
  });

  it('веб с правами help — по-прежнему одна справка', () => {
    expect(names('web', { scope: 'help' })).toEqual(['linkeon_help']);
  });
});
