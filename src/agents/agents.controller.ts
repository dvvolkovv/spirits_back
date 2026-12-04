import { Controller, Get, Post, Body, Req, Res, UseGuards, Query } from '@nestjs/common';
import { Request, Response } from 'express';
import { AgentsService } from './agents.service';
import { JwtGuard } from '../common/guards/jwt.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { CurrentUser } from '../common/decorators/user.decorator';
import { JwtService } from '../common/services/jwt.service';

@Controller('')
export class AgentsController {
  constructor(
    private readonly agentsService: AgentsService,
    private readonly jwt: JwtService,
  ) {}

  // Только админ: отдаёт system_prompt всех ассистентов, то есть
  // внутреннюю кухню продукта. Зовётся из AdminAssistantsView.
  @Get('agent-details')
  @UseGuards(JwtGuard, AdminGuard)
  async getAgentDetails(@Res() res: Response) {
    const agents = await this.agentsService.getAgentDetails();
    return res.status(200).json(agents);
  }

  // Публичный, но токен, если пришёл, читается: выключенного ассистента
  // видят те, кто записан в его visible_to. Негодный токен — не 401, а
  // обычный список: иначе протухшая вкладка гоняла бы обновление токена
  // ради публичных данных.
  @Get('agents')
  async getAgents(@Query('lang') lang: string, @Req() req: Request, @Res() res: Response) {
    const agents = await this.agentsService.getAgents(lang, this.viewerId(req));
    res.set('Vary', 'Authorization');
    res.set('Cache-Control', 'private, no-cache');
    return res.status(200).json(agents);
  }

  private viewerId(req: Request): string | undefined {
    const auth = req.headers['authorization'];
    if (!auth?.startsWith('Bearer ')) return undefined;
    try {
      return this.jwt.verifyAccess(auth.substring(7)).userId;
    } catch {
      return undefined;
    }
  }

  @Post('change-agent')
  @UseGuards(JwtGuard)
  async changeAgent(@CurrentUser() user: any, @Body() body: { agent: string }, @Res() res: Response) {
    const result = await this.agentsService.changeAgent(user.userId, body.agent);
    return res.status(200).json(result);
  }

  // Только админ. Раньше стоял один JwtGuard, а @CurrentUser() принимался
  // и не использовался — при том, что upsertAgent пишет в ОБЩУЮ таблицу
  // agents (колонки user_id там нет). То есть любой залогиненный мог
  // перезаписать system_prompt любого ассистента для всех пользователей.
  // Зовётся из AdminAssistantsView, поэтому ограничение ничего не ломает.
  @Post('agent')
  @UseGuards(JwtGuard, AdminGuard)
  async upsertAgent(@CurrentUser() user: any, @Body() body: any, @Res() res: Response) {
    await this.agentsService.upsertAgent(body, user.userId);
    return res.status(200).json({ success: 'agent updated' });
  }
}
