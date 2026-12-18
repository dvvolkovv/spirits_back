import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import { VkAdsUserController } from './vk-ads-user.controller';
import { VkAdsError } from './vk-ads.client';

jest.mock('./vk-ads.client', () => {
  class VkAdsError extends Error {
    constructor(public readonly reason: string, public readonly status: number | null) {
      super(`VK Ads: ${reason}`);
      this.name = 'VkAdsError';
    }
  }
  return { VkAdsError, VkAdsClient: jest.fn(), toFailureReason: (r: string) => r };
});

const U = { userId: 'user-1' };
const running = (id: string) => ({ id, userId: 'user-1', state: 'running', vkPlanId: 48437212 } as any);

function make(live: any[] = [], stopImpl?: any) {
  const accounts = { forget: jest.fn(async () => undefined) };
  const drafts = { runningFor: jest.fn(async () => live) };
  const launcher = { stop: stopImpl ?? jest.fn(async () => undefined) };
  const ctrl = new VkAdsUserController(accounts as any, {} as any, drafts as any, launcher as any);
  return { ctrl, accounts, drafts, launcher };
}

describe('отключение кабинета, пока кампания идёт', () => {
  it('без кампаний отключение проходит как раньше', async () => {
    const { ctrl, accounts, launcher } = make([]);

    await expect(ctrl.disconnect(U, undefined)).resolves.toBeUndefined();

    expect(accounts.forget).toHaveBeenCalledWith('user-1');
    expect(launcher.stop).not.toHaveBeenCalled();
  });

  it('при идущей кампании — 409 и предложение остановить и отключить; ключи на месте', async () => {
    const { ctrl, accounts } = make([running('d1')]);

    const e: any = await ctrl.disconnect(U, undefined).catch((x: any) => x);

    expect(e).toBeInstanceOf(ConflictException);
    expect(JSON.stringify(e.response)).toMatch(/остановить/i);
    expect(accounts.forget).not.toHaveBeenCalled();
  });

  it('stopRunning=1 сначала останавливает все кампании, потом стирает ключи', async () => {
    const order: string[] = [];
    const stop = jest.fn(async () => { order.push('stop'); });
    const { ctrl, accounts } = make([running('d1'), running('d2')], stop);
    accounts.forget.mockImplementation(async () => { order.push('forget'); });

    await ctrl.disconnect(U, '1');

    expect(stop).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['stop', 'stop', 'forget']);
  });

  it('VK не ответил на остановку — ключи НЕ стираются: иначе кампания тратит, а мы слепы', async () => {
    const stop = jest.fn(async () => { throw new VkAdsError('unavailable' as any, 503); });
    const { ctrl, accounts } = make([running('d1')], stop);

    await expect(ctrl.disconnect(U, '1')).rejects.toBeTruthy();

    expect(accounts.forget).not.toHaveBeenCalled();
  });

  it('ключ уже отозван в VK — отключаем, потому что остановить мы всё равно не можем', async () => {
    const stop = jest.fn(async () => { throw new VkAdsError('bad_key' as any, 401); });
    const { ctrl, accounts } = make([running('d1')], stop);

    await expect(ctrl.disconnect(U, '1')).resolves.toBeUndefined();

    expect(accounts.forget).toHaveBeenCalledWith('user-1');
  });
});
