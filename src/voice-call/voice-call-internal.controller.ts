import { BadRequestException, Controller, Headers, Logger, Post, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { SpecialistJobService } from './specialist-job.service';
import { VoiceCallService } from './voice-call.service';
import { VoiceDocumentService } from './voice-document.service';
import { verifyBody } from './hmac';
import { MeetingService } from '../meeting/meeting.service';
import { CalendarService } from '../calendar/calendar.service';
import { AskResult, CompletePayload, DocumentResult, NoteResult } from './voice-call.types';
import { RecallService } from '../context/recall.service';
import { RecallItem, RecallKind } from '../context/recall';

/**
 * Ручки, которые зовёт воркер linkeon-voice-host. Закрыты HMAC-подписью тела.
 *
 * Ровно та ошибка, из-за которой пришлось выпиливать dozvon: там аналогичная
 * ручка приёма записи не проверяла ничего. Здесь проверка обязательная, и без
 * секрета в окружении модуль не поднимается (см. voice-call.module.ts).
 */
@Controller('voice-call/internal')
export class VoiceCallInternalController {
  private readonly logger = new Logger(VoiceCallInternalController.name);

  constructor(
    private readonly jobs: SpecialistJobService,
    private readonly calls: VoiceCallService,
    private readonly docs: VoiceDocumentService,
    private readonly meetings: MeetingService,
    private readonly calendar: CalendarService,
    private readonly recall: RecallService,
  ) {}

  /**
   * Тело здесь — Buffer, а не разобранный объект: на этот путь в main.ts
   * навешен сырой парсер. Проверяем подпись по байтам и разбираем сами.
   */
  private parseSigned<T>(req: Request, signature: string): T {
    // Секрет читаем на КАЖДОМ запросе, а не в константе модуля: process.env
    // наполняется из .env через ConfigModule.forRoot(), который отрабатывает
    // позже вычисления module-level констант. Иначе ручка была бы мертва даже
    // при заданном секрете.
    const secret = process.env.VOICE_CALLBACK_SECRET;
    if (!secret) {
      throw new ServiceUnavailableException('voice call callbacks are not configured');
    }
    const raw: Buffer | string = (req as any).body;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
    if (!verifyBody(secret, text, signature)) {
      throw new UnauthorizedException('bad signature');
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new BadRequestException('malformed json');
    }
  }

  @Post('ask')
  async ask(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ): Promise<AskResult> {
    const body = this.parseSigned<{ callId: string; specialist: string; question: string }>(req, signature);
    const call = await this.calls.load(body.callId);
    // Звонок уже завершён/оборван — поход к Claude был бы оплачен впустую,
    // а ответ ушёл бы в несуществующую комнату.
    if (!this.calls.isActive(call)) {
      this.logger.warn(`[ask] call=${body.callId} не активен (${call.status})`);
      return { status: 'rejected', reason: 'unknown_specialist' };
    }
    return this.jobs.ask(body.callId, call.room_name, call.user_id, body.specialist, body.question);
  }

  /**
   * Свежее «сейчас и сегодня» посреди звонка.
   *
   * Возвращаем текст даже по неактивному звонку — в отличие от `ask`, здесь
   * нет ни оплаты, ни отправки в комнату, а гонка «тул вызван, пока статус
   * переключался» привела бы к беспричинному «не знаю».
   */
  @Post('schedule')
  async schedule(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ): Promise<{ text: string }> {
    const body = this.parseSigned<{ callId: string }>(req, signature);
    return { text: await this.calls.scheduleFor(body.callId) };
  }

  @Post('document')
  async document(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ): Promise<DocumentResult> {
    const body = this.parseSigned<{ callId: string; title: string; instructions: string; specialist?: string }>(req, signature);
    const call = await this.calls.load(body.callId);
    if (!this.calls.isActive(call)) {
      this.logger.warn(`[document] call=${body.callId} не активен (${call.status})`);
      return { status: 'rejected', reason: 'no_title' };
    }
    return this.docs.create(body.callId, call.room_name, call.user_id, body.title, body.instructions, body.specialist);
  }

  /**
   * Прогресс-флаш транскрипта ВО ВРЕМЯ звонка (owner 2026-09-01): воркер шлёт растущий
   * транскрипт раз в ~15с, чтобы сбой Realtime API / пересоздание сессии не потеряли уже
   * сказанное. Не финализирует и не тарифицирует — только стейджит (keep-longest).
   */
  /**
   * Заметка в «Заметки» пользователя. Отдельно от /document: документ ложится
   * в чат, заметка — туда, где человек держит заметки (спека §8.1, живой
   * звонок 10.10.2026).
   */
  @Post('note')
  async note(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ): Promise<NoteResult> {
    const body = this.parseSigned<{
      callId: string; title: string; instructions: string; append?: boolean;
    }>(req, signature);
    const call = await this.calls.load(body.callId);
    if (!this.calls.isActive(call)) {
      this.logger.warn(`[note] call=${body.callId} не активен (${call.status})`);
      return { status: 'rejected', reason: 'no_title' };
    }
    return this.docs.createNote(
      body.callId, call.room_name, call.user_id, body.title, body.instructions, body.append,
    );
  }

  /**
   * Добавить событие/дело по фразе, сказанной ВСЛУХ.
   *
   * ⚠️ До 11.10.2026 этой ручки не было, и у Романа не было инструмента добавления
   * вообще: он умел посмотреть расписание, но не записать в него. Владелец попросил его
   * в звонке добавить занятие — Роман не смог, и в логах нет даже попытки, потому что
   * вызывать было нечего.
   *
   * Разбор тот же самый, что у виджета лаунчера ({@code quickAddFromText}) — один разбор
   * на все входы: что починено для виджета, автоматически работает и голосом.
   */
  @Post('calendar-add')
  async calendarAdd(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ) {
    const body = this.parseSigned<{ callId: string; text: string }>(req, signature);
    const call = await this.calls.load(body.callId);
    if (!this.calls.isActive(call)) {
      this.logger.warn(`[calendar-add] call=${body.callId} не активен (${call.status})`);
      return { status: 'error', error: 'звонок не активен' };
    }
    const res = await this.calendar.quickAddFromText(String(call.user_id), body.text || '');
    this.logger.log(`[calendar-add] call=${body.callId} «${body.text}» → ${res.status}`);
    return res;
  }

  /**
   * Вспомнить записанное: заметки человека и резюме его прошлых разговоров.
   *
   * ⚠️ `user_id` берётся ИЗ ЗВОНКА, а не из тела запроса. Аргументом его
   * подменил бы кто угодно, у кого есть подпись воркера, — то же правило, что
   * у ходового токена MCP («пользователь из подписи, аргумента userId нет»).
   *
   * ⚠️ Запрос в лог не пишется: это слова человека о своей жизни. В логе
   * только сколько нашлось — ровно как у сборки контекста (§4.6 спеки).
   */
  @Post('recall')
  async recallMemory(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ): Promise<{ items: RecallItem[] }> {
    const body = this.parseSigned<{ callId: string; query?: string; kind?: string }>(req, signature);
    const call = await this.calls.load(body.callId);
    if (!this.calls.isActive(call)) {
      this.logger.warn(`[recall] call=${body.callId} не активен (${call.status})`);
      return { items: [] };
    }
    const kind: RecallKind | undefined =
      body.kind === 'note' || body.kind === 'talk' || body.kind === 'chat' ? body.kind : undefined;
    // Ассистент звонка — из ЗВОНКА: по нему выбирается ветка переписки и его же
    // точка «Чистого листа». Аргументом его подменил бы кто угодно с подписью воркера.
    const items = await this.recall.search(
      String(call.user_id), String(body.query || ''), kind, Number(call.agent_id) || undefined,
    );
    this.logger.log(`[recall] call=${body.callId} kind=${kind ?? 'любое'} → нашлось ${items.length}`);
    return { items };
  }

  @Post('progress')
  async progress(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ) {
    const body = this.parseSigned<{ callId: string; transcript: CompletePayload['transcript']; participants?: unknown }>(req, signature);
    await this.calls.progress(body.callId, body.transcript, body.participants);
    return { ok: true };
  }

  @Post('complete')
  async complete(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ) {
    const body = this.parseSigned<{ callId: string } & CompletePayload>(req, signature);
    await this.calls.complete(body.callId, {
      transcript: body.transcript,
      usage: body.usage,
      // Чем кончился звонок. Воркер прежней версии поля не пришлёт — тогда
      // вердикт будет «неизвестно», а не «попрощался».
      ending: body.ending,
      participants: body.participants,
    });
    return { ok: true };
  }

  /**
   * Во встрече появился первый живой участник — воркер сообщает об этом,
   * чтобы вход перестал считаться «ждём людей» и начал считаться идущим.
   */
  @Post('meeting-first-human')
  async meetingFirstHuman(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ) {
    const body = this.parseSigned<{ callId: string }>(req, signature);
    await this.meetings.noteFirstHuman(body.callId);
    return { ok: true };
  }

  /**
   * Воркер сообщил адрес своего вебсокета — создаём бота Attendee.
   *
   * Порт у каждого задания свой, и знает его только воркер, поэтому бот
   * создаётся здесь, а не в join(). Ответ синхронный: воркеру нужно знать,
   * есть ли смысл ждать подключения.
   */
  @Post('meet-bot')
  async meetBot(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ): Promise<{ status: 'ok' | 'failed' }> {
    const body = this.parseSigned<{ callId: string; wsUrl: string }>(req, signature);
    return this.meetings.attachBot(body.callId, body.wsUrl);
  }

  /**
   * Ассистент пишет в чат встречи.
   *
   * Ответ синхронный и честный: воркер держит тул, пока ручка не вернётся, и
   * по `sent` решает, говорить ли вслух «написал» или «не получилось».
   */
  @Post('meeting-chat')
  async meetingChat(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ): Promise<{ sent: boolean }> {
    const body = this.parseSigned<{ callId: string; text: string }>(req, signature);
    return { sent: await this.meetings.sendChatMessage(body.callId, body.text) };
  }

  @Post('failed')
  async failed(
    @Headers('x-voice-signature') signature: string,
    @Req() req: Request,
  ) {
    const body = this.parseSigned<{ callId: string; reason: string }>(req, signature);
    await this.calls.fail(body.callId, body.reason);
    return { ok: true };
  }
}
