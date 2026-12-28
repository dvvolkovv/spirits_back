import { Module, OnModuleInit } from '@nestjs/common';
import { AccountDeletionModule } from '../account-deletion/account-deletion.module';
import { CommonModule } from '../common/common.module';
import { TalerIdModule } from '../talerid/talerid.module';
import { CalendarService } from './calendar.service';
import { CalendarController } from './calendar.controller';
import { CalendarAccountDeletionAdapter } from './calendar-account-deletion.adapter';
import { LinkeonTasksService } from './linkeon-tasks.service';
import { LinkeonEventsService } from './linkeon-events.service';
import { RemindersService } from './reminders.service';
import { ProposalCardsStore } from './proposal-cards.store';
import { ReminderTargetService } from './reminder-target.service';
import { DayFramingStore } from './day-framing.store';

@Module({
  imports: [CommonModule, TalerIdModule, AccountDeletionModule],
  controllers: [CalendarController],
  providers: [CalendarService, LinkeonTasksService, LinkeonEventsService, RemindersService, ReminderTargetService, ProposalCardsStore, DayFramingStore, CalendarAccountDeletionAdapter],
  exports: [CalendarService, LinkeonTasksService, RemindersService, ReminderTargetService, ProposalCardsStore, DayFramingStore],
})
export class CalendarModule implements OnModuleInit {
  constructor(
    private readonly svc: CalendarService,
    private readonly linkeonTasks: LinkeonTasksService,
    private readonly linkeonEvents: LinkeonEventsService,
    private readonly reminders: RemindersService,
  ) {}
  async onModuleInit() {
    await this.svc.ensureTable();
    await this.linkeonTasks.ensureTable();
    await this.linkeonEvents.ensureTable();
    await this.reminders.ensureTable();
    // DayFramingStore мигрирует себя сам (implements OnModuleInit) — Nest вызывает
    // его onModuleInit автоматически как провайдера этого модуля, доп. вызов не нужен.
  }
}
