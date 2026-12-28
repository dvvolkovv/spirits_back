import { Injectable } from '@nestjs/common';
import { localToInstant } from '../common/timezone';
import { TalerIdCalendarConnector } from '../talerid/talerid-calendar.connector';
import { TaskState } from './calendar.types';
import { CalendarService } from './calendar.service';
import { LinkeonTasksService } from './linkeon-tasks.service';
import { Reminder } from './reminders.service';

/**
 * Дело, о котором напоминание, — где бы оно ни лежало. Перед отправкой сверяемся с ним: его могли
 * закрыть, снять, перенести или переименовать в кабинете, лаунчере или самом Taler ID.
 */
@Injectable()
export class ReminderTargetService {
  constructor(
    private readonly tasks: LinkeonTasksService,
    private readonly talerid: TalerIdCalendarConnector,
    private readonly calendar: CalendarService,
  ) {}

  /** null — сверять не с чем (встреча) или узнать не удалось. */
  async state(r: Reminder): Promise<TaskState | null> {
    if (!r.refUid || r.source === 'linkeon_event') return null;
    const day = this.dayKey(r, r.occurrence.slice(0, 10));
    return r.source === 'talerid_task' ? this.talerid.taskState(r.userId, r.refUid, day) : this.tasks.getState(r.userId, r.refUid, day);
  }

  /** «Сделано»: у рутины закрывается только день из кнопки. */
  async done(r: Reminder, day: string): Promise<boolean> {
    if (!r.refUid) return false;
    const key = this.dayKey(r, day);
    if (r.source === 'talerid_task') {
      if (!(await this.talerid.setTaskStatus(r.userId, r.refUid, 'done', key)).ok) return false;
    } else {
      await this.tasks.setDone(r.userId, r.refUid, true, key);
    }
    this.calendar.onWrite?.(r.userId);
    return true;
  }

  /** Чем отмечен день рутины: у Linkeon — местная дата, у Taler ID — дата вхождения в UTC. */
  private dayKey(r: Reminder, day: string): string | undefined {
    if (!r.recurrence) return undefined;
    if (r.source !== 'talerid_task') return day;
    return localToInstant(`${day}T${r.anchor.slice(11)}`, r.tz).toISOString().slice(0, 10);
  }
}
