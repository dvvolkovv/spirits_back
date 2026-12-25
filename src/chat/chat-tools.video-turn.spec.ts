import { ChatToolsService } from './chat-tools';

/**
 * Видео хода — по метке хода (задача 23 плана tg-bot-via-relay): метка из
 * токена инструментов (mcp.controller.ts) доходит до VideoService.createJob и
 * ложится в video_jobs.chat_turn_id. Без метки — null: веб, как раньше.
 */
const TURN = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const DTO = { mode: 'text2video', prompt: 'кот на подоконнике' };

function make() {
  const video = { createJob: jest.fn(async () => ({ jobId: 'job-1', status: 'processing', tokensSpent: 90_000 })) };
  // misc, pg, video — по позиции конструктора; остальное generate_video не трогает.
  const svc = new ChatToolsService(
    {} as any, {} as any, video as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  return { svc, video };
}

describe('generate_video: метка хода', () => {
  it('метка из ctx уходит в createJob как chatTurnId', async () => {
    const { svc, video } = make();
    const r = await svc.executeTool('u1', 'generate_video', DTO, { turn: TURN });
    expect(video.createJob).toHaveBeenCalledWith('u1', DTO, { chatTurnId: TURN });
    expect(r).toEqual({ ok: true, kind: 'video', jobId: 'job-1', status: 'processing', tokensSpent: 90_000 });
  });

  it('без ctx — chatTurnId: null', async () => {
    const { svc, video } = make();
    await svc.executeTool('u1', 'generate_video', DTO);
    expect(video.createJob).toHaveBeenCalledWith('u1', DTO, { chatTurnId: null });
  });

  it('ctx с turn: null — chatTurnId: null', async () => {
    const { svc, video } = make();
    await svc.executeTool('u1', 'generate_video', DTO, { turn: null });
    expect(video.createJob).toHaveBeenCalledWith('u1', DTO, { chatTurnId: null });
  });
});
