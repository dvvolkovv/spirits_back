import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import {
  cli,
  defineAgent,
  llm,
  voice,
  AgentSessionEventTypes,
  ServerOptions,
  type JobContext,
  type AgentStateChangedEvent,
  type ConversationItemAddedEvent,
  type MetricsCollectedEvent,
} from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import { RoomEvent } from '@livekit/rtc-node';
import { z } from 'zod';
import { backend, type TranscriptEntry } from './backend.js';
import { PendingAnswers } from './pending.js';
import { NameGate, addressedByName } from './name-gate.js';
import { Occupancy, MEET_EMPTY_GRACE_MS } from './occupancy.js';
import { SpeakerLedger } from './speaker-ledger.js';
import { Presence } from './presence.js';
import { Roster } from './roster.js';
import { MixedRoomAudioInput } from './mixed-audio-input.js';
import { meetingInputOptions, realtimeTurnDetection } from './session-options.js';
import { ExternalRoomAudioOutput } from './external-room-output.js';
import { ExternalRoomChat, type IncomingChat, type SendResult } from './external-chat.js';
import { AttendeeAudioHub, AttendeeAudioInput, AttendeeAudioOutput, muteCommand } from './attendee-audio.js';
import { botFailureReason } from './attendee-reason.js';
import { OwnChatEcho } from './chat-echo.js';
import { ListenMute } from './listen-mute.js';
import { disconnectName } from './ending.js';
import { GUARD_TICK_MS, StuckGenerationGuard, attachResponseLog, realtimeOf } from './stuck-generation.js';
import { INPUT_WATCH_TICK_MS, InputWatch } from './input-watch.js';
import { Room as ExternalRoom } from '@livekit/rtc-node';
import {
  answerTo,
  answerToChat,
  ASK_SPECIALIST_DESCRIPTION,
  callInstructions,
  callIntro,
  listenAck,
  meetingInstructions,
  meetingIntro,
  resumeAck,
  farewell,
  callTranscriptionPrompt,
  transcriptionPrompt,
  isTranscriptionEcho,
} from './prompts.js';
import { RepeatWatch, repeatLine } from './repeat-watch.js';
import { StartTimeline } from './start-timeline.js';

const TOPIC = 'linkeon';

/**
 * Реплики, которые мы сами вставляем через session.generateReply({ userInput })
 * (ответ специалиста, извинение, предупреждение о конце звонка), попадают в
 * chatCtx с role:'user' — так работает generateReply: он заводит синтетическое
 * user-сообщение, чтобы модель на него среагировала. Это не то, что реально
 * сказал пользователь, поэтому такие строки помечаем префиксом и вырезаем из
 * транскрипта, который улетает в /internal/complete — иначе в резюме звонка
 * будет «Пользователь: [Внутреннее сообщение от коллеги Алексея]: …».
 * Ответ Романа, произнесённый в реакции на них, — обычная assistant-реплика
 * и в транскрипте остаётся как есть.
 */
const INTERNAL_PREFIX = '[Внутреннее сообщение';

/** Сколько после своей реплики ассистент отвечает без повторного зова. */
const FOLLOWUP_WINDOW_MS = 30_000;

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const meta = JSON.parse(ctx.job.metadata || '{}') as {
      callId: string;
      userId: string;
      preamble: string;
      specialists: { name: string; role: string }[];
      // Ниже — только для режима встречи. У звонка их нет, и всё поведение
      // остаётся ровно таким, каким было.
      mode?: 'call' | 'meeting';
      agentName?: string;
      agentPersona?: string;
      agentVoice?: string;
      ownerName?: string;
      /**
       * Готовая подпись «Роман · ассистент Дмитрия» — её собирает бэкенд.
       *
       * Именно ею ассистент назван в токене чужой комнаты, поэтому складывать
       * её здесь вторым экземпляром шаблона нельзя: разъедутся молча. Поле
       * может не приехать, если job поставил бэкенд прошлой версии, — тогда
       * работает прежний шаблон (см. displayName ниже).
       */
      assistantDisplayName?: string;
      // Чужая площадка. 'talerid' — разговор идёт не в нашей комнате, а в
      // комнате провайдера, куда мы входим участником по добытому токену.
      // 'meet' и 'zoom' — площадки вне LiveKit вовсе: вход ботом моста, звук
      // ходит вебсокетом (см. isBridged ниже), externalUrl/externalToken им
      // не нужны.
      provider?: 'talerid' | 'meet' | 'zoom' | 'teams' | 'telemost';
      externalUrl?: string;
      externalToken?: string;
      /**
       * Ручка чата чужой комнаты. Приходит только для talerid и только когда
       * их join отдал roomName — собирает её бэкенд, потому что база живёт в
       * его окружении (на стенде она другая).
       */
      externalChatUrl?: string;
    };
    const isMeeting = meta.mode === 'meeting';
    /** Первые секунды звонка одной строкой лога — см. start-timeline.ts. */
    const timeline = isMeeting ? null : new StartTimeline(Date.now());
    /** Комната, в которой реально идёт разговор: своя или чужая. */
    const isForeign = isMeeting && !!meta.externalUrl && !!meta.externalToken;
    const agentName = meta.agentName || 'Роман';
    /**
     * Как ассистент подписан для людей: в списке участников и в чате комнаты.
     *
     * Фолбэк повторяет прежний шаблон дословно и нужен только на время выката:
     * job, поставленный бэкендом старой версии, поля не содержит. Падеж имени
     * владельца в нём тот же, что был, — чинить его здесь нечем, имя приходит
     * из профиля именительным.
     */
    const displayName =
      meta.assistantDisplayName || `${agentName} · ассистент ${meta.ownerName || 'пользователя'}`;

    /**
     * Встреча идёт на той же модели, что и звонок.
     *
     * Сначала выбрали mini — он втрое дешевле, а встреча почти вся состоит из
     * молчаливого прослушивания. Но 28.08.2026 живая встреча показала, что на
     * русском он распознаёт плохо: в транскрипте «Роман» превращался в
     * «Норман» и «Raman», а целые фразы уезжали в турецкий и польский. Гейт по
     * имени сверяет ТЕКСТ — и переставал срабатывать: человек звал ассистента,
     * тот слышал, но имени в расшифровке не было.
     *
     * Решение владельца 28.08.2026: вернуться на основную модель. Качество
     * распознавания здесь важнее экономии — без него фича не работает вовсе.
     *
     * Переменная оставлена: если появится модель дешевле и с приличным
     * русским, переключение будет без выката.
     */
    const model = isMeeting
      ? process.env.VOICE_MEETING_MODEL || 'gpt-realtime-2.1'
      : process.env.VOICE_MODEL || 'gpt-realtime-2.1';

    const pending = new PendingAnswers();
    const transcript: TranscriptEntry[] = [];
    let audioIn = 0;
    let audioOut = 0;
    /** Часть audioIn, приехавшая из кеша: у Realtime она дешевле в разы. */
    let cachedAudioIn = 0;

    /**
     * Кто сколько говорил с прошлой реплики. Только на встрече.
     *
     * Не снимок «кто активен сейчас»: коммит реплики приходит, когда человек
     * уже замолчал, и снимок к этому моменту пуст или показывает следующего.
     * Подробно — в speaker-ledger.ts.
     */
    const speakers = isMeeting ? new SpeakerLedger(Date.now()) : null;
    /** Говорящий последней зафиксированной реплики — его же видит гейт. */
    let currentSpeaker: string | undefined;

    const gate = isMeeting ? new NameGate(agentName, FOLLOWUP_WINDOW_MS) : null;
    /**
     * Правила выхода. Для Meet — с выдержкой перед вердиктом «опустела»:
     * состав там приезжает от Meet через Attendee и врёт (см.
     * MEET_EMPTY_GRACE_MS).
     *
     * isBridged объявлен ниже, поэтому провайдер сверяется здесь напрямую.
     */
    const occupancy = isMeeting
      ? new Occupancy(Date.now(), meta.provider === 'meet' ? MEET_EMPTY_GRACE_MS : 0)
      : null;

    /**
     * Встреча на площадке без LiveKit — через мост Attendee. Сегодня это
     * Google Meet и Zoom: для воркера они не отличаются НИЧЕМ, звук у обеих
     * ходит одним вебсокетом, поэтому здесь один флаг, а не два.
     *
     * Отличается от isForeign тем, что второй комнаты нет вовсе: наша
     * остаётся пустой и нужна только ради job и дата-канала.
     */
    const isBridged =
      isMeeting &&
      (meta.provider === 'meet' ||
        meta.provider === 'zoom' ||
        meta.provider === 'teams' ||
        meta.provider === 'telemost');

    /**
     * Состав встречи Meet. В нашей комнате участников нет вовсе, поэтому
     * источник состава — вебхуки Attendee, доезжающие по дата-каналу.
     * Исключаем себя: бот Attendee сидит в встрече полноправным участником и
     * приходит в join_leave наравне с людьми.
     */
    // Presence и Roster должны исключать бота ровно по той подписи, которую
    // получил Attendee и которую воркер использует для displayName.
    const selfName = displayName;
    const presence = isBridged ? new Presence(selfName) : null;

    /**
     * Кто был на встрече — уходит на бэкенд вместе с транскриптом
     * (voice_calls.participants). В отличие от presence не забывает вышедших.
     * Своего бота исключаем только на чужой площадке: в комнатах LiveKit
     * ассистент локальный и в remoteParticipants не попадает.
     */
    const roster = isMeeting ? new Roster(isBridged ? selfName : undefined) : null;

    /**
     * Раздать состав тем, кто на него опирается.
     *
     * Без этого гейт по имени срывался бы в solo и ассистент отвечал на каждую
     * реплику встречи, а правила выхода уводили бы его из живой встречи через
     * LOBBY_MS.
     */
    const syncFromPresence = (): void => {
      if (!presence) return;
      gate?.setSolo(presence.solo);
      console.log(`[гейт] участников: ${presence.count} → ${presence.solo ? 'наедине' : 'строгий гейт'}`);
    };

    /**
     * Вход и выход из режима слушателя — строкой в лог.
     *
     * Само по себе молчание в логе неразличимо: «в режиме слушателя»,
     * «не расслышал имя» и «окно закрыто» выглядят одинаково. Решение гейта
     * пишется на каждую реплику, а вот СМЕНА режима раньше не писалась вовсе —
     * и разбор встречи 14.09.2026 начался с поиска момента, когда ассистент
     * замолчал, по 311 одинаковым строкам silent.
     */
    let wasListening = false;
    function noteListening(): void {
      if (!gate || gate.listening === wasListening) return;
      wasListening = gate.listening;
      console.log(
        wasListening
          ? '[гейт] режим слушателя включён'
          : '[гейт] режим слушателя снят — отвечаю, когда зовут по имени',
      );
      // Микрофон бота — следом за режимом, и только на мосту. Своя комната и
      // чужая комната Taler ID идут другим путём (см. спеку, пункт 4): там
      // вебсокета к боту нет вовсе.
      //
      // Гасим не сразу, а после подтверждения вслух — см. listen-mute.ts.
      if (wasListening) listenMute?.enter();
      else listenMute?.leave();
    }
    // attendeeHub заводится ниже по файлу — колбэк читает его в момент
    // отправки, когда хаб уже есть.
    const listenMute = isBridged ? new ListenMute((on) => attendeeHub?.send(muteCommand(on))) : null;

    await ctx.connect();

    if (timeline) {
      if ((ctx.room.remoteParticipants?.size ?? 0) > 0) timeline.human(Date.now());
      ctx.room.on(RoomEvent.ParticipantConnected, () => timeline.human(Date.now()));
    }

    /**
     * Состояние встречи Meet — с САМОГО НАЧАЛА.
     *
     * Обработчик регистрируется здесь, а не вместе с остальными сообщениями
     * дата-канала ниже по файлу, и это не стилистика. Ниже он оказывается
     * ПОСЛЕ ожидания звука, а оно длится минутами, — и всё, что
     * приезжает в это окно, самое важное: бота не пустили, бот вошёл, первый
     * человек присоединился. На живой встрече 09.09.2026 в это окно уехали
     * все события состава: Роман потом весь разговор считал, что во встрече
     * никого, и `meetingFirstHuman` не дёрнулся — звонок остался `dialing` и
     * запер владельцу следующий вход до реапера.
     *
     * Реакция на терминальное состояние бота меняется по ходу: до старта
     * сессии её закрывать нечем, поэтому обработчик зовёт `onMeetFatal`, а тот
     * подменяется. Готовая причина ещё и запоминается — иначе сигнал,
     * пришедший в момент старта сессии, снова потерялся бы.
     */
    /**
     * Сообщения чата встречи — буфер, из которого модель берёт их сама.
     *
     * ПОЧЕМУ БУФЕР, А НЕ КОНТЕКСТ. Первая редакция клала каждое сообщение
     * прямо в контекст модели через `agent.updateChatCtx()`. Живая встреча
     * 11.09.2026 показала, что так нельзя: ассистент ответил «ссылки в чате
     * нет», хотя сообщение воркер принял и ошибки не было. Разбор по коду
     * SDK: `updateChatCtx` не дополняет контекст, а ЗАМЕЩАЕТ его целиком,
     * вычисляя разницу со снимком — а снимок мы берём в момент прихода
     * сообщения, пока разговор идёт дальше. То есть приём не просто не
     * работал, он мог откатить живой разговор к устаревшему состоянию.
     *
     * Буфер + инструмент безопаснее и честнее: ничего не переписывается, а
     * модель берёт чат тогда, когда он ей нужен, — тем же способом, которым
     * она уже зовёт специалистов.
     */
    const meetingChat: { at: number; who: string; text: string; private: boolean }[] = [];

    /** Сколько сообщений помним. Встречный чат длиннее — уже не разговор. */
    const CHAT_BUFFER_LIMIT = 50;

    /**
     * Своё эхо в чате моста.
     *
     * Мост отдаёт нам и те сообщения, что отправил сам по нашей просьбе. На
     * встрече Teams 14.09.2026 ассистент ответил вслух на собственную реплику
     * в чате. В комнатах Taler ID эхо отсекает ExternalRoomChat по своему
     * clientMsgId; у моста такого опознавателя нет.
     */
    const chatEcho = new OwnChatEcho(displayName);

    /**
     * Положить сообщение чата в буфер.
     *
     * Буфер один на оба транспорта — и на чат комнаты Taler ID, и на чат
     * встречи через мост: инструмент чтения не должен знать, откуда пришло.
     */
    const noteChat = (who: string, text: string, priv = false): void => {
      meetingChat.push({ at: Date.now(), who, text, private: priv });
      if (meetingChat.length > CHAT_BUFFER_LIMIT) meetingChat.shift();
    };

    let meetFatal: string | null = null;
    let onMeetFatal: ((state: string) => void) | null = null;
    /**
     * Был ли во встрече хоть один человек.
     *
     * Отличает «встреча не состоялась» от «встречу закрыли»: во втором случае
     * есть транскрипт, резюме и что списать, и метить такой звонок `failed`
     * нельзя. Хозяин Zoom закрывает встречу для всех, бот уходит в `ended`, и
     * это НОРМАЛЬНЫЙ конец разговора, а не отказ.
     */
    let sawHuman = false;
    if (isBridged) {
      ctx.room.on(RoomEvent.DataReceived, (payload, _p: any, _k: any, topic?: string) => {
        if (topic !== TOPIC) return;
        let msg: any;
        try { msg = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
        if (msg?.v !== 1) return; // контракт версионирован — чужую версию не трогаем

        if (msg.type === 'meet_participant') {
          presence?.apply({ event: msg.event, uuid: msg.uuid, name: msg.name });
          // occupancy ведёт участников множеством по ключу — отдаём ему uuid,
          // а не имя: тёзки иначе схлопнулись бы в одного, и уход одного из
          // них выглядел бы как уход обоих.
          if (msg.event === 'join') occupancy?.joined(msg.uuid);
          else occupancy?.left(msg.uuid);
          syncFromPresence();
          if (msg.event === 'join') {
            roster?.seen(msg.name, Date.now());
            sawHuman = true;
            // Отметка «встреча началась». Без неё voice_calls.status навсегда
            // остаётся dialing и запирает пользователю следующий вход до
            // реапера — то есть на 130 минут.
            void backend.meetingFirstHuman(meta.callId).catch(() => {});
          }
          return;
        }
        if (msg.type === 'meet_speaking') {
          presence?.speech(msg.uuid, msg.name, msg.speaking);
          currentSpeaker = presence?.speaker;
          if (msg.speaking) {
            // Речь — доказательство присутствия, и оно сильнее вранья Meet о
            // составе. Возвращаем человека и в правила выхода: без этого
            // выдержка лишь отложила бы выход из живой встречи.
            sawHuman = true;
            roster?.seen(msg.name, Date.now());
            occupancy?.joined(msg.uuid);
            syncFromPresence();
          }
          return;
        }
        if (msg.type === 'meet_chat') {
          const text = String(msg.text || '').trim();
          if (!text) return;
          const who = String(msg.sender || 'участник');
          const priv = !!msg.private;
          if (chatEcho.isOwn(who, text)) {
            // Своё сообщение: оно уже в транскрипте (его кладёт тул) и уж
            // точно не обращение к самому себе.
            console.log(`[чат] своё эхо пропущено: ${text.slice(0, 60)}`);
            return;
          }
          console.log(`[чат] ${who}${priv ? ' (лично)' : ''}: ${text.slice(0, 80)}`);
          noteChat(who, text, priv);
          // Написанное — такое же участие во встрече, как сказанное вслух, и
          // обязано попасть в транскрипт с автором. Имя здесь точное: его даёт
          // мост, а не догадка по активности микрофона.
          transcript.push({ role: 'user', text, ts: Date.now(), speaker: who });

          // Сессии может ещё не быть — тогда отвечать нечем, но сообщение уже
          // в буфере и достанется модели, когда та о нём спросит.
          if (!session) return;

          // Личное сообщение (`to: only_bot`) — прямая просьба ассистенту, и
          // гейт по имени для неё лишний: писали именно ему. Остальное идёт
          // через тот же гейт, что и речь, и что чат комнаты.
          if (priv) {
            replyOrDefer({ userInput: `${INTERNAL_PREFIX}: ${answerToChat(who, text)}]` });
            return;
          }
          const decision = gate!.decide(text, Date.now(), who);
          console.log(`[гейт/чат] ${decision} ← «${text.slice(0, 80)}»`);
          switch (decision) {
            case 'respond':
              replyOrDefer({ userInput: `${INTERNAL_PREFIX}: ${answerToChat(who, text)}]` });
              break;
            case 'ack_listen':
              replyOrDefer({ instructions: listenAck(agentName) });
              break;
            case 'ack_resume':
              replyOrDefer({ instructions: resumeAck() });
              break;
            case 'silent':
              break;
          }
          return;
        }
        if (msg.type === 'meet_bot_state' && msg.fatal) {
          // Причина, а не состояние: `fatal_error` одинаков и для «не
          // впустили», и для упавшего Chrome, а строку видит человек.
          meetFatal = botFailureReason(String(msg.state), msg.sub ? String(msg.sub) : undefined);
          onMeetFatal?.(meetFatal);
        }
      });
    }

    /**
     * Чужая комната. Наша при этом остаётся пустой и нужна ради job:
     * жизненный цикл, учёт и reaper завязаны на неё.
     */
    let foreign: ExternalRoom | null = null;
    let foreignOutput: ExternalRoomAudioOutput | null = null;
    let chat: ExternalRoomChat | null = null;
    /** Лента чата на момент нашего входа. Уходит в промпт, не в разговор. */
    let chatHistory: IncomingChat[] = [];
    if (isForeign) {
      foreign = new ExternalRoom();
      await foreign.connect(meta.externalUrl!, meta.externalToken!, {
        autoSubscribe: true,
        dynacast: false,
      });
      console.log(`[чужая] подключились к ${meta.externalUrl}`);

      if (meta.externalChatUrl) {
        chat = new ExternalRoomChat(
          meta.externalChatUrl,
          meta.externalToken!,
          // Имя ровно то же, под которым мы вошли в комнату: по нему же
          // отсеивается собственное эхо.
          displayName,
        );
        console.log('[чат] канал комнаты подключён');

        // Что написали ДО нашего прихода.
        //
        // Живой поток идёт из data-канала комнаты, но написанного раньше в нём
        // быть не может по определению: ассистента зовут в середине встречи, и
        // без этого запроса он не знает даже, что обсуждали письменно. Их
        // лента отдаёт встречу целиком, если не передавать since.
        //
        // Читаем ДО session.start(): история должна попасть в инструкции, а не
        // стать отдельным ходом — иначе Роман примется отвечать на сообщения,
        // которые давно закрыты.
        chatHistory = await chat.history();
        if (chatHistory.length) {
          console.log(`[чат] в ленте до нашего прихода: ${chatHistory.length} сообщ.`);
        }
      }
    }

    /**
     * Звук Meet-встречи.
     *
     * Хаб — на ЗАДАНИЕ, не на процесс воркера. Прежняя схема держала его на
     * уровне модуля с фиксированным портом, и это было несовместимо с
     * процесс-моделью @livekit/agents@1.7.0: каждое задание — отдельный
     * fork(), импортирующий модуль СРАЗУ при старте, ещё до того, как ему
     * досталась встреча (ipc/job_proc_lazy_main.js:175-176). Пул греет
     * замену в момент, когда задание забирает прогретый процесс
     * (ipc/proc_pool.js:43) — и замена падала с EADDRINUSE, ломая не только
     * Meet, а прогрев пула вообще. Решение владельца 07.09.2026: порт узнаёт
     * тот, кто им владеет, и здесь порядок вызовов инвертирован относительно
     * прежнего плана — сначала мы занимаем порт, потом просим бэкенд создать
     * бота с нашим адресом. Наоборот нельзя: бот подключался бы в никуда.
     */
    let attendeeHub: AttendeeAudioHub | null = null;
    if (isBridged) {
      attendeeHub = new AttendeeAudioHub();
      let wsUrl: string;
      try {
        await attendeeHub.listen(meta.callId);
        wsUrl = attendeeHub.publicUrl(meta.callId);
      } catch (e: any) {
        console.error('[мост] порт под звук не занят', e);
        await backend.failed(meta.callId, `порт под звук не занят: ${e?.message}`).catch(() => {});
        attendeeHub.close();
        try { await ctx.room.disconnect(); } catch {}
        return;
      }
      const ok = await backend.meetBot(meta.callId, wsUrl).catch(() => false);
      if (!ok) {
        // Бот не создан: сидеть в пустой комнате и тарифицировать Realtime
        // незачем. Бэкенд уже знает о неудаче (attachBot сам метит звонок
        // failed), повторять вызов здесь не нужно.
        console.log('[мост] бот Attendee не создан');
        attendeeHub.close();
        try { await ctx.room.disconnect(); } catch {}
        return;
      }
      // Ждём звук, но НЕ только его: гонка с ранним сигналом о провале входа.
      //
      // Ожидание длится до шестнадцати минут (человек может не сразу нажать
      // «Впустить»), и без гонки «бота не пустили» ждало бы их все. Проверено
      // на стенде 09.09.2026: Attendee доставил
      // bot.state_change=fatal_error, ручка его приняла и отправила в
      // комнату, а воркер всё равно висел всё окно ожидания и потом сообщал
      // «звук не подключился» вместо настоящей причины.
      //
      // Сигнал берём у раннего обработчика выше — и вместе с уже
      // запомненным: провал мог приехать в те доли секунды, что заняло
      // создание бота.
      const fatalSignal = new Promise<string>((resolve) => {
        onMeetFatal = resolve;
        if (meetFatal) resolve(meetFatal);
      });
      const outcome = await Promise.race([
        attendeeHub.expect().then((connected) => ({ kind: 'ws' as const, connected })),
        fatalSignal.then((reason) => ({ kind: 'fatal' as const, reason })),
      ]);
      onMeetFatal = null;

      if (outcome.kind === 'fatal') {
        // Бот не вошёл. Сообщаем НАСТОЯЩУЮ причину, а не таймаут звука.
        console.log(`[мост] встреча не состоялась: ${outcome.reason} — выходим`);
        await backend.failed(meta.callId, outcome.reason).catch(() => {});
        attendeeHub.close();
        try { await ctx.room.disconnect(); } catch {}
        return;
      }
      if (!outcome.connected) {
        // Бот создан, но так и не подключился к нам — заявленные Attendee
        // ретраи (до 30 раз по 2с) и запуск Chrome не уложились в отведённое
        // время. Закрываемся сразу и внятно, а не сидим в пустой комнате.
        await backend.failed(meta.callId, 'звук встречи так и не подключился').catch(() => {});
        attendeeHub.close();
        try { await ctx.room.disconnect(); } catch {}
        return;
      }
      // Обрыв посреди встречи хаб переживает сам: сокет принадлежит ему, и
      // вернувшийся бот подхватывает разговор незаметно для сессии. Наружу
      // выходит только «не вернулся вовсе» — подписка на это ниже, после
      // session.start(), потому что закрывать там будет уже что.
      console.log('[мост] звук Attendee на связи');
    }

    if (isMeeting && !isForeign) {
      // Имя в списке участников. Без него люди видят `agent-AJ_xxx` и не
      // понимают, кто к ним зашёл, — заметил владелец на живой встрече
      // 28.08.2026. Гостям имя выдаётся в токене, а ассистент подключается
      // через dispatch, где identity назначает фреймворк.
      try {
        await ctx.room.localParticipant?.updateName(displayName);
      } catch (e) {
        // Не повод рушить встречу: без имени неудобно, но разговор возможен.
        console.error('не удалось выставить имя ассистента', e);
      }
    }

    const session = new voice.AgentSession({
      llm: new openai.realtime.RealtimeModel({
        model,
        // Голоса Realtime — канонический список отдаёт сам API, если послать
        // неверное значение: alloy, ash, ballad, coral, echo, sage, shimmer,
        // verse, marin, cedar.
        //
        // Выбран НА СЛУХ, и это принципиально. Сначала стоял alloy как
        // «нейтральный дефолт» — он женский, хотя Роман мужчина и в каталоге
        // голосов проекта (src/speech/voices.ts) ему назначены мужские
        // zahar/onyx. Потом я заменил его на marin, рассудив по поколению
        // модели, и снова не послушал: marin тоже женский.
        //
        // Так что голос определяется ушами, а не описанием. Сэмплер, которым
        // сравнивались кандидаты, — в истории сессии 26.08.2026: короткая
        // Realtime-сессия на каждый голос, одна фраза, WAV в MinIO.
        //
        // На встрече голос свой у каждого ассистента — берём из agents.
        // Проверить, что выбранный голос вообще есть у mini: набор голосов у
        // моделей может отличаться, а сравнение шло на флагмане.
        voice: meta.agentVoice || process.env.VOICE_NAME || 'cedar',
        // Шумоподавление на входе. По умолчанию НЕ включено, и без него в
        // детектор речи попадает всё подряд: кашель, щелчки клавиш, чужой
        // голос в комнате. near_field — микрофон рядом с говорящим (гарнитура,
        // ноутбук, телефон), это случай звонка; far_field — конференц-микрофон
        // посреди переговорной, это случай встречи.
        inputAudioNoiseReduction: { type: isMeeting ? 'far_field' : 'near_field' },
        // Язык распознавания задаём ЯВНО, и это не мелочь.
        //
        // Без него модель угадывает язык на каждой реплике и промахивается: в
        // транскрипте живой встречи 28.08.2026 оказались турецкий
        // («Yoksa konuşalım»), польский («Połączysz szkoły mieszane») и
        // болгарский — вперемешку с русским. Имя ассистента при этом
        // превращалось в «Норман», «Raman» и «Нормальный», и гейт по имени,
        // который сверяет текст, переставал срабатывать вовсе.
        //
        // БЕЗ keywords. Он есть в типах плагина, но API отвечает
        // «The 'keywords' parameter is not supported for this model» и
        // отвергает ВЕСЬ блок настроек звука разом — вместе с языком и
        // голосом. На живой встрече 28.08.2026 это выглядело так: Роман
        // заговорил женским голосом (применился дефолт вместо cedar), а
        // распознавание осталось без языка. Одна лишняя строка обнулила две
        // правки сразу.
        //
        // Наличие поля в типах не означает поддержки конкретной моделью.
        //
        // prompt — подсказка, какое имя здесь ожидается. Без неё имя
        // ассистента в шумном канале слетает примерно в половине случаев
        // («Герман», «Норман»), и гейт, который сверяет текст, честно молчит
        // на прямое обращение. Замер и проверка поля на живом API — в
        // докстринге transcriptionPrompt().
        //
        // ⚠️ ЗВОНКУ ЭТО НУЖНО НЕ МЕНЬШЕ, ЧЕМ ВСТРЕЧЕ (26.10.2026). До этой даты блок стоял
        // целиком под `isMeeting`, и звонок шёл на модели по умолчанию, без указания
        // языка. В расшифровках владельца это выглядело как «Evet», «Ne zaman?» посреди
        // русского разговора и «отказ от творения от Вэки» вместо «отказ от вейпа». На
        // расшифровке стоит всё остальное: резюме пересказывает её, профиль извлекает из
        // неё факты — и верный факт «поставил задачу на 31 октября» был отклонён
        // проверкой ровно потому, что в тексте стояло «отказ от выплат».
        inputAudioTranscription: {
          model: process.env.VOICE_TRANSCRIBE_MODEL || 'gpt-4o-transcribe',
          language: 'ru',
          prompt: isMeeting ? transcriptionPrompt(agentName) : callTranscriptionPrompt(),
        },
        // Пороги, create_response и interrupt_response — в session-options.ts
        // вместе с разбором, чем оплачено каждое значение. Вынесено туда
        // 20.10.2026: флаги меняли дважды по живым наблюдениям, и посреди
        // большого выражения их не видно и не проверить тестом.
        turnDetection: realtimeTurnDetection(isMeeting),
      }),
      // ⚠️ ЭТА НАСТРОЙКА НИЧЕГО НЕ ДЕЛАЕТ — и оставлена видимой нарочно.
      //
      // Писалась 26.08.2026 против живого «реагирует на каждый чих»: дефолты
      // SDK (minDuration 500 мс, minWords 0) обрывали Романа на любые полсекунды
      // звуковой энергии, слов не требуя вовсе. Разбор верный, рычаг не тот.
      // `interruptByAudioActivity` в SDK выходит ДО проверки слов, если LLM —
      // RealtimeModel с серверной разметкой, а это всегда наш случай. Второй
      // заслон SDK (пересчёт слов постфактум) весь под `this.stt`, которого у
      // RealtimeModel нет. Оба факта держат тесты в session-options.test.ts —
      // покраснеют, если SDK изменит порядок и настройка ОЖИВЁТ.
      //
      // Значит, перебивает Романа только серверный VAD OpenAI, и единственный
      // живой рычаг — `threshold` в `realtimeTurnDetection` (session-options.ts).
      // Цена этого на звонке 30.10.2026, 851-я секунда: посторонний звук прошёл
      // порог 0,65, Роман оборвался на «Версия для» — обрывок так и лежит в
      // расшифровке, — а распознавание вернуло из того же звука нашу подсказку.
      // Заслон эха её из расшифровки убрал, но реплику уже обрезало: он ниже
      // по течению. ⚠️ Порог трогать не по одному случаю: он же решает, слышно
      // ли человека вообще.
      //
      // Снять нельзя: без `turnHandling` SDK подставит свои дефолты, и если
      // порядок проверок в нём изменится, оживут ИМЕННО они, а не наши числа.
      turnHandling: {
        interruption: { minDuration: 800, minWords: 2 },
      },
      /**
       * Прогрев эхоподавления выключен — для нашего входа он чистый вред.
       *
       * По умолчанию SDK три секунды (`aecWarmupDuration: 3000`) подменяет
       * входящий звук тишиной каждый раз, когда ассистент начинает говорить:
       * на настоящем устройстве в микрофон возвращается его собственный голос,
       * и эхоподавлению нужно время. У нас в сессию идёт сведение ТОЛЬКО
       * удалённых участников — голоса ассистента там нет по построению
       * (MixedRoomAudioInput читает чужие дорожки, свою мы публикуем отдельно).
       *
       * Цена умолчания: ассистент глохнет на три секунды на каждой своей
       * реплике. На встрече, где ему отвечают сразу, это стабильно съедает
       * начало чужой фразы. Синтетический стенд 16.09.2026: три участника,
       * девять фраз, в сумме на входе слышны все девять, а до гейта дошли две.
       */
      aecWarmupDuration: 0,
    });

    // Гонка на конце звонка: таймер (warnAt) или data-колбэк (ответ специалиста, готовый документ)
    // может дёрнуть generateReply уже ПОСЛЕ session.close() → фреймворк кидает «AgentSession is not
    // running», исключение uncaught, процесс падает и pm2 его рестартит (диагностировано 29.08.2026
    // по error-логу). Гвардим ВСЕ вызовы generateReply: флаг + try/catch.
    let sessionClosed = false;
    /**
     * Сессия ещё не поднята — это НЕ то же самое, что закрыта.
     *
     * `generateReply` бросает «AgentSession is not running» в обоих случаях
     * (agent_session.js: `if (!this.activity) throw`), и до этого флага оба
     * читались в логе как «после закрытия сессии». Разница важная: в чужую
     * комнату мы входим ДО `session.start()`, и написанное в чат за эти
     * несколько сотен миллисекунд попадало в проглоченное исключение — гейт
     * при этом успевал напечатать `respond`. В логе получалось «ход дали,
     * ответа нет», то есть ровно та картина, на которой 28.08.2026 уже ушёл
     * час поисков.
     */
    let sessionStarted = false;
    function replySafe(opts: Parameters<typeof session.generateReply>[0]): void {
      if (sessionClosed) return;
      try {
        session.generateReply(opts);
      } catch (e) {
        console.error(
          `generateReply проигнорирован (сессия ${sessionStarted ? 'закрыта' : 'ещё не поднята'})`,
          e,
        );
      }
    }

    /** Отдать накопленное, если Роман свободен. Всё сразу, одной репликой. */
    function flushPending(): void {
      const merged = pending.take();
      if (merged) replySafe({ userInput: merged });
    }

    /** Поставить реплику в очередь и попробовать произнести. */
    function pushLine(line: string): void {
      pending.push(line);
      flushPending();
    }

    /**
     * Ответ по решению гейта, отложенный до момента, когда модель освободится.
     *
     * Почему не отдавать сразу. `session.generateReply()` во время речи не
     * отбивается — LiveKit кладёт запрос в свою очередь (agent_activity.js,
     * speechQueue), а очередь ЦЕЛИКОМ вычищается, как только кто-то заговорил
     * (там же, clear() при перебивании). На встрече это значит: пока Роман
     * произносит одну фразу, к нему успевают обратиться ещё раз-другой, все
     * обращения уходят в очередь, следующая же чужая реплика их стирает — и
     * ответа не будет ни на одно. Встреча 07.09.2026: гейт дал ход 129 раз,
     * прозвучало 45 ответов. Ровно это участники и описали словами «он не
     * отвечает, когда спрашиваем мы».
     *
     * Держим ОДНО обращение — последнее. Копить их незачем: человек, не
     * дождавшись ответа, переспрашивает, и отвечать надо на переспрос, а не
     * зачитывать вслух всю очередь.
     *
     * Слот один на оба канала — и на речь, и на чат комнаты. Написанное
     * вытеснит отложенный голосовой вопрос и наоборот, и это осознанно: с
     * точки зрения встречи это два способа обратиться к ассистенту, а
     * рассуждение про переспрос работает для них одинаково.
     */
    let deferredReply: { opts: Parameters<typeof session.generateReply>[0]; at: number } | null = null;

    /**
     * Сколько отложенный ответ ещё уместен. Полминуты — столько же, сколько
     * живёт окно продолжения гейта: за этой чертой разговор ушёл дальше, и
     * ответ на позапрошлый вопрос звучит невпопад. Именно так это и выглядело
     * в записи — ответ приходил к реплике, которая была минуту назад.
     */
    /**
 * Сколько ждём, пока ассистент договорит прощание, прежде чем выйти.
 *
 * Пять секунд: две коротких фразы укладываются, а держать встречу дольше
 * из-за собственного прощания нельзя — его уже попросили уйти.
 */
const FAREWELL_MS = 5_000;

const DEFERRED_TTL_MS = FOLLOWUP_WINDOW_MS;

    /**
     * Дать модели ход сейчас или отложить, если она говорит, думает или ещё
     * не поднялась. Неподнятая сессия — повод отложить, а не потерять:
     * flushDeferred отдаст обращение на первом же переходе в 'listening'.
     */
    function replyOrDefer(opts: Parameters<typeof session.generateReply>[0]): void {
      if (!sessionStarted || pending.isBusy) {
        deferredReply = { opts, at: Date.now() };
        return;
      }
      replySafe(opts);
    }

    /** Освободилась — отдать отложенное, если оно ещё не протухло. */
    function flushDeferred(): void {
      if (!deferredReply || pending.isBusy) return;
      const d = deferredReply;
      deferredReply = null;
      if (Date.now() - d.at > DEFERRED_TTL_MS) {
        console.log('[гейт] отложенный ответ протух — разговор ушёл дальше');
        return;
      }
      // Занятость помечаем сами, как это делает PendingAnswers.take():
      // состояние сессии сменится через несколько миллисекунд, а ответ коллеги
      // может прийти раньше и встать поверх.
      pending.setBusy(true);
      replySafe(d.opts);
    }

    /**
     * Есть ли у встречи текстовый чат.
     *
     * Два транспорта: чат чужой комнаты Taler ID (их ручка) и чат встречи
     * через мост. Для модели разницы нет — один набор тулов и один блок в
     * промпте, поэтому и условие одно.
     *
     * ТЕЛЕМОСТ ПОКА ИСКЛЮЧЁН. Его адаптер чат не умеет ни читать, ни писать,
     * а ручка моста запрос на отправку принимает — и тул отвечал `sent: true`
     * на сообщение, которого не было. Живая встреча 15.09.2026: ассистент
     * сказал, что написал в чат, а в чате пусто. Пока чат для этой площадки
     * не сделан, тулов у модели быть не должно: отсутствие возможности она
     * переживёт, а вранье о ней — нет.
     */
    const hasChat = !!chat || isBridged;

    /**
     * Можно ли ПИСАТЬ в чат.
     *
     * На Телемосте нельзя: гостю вместо поля ввода показывают «Войдите, чтобы
     * написать сообщение», для записи боту нужен аккаунт Яндекса. Читать при
     * этом можно, и читает он там же — в кадре мессенджера.
     *
     * Разделение важнее аккуратности: 15.09.2026 ассистент на Телемосте
     * сказал, что написал в чат, потому что ручка моста запрос приняла, а
     * адаптер отправку не умеет. Инструмент, который не работает, модели
     * давать нельзя.
     */
    const canWriteChat = !!chat || (isBridged && meta.provider !== 'telemost');

    const tools = {
      ask_specialist: llm.tool({
        description: ASK_SPECIALIST_DESCRIPTION,
        parameters: z.object({
          specialist: z.string().describe('Имя специалиста'),
          question: z.string().describe('Вопрос целиком, со всем нужным контекстом'),
        }),
        execute: async ({ specialist, question }) => {
          try {
            const r = await backend.ask(meta.callId, specialist, question);
            return r.status === 'asked'
              ? { status: 'asked', specialist }
              : { status: 'rejected', reason: r.reason };
          } catch (e) {
            // Модели нужен внятный ответ, а не исключение: иначе она либо
            // замолчит, либо начнёт извиняться непонятно за что.
            console.error('ask_specialist failed', e);
            return { status: 'rejected', reason: 'backend_unavailable', specialist };
          }
        },
      }),
      check_schedule: llm.tool({
        description:
          'Узнать СВЕЖЕЕ текущее время пользователя и его сегодняшние события и дела. ' +
          'Зови это всегда, когда речь заходит о времени, «сегодня», «сейчас», «дальше», ' +
          'о встречах или делах: то, что дано тебе в инструкции, — снимок на момент начала ' +
          'разговора и к середине звонка успевает устареть.',
        execute: async () => {
          try {
            const r = await backend.schedule(meta.callId);
            return r.text
              ? { schedule: r.text }
              // Пустой ответ — не ошибка: у человека может не быть ничего на сегодня.
              : { schedule: 'на сегодня ничего не запланировано' };
          } catch (e) {
            // Внятный ответ вместо исключения: иначе модель замолчит или
            // начнёт извиняться непонятно за что (как в ask_specialist).
            console.error('check_schedule failed', e);
            return { schedule: 'не удалось проверить — скажи об этом вслух и не придумывай' };
          }
        },
      }),
      recall: llm.tool({
        description:
          'Поднять то, что УЖЕ записано: заметки пользователя и резюме его прошлых разговоров. ' +
          'Зови всегда, когда человек ссылается на прошлое: «та заметка», «в прошлый раз», ' +
          '«мы это уже обсуждали», «вернёмся к теме», «помнишь». ' +
          'НЕ говори, что у тебя нет доступа к заметкам или к истории разговоров, не вызвав ' +
          'этот инструмент: доступ есть. Вернётся до трёх кусков с заголовком и датой — ' +
          'сошлись вслух на то, что нашёл («смотрю заметку от 10 ноября»). Пришло пусто — ' +
          'честно скажи, что не нашёл, и попроси два-три тезиса. ' +
          'Вернуться может и ДОСЛОВНЫЙ кусок — разговора или переписки: в нём видно, кто что ' +
          'сказал («Человек:», «Ты:»). Цитируй по нему, а не по памяти, и не приписывай себе ' +
          'сказанное человеком.',
        parameters: z.object({
          query: z.string().describe(
            'Слова самого человека о теме: «финансовое будущее», «портрет партнёрши». ' +
            'Не придумывай терминов, которых он не говорил. Если он сказал только ' +
            '«то, что в прошлый раз», так и передай — вернётся самое свежее.',
          ),
          // ⚠️ .nullish(), а НЕ .optional(): Realtime штатно присылает null для
          // незаполненного необязательного параметра, и .optional() отбросил бы
          // весь вызов схемой (разбор 10.10.2026 в create_document).
          kind: z.enum(['note', 'talk', 'chat']).nullish().describe(
            'note — только заметки, talk — только разговоры (резюме и дословные куски), ' +
            'chat — только переписка в чате. Не указывай, если человек не уточнил: ' +
            'искать стоит везде.',
          ),
        }),
        execute: async ({ query, kind }) => {
          try {
            const r = await backend.recall(meta.callId, query, kind ?? undefined);
            return r.items.length
              ? { items: r.items }
              // Пустая выдача — не ошибка: записанного по этой теме может не быть.
              : { items: [], note: 'ничего не нашлось — скажи это вслух и попроси пару тезисов' };
          } catch (e) {
            // Внятный ответ вместо исключения: иначе модель замолчит или
            // начнёт извиняться непонятно за что (как в ask_specialist).
            console.error('recall failed', e);
            return { items: [], note: 'не удалось посмотреть записанное — скажи об этом вслух и не придумывай' };
          }
        },
      }),
      list_specialists: llm.tool({
        description: 'Список доступных специалистов.',
        execute: async () => ({ specialists: meta.specialists }),
      }),
      save_note: llm.tool({
        description:
          'Сохранить заметку в «Заметки» пользователя — туда, где он их держит и потом ищет. ' +
          'Возвращается сразу, БЕЗ текста: он появится в заметках сам. Используй, когда просят ' +
          '«запиши заметку», «сохрани тезисы», «зафиксируй выводы», «запомни это». ' +
          'Это НЕ то же, что create_document: документ — бумага для отправки, он ложится в чат; ' +
          'заметка — памятка себе и ложится в Заметки.',
        parameters: z.object({
          title: z.string().describe('Короткий заголовок заметки'),
          instructions: z.string().describe(
            'Что должно быть в заметке: все выводы и детали из разговора. Пиши подробно — ' +
            'но текст будет писать тот, у кого есть ВЕСЬ разговор, так что пересказывать ' +
            'его целиком не нужно: скажи, на чём сделать упор.',
          ),
          append: z.boolean().nullish().describe(
            'true — если человек просит ДОПОЛНИТЬ или переписать заметку, которую ты уже ' +
            'сохранил в этом разговоре («добавь туда…», «допиши», «ещё добавь»). Тогда ' +
            'обновится та же заметка, а не появится вторая. false или не указывай — новая.',
          ),
        }),
        execute: async ({ title, instructions, append }) => {
          try {
            const r = await backend.note(meta.callId, title, instructions, append ?? undefined);
            return r.status === 'accepted'
              ? { status: 'accepted', title }
              : { status: 'rejected', reason: (r as any).reason };
          } catch (e) {
            console.error('save_note failed', e);
            return { status: 'rejected', reason: 'backend_unavailable', title };
          }
        },
      }),
      add_to_calendar: llm.tool({
        description:
          'Добавить событие или дело в календарь пользователя. Используй, когда просят ' +
          '«добавь», «запиши в календарь», «поставь встречу», «напомни такого-то числа». ' +
          'Передавай фразу ЦЕЛИКОМ, как человек её сказал, вместе со временем и днём — ' +
          'разбирает её та же машинка, что и в приложении. Если в ответе status=clarify, ' +
          'в поле question лежит ровно один недостающий кусок: спроси его вслух и вызови ' +
          'инструмент ещё раз, дописав ответ человека в фразу.',
        parameters: z.object({
          text: z.string().describe(
            'Фраза целиком: что добавить, в какой день и во сколько. ' +
            'Например «занятие Савы с Вероникой завтра в 8:15».',
          ),
        }),
        execute: async ({ text }) => {
          try {
            const r = await backend.calendarAdd(meta.callId, text);
            if (r.status === 'created') {
              return { status: 'created', title: r.title, when: r.whenText, kind: r.kind };
            }
            if (r.status === 'clarify') return { status: 'clarify', question: r.question };
            return { status: r.status, error: r.error };
          } catch (e) {
            console.error('add_to_calendar failed', e);
            return { status: 'error', error: 'backend_unavailable' };
          }
        },
      }),
      create_document: llm.tool({
        description:
          'Составить документ и положить его в чат с пользователем. Возвращается сразу, ' +
          'БЕЗ текста документа — он появится в чате сам. В ответе поле author — тот, кто ' +
          'ДЕЙСТВИТЕЛЬНО его пишет: он может отличаться от того, кого ты назвал, или ' +
          'найтись сам, если ты не назвал никого. Вслух называй именно его. Используй, ' +
          'когда просят «сделай документ», «набросай письмо», «оформи план», «запиши ' +
          'договорённости».',
        parameters: z.object({
          title: z.string().describe('Короткий заголовок документа'),
          instructions: z.string().describe(
            'Что должно быть в документе: суть, для кого, все обсуждённые детали. ' +
            'Пиши подробно — тот, кто будет писать текст, разговора не слышал.',
          ),
          // .nullish(), а НЕ .optional(): Realtime штатно присылает null для
          // необязательного параметра, а optional разрешает только ОТСУТСТВИЕ
          // поля. Живой звонок 10.10.2026: вызов отбросила схема
          // («Expected string, received null»), владелец попросил заметку и
          // решил, что Роман не умеет. Модель повторила через 5 секунд с
          // пустой строкой — но на это нельзя рассчитывать.
          specialist: z.string().nullish().describe(
            'Имя специалиста, если документ по его части — он его и напишет, и ' +
            'документ ляжет в чат с ним. Не указывай, если пишешь сам.',
          ),
        }),
        execute: async ({ title, instructions, specialist }) => {
          try {
            // null от Realtime приводим к «не указан»: контракт бэкенда — отсутствие,
            // а не пустое значение.
            const r = await backend.document(meta.callId, title, instructions, specialist ?? undefined);
            return r.status === 'accepted'
              ? { status: 'accepted', title, author: r.specialist || 'ты сам' }
              : { status: 'rejected', reason: r.reason };
          } catch (e) {
            console.error('create_document failed', e);
            return { status: 'rejected', reason: 'backend_unavailable', title };
          }
        },
      }),
      // Тулы чата появляются только там, где чат есть: в чужой комнате
      // Taler ID или на встрече через мост. У звонка и своих комнат канала
      // нет, и объявлять модели инструмент, который всегда отказывает, —
      // прямой способ получить «я отправил в чат» в пустоту.
      ...(hasChat
        ? {
            /**
             * Прочитать чат встречи.
             *
             * Единственный канал, где ссылки, названия и имена приходят точно,
             * а не как их расслышала модель: на живой встрече 11.09.2026 в чат
             * прилетело `https://ru.wikipedia.org/wiki/Lighttpd` — попробуй
             * расслышать такое на слух.
             *
             * Инструментом, а не контекстом: класть каждое сообщение в
             * контекст модели оказалось нельзя (см. комментарий у meetingChat),
             * да и незачем — чат нужен только когда о нём спрашивают. Отвечать
             * на обращения из чата это не мешает: их ведёт гейт, как и речь.
             */
            read_chat: llm.tool({
              description:
                'Прочитать сообщения из чата встречи. Зови, когда спрашивают про то, ' +
                'что писали в чат: ссылку, название, имя, номер. В чате они написаны ' +
                'точно, а на слух могли прозвучать иначе.',
              parameters: z.object({}),
              execute: async () => {
                if (!meetingChat.length) {
                  return { messages: [], note: 'в чат встречи пока никто не писал' };
                }
                return {
                  messages: meetingChat.map((m) => ({
                    who: m.who,
                    text: m.text,
                    // Личное сообщение — просьба тебе, а не реплика встречи:
                    // модель должна знать это, чтобы не пересказывать его
                    // вслух всем.
                    private: m.private,
                    secondsAgo: Math.round((Date.now() - m.at) / 1000),
                  })),
                };
              },
            }),
            ...(canWriteChat ? {
            write_to_chat: llm.tool({
              description:
                'Написать текстом в чат встречи — сообщение увидят все участники. ' +
                'Зови, когда просят «скинь в чат», и сам, когда в ответе есть то, ' +
                'что на слух не воспринимается: ссылка, адрес, номер, код, короткий ' +
                'список. Голосом скажи, что написал в чат, и не зачитывай написанное ' +
                'вслух. Не длиннее 500 знаков — длинное обрежется. Без эмодзи.',
              parameters: z.object({
                text: z.string().describe('Текст сообщения целиком, готовый к отправке'),
              }),
              execute: async ({ text }) => {
                // Транспорта два, и модели о них знать незачем: в комнате
                // Taler ID пишем их ручкой, на встрече через мост — ручкой
                // бэкенда, которая зовёт send_chat_message у Attendee.
                // Контракт ответа один на оба.
                const r = chat
                  ? await chat.send(text)
                  : await backend
                      .meetingChat(meta.callId, text)
                      .then((x) => (x.sent ? 'sent' : 'failed') as SendResult)
                      .catch((e: any) => {
                        console.error('[чат] отправка не удалась', e?.message);
                        return 'failed' as SendResult;
                      });
                if (r === 'sent') chatEcho.note(String(text));
                console.log(`[чат] ${r === 'sent' ? 'отправлено' : `НЕ отправлено (${r})`}: ${String(text).slice(0, 80)}`);
                // Потолок комнаты — 10 сообщений за 10 секунд. Это
                // единственный отказ, после которого повтор осмыслен, поэтому
                // модель должна отличать его от «не получилось». У моста
                // такого ограничения нет, и этот исход там не встречается.
                if (r === 'rate_limited') {
                  return { status: 'rejected', reason: 'too_fast', retry: 'через несколько секунд' };
                }
                if (r === 'sent') {
                  // Написанное — тоже участие в встрече, и оно обязано попасть
                  // в транскрипт. Промпт прямо велит отвечать текстом и НЕ
                  // зачитывать написанное вслух; без этой строки в резюме
                  // остался бы вопрос участника и ни следа ответа — тем
                  // дырявее, чем лучше модель слушается промпта.
                  // ConversationItemAdded такое не подберёт: вызов тула не
                  // сообщение, и обработчик отсеивает его первым же условием.
                  transcript.push({ role: 'assistant', text: `[в чат] ${text}`, ts: Date.now() });
                  return { status: 'sent' };
                }
                return { status: 'rejected', reason: 'chat_unavailable' };
              },
            }),
            } : {}),
          }
        : {}),
    };
    // Базовых тула пять (ask_specialist, check_schedule, list_specialists,
    // create_document, save_note), write_to_chat — шестой, условный.
    //
    // История этих двух стоит того, чтобы её помнить. save_note был в первой
    // редакции спеки, я его снял, решив, что он дублирует резюме звонка, — и
    // на живом звонке 26.08.2026 владелец попросил документ, а Роману
    // оказалось некуда его положить: так появился create_document в чат.
    // 10.10.2026 владелец попросил «тезисы в виде заметки», получил документ
    // в чат, пошёл в «Заметки», не нашёл ничего и решил, что Роман не умеет.
    // Вывод: это РАЗНЫЕ вещи. Резюме — про что говорили; документ — результат
    // работы, его отправляют; заметка — памятка себе, её ищут в Заметках.

    // Ответы специалистов приходят из бэкенда через data-канал комнаты.
    ctx.room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
      if (topic !== TOPIC) return;
      let msg: any;
      try {
        msg = JSON.parse(new TextDecoder().decode(payload));
      } catch {
        return;
      }
      if (msg?.v !== 1) return; // контракт версионирован — чужую версию не трогаем

      if (msg.type === 'document_ready') {
        // Роман должен узнать, что документ готов, ГДЕ он лежит и что в нём.
        // Иначе он говорил «готовится» и умолкал навсегда: событие про
        // документ в этом обработчике не разбиралось вовсе, а текст ему не
        // отдавался. Живой звонок 26.08.2026.
        // Кто НАПИСАЛ, а не только куда положили.
        //
        // Раньше здесь было «положен в чат с Дмитрием» — это про место, и
        // модель читала его как справку о папке. На встрече 28.08.2026
        // владелец дважды спросил «кто его подготовил» и оба раза получил
        // пересказ содержимого: автор в контексте был, но не как автор.
        const who = msg.specialist
          ? `Его написал ${msg.specialist}, документ лежит в чате с ним`
          : 'Написал его ты сам, документ лежит в чате с тобой';
        pushLine(
          `${INTERNAL_PREFIX}: документ «${msg.title}» готов. ${who}. ` +
          `Скажи вслух, что документ готов, ОБЯЗАТЕЛЬНО назови автора и коротко ` +
          `перескажи суть. Начало текста: ${msg.text || ''}]`,
        );
        // Ссылка — участникам встречи, а не только владельцу.
        //
        // Документ ложится в личный чат владельца в Linkeon, и остальным в
        // комнате он не виден: у них аккаунта у нас нет. Пересказ вслух эту
        // дыру не закрывает — по надиктованному URL не перейти.
        //
        // Отправка асинхронная, но её исход не теряем: Роман к этому моменту
        // уже сказал вслух «документ готов», и молчаливо не ушедшая ссылка
        // выглядела бы как исполненное обещание.
        if (chat && msg.url) {
          const line = `Документ «${msg.title || 'без названия'}»: ${msg.url}`;
          void chat.send(line).then((r) => {
            if (r === 'sent') transcript.push({ role: 'assistant', text: `[в чат] ${line}`, ts: Date.now() });
            else console.error(`[чат] ссылка на документ «${msg.title}» не ушла (${r})`);
          });
        }
        return;
      }
      if (msg.type === 'note_ready') {
        pushLine(
          `${INTERNAL_PREFIX}: заметка «${msg.title}» сохранена в Заметки пользователя. ` +
          `Скажи вслух, что записал, и коротко назови, что именно. Начало текста: ${msg.text || ''}]`,
        );
        return;
      }
      if (msg.type === 'note_failed') {
        const why = msg.reason === 'not_connected'
          ? 'заметки не подключены'
          : msg.reason === 'timeout' ? 'не успело' : 'сбой';
        pushLine(
          `${INTERNAL_PREFIX}: заметку «${msg.title}» сохранить не удалось (${why}). ` +
          `Скажи об этом прямо и предложи записать её в чат документом.]`,
        );
        return;
      }
      if (msg.type === 'document_failed') {
        pushLine(`${INTERNAL_PREFIX}: документ «${msg.title}» не получился (${msg.reason}). Извинись.]`);
        return;
      }
      if (msg.type === 'specialist_answer') {
        // Без этой строки не видно, доехал ли ответ: 06.10.2026 вопрос
        // Александре ушёл, а вернулся ли — по логу не понять.
        console.log(`[коллега] ответ от ${msg.specialist}: ${String(msg.text).length} знаков`);
        pushLine(`${INTERNAL_PREFIX} от коллеги ${msg.specialist}]: ${msg.text}`);
      } else if (msg.type === 'specialist_failed') {
        console.log(`[коллега] ${msg.specialist} не ответил: ${msg.reason}`);
        pushLine(
          `${INTERNAL_PREFIX}: ${msg.specialist} не ответил (${msg.reason}). Извинись и ответь сам.]`,
        );
      }
      // specialist_pending предназначен фронту — игнорируем.

      // Сообщения meet_* разбирает СВОЙ обработчик, зарегистрированный сразу
      // после ctx.connect(). Здесь их нет намеренно: этот обработчик
      // появляется только после ожидания звука, и состав встречи, приехавший
      // в это окно, терялся бы (живая встреча 09.09.2026).
    });

    // Свободен — это именно 'listening'/'idle'. Раньше здесь стояло
    // `newState !== 'speaking'`, и состояние 'thinking' (между запросом ответа
    // и началом речи) считалось свободным: вторая вставка уходила в модель,
    // пока первая ещё генерировалась, и API отбивал её как
    // conversation_already_has_active_response.
    session.on(AgentSessionEventTypes.AgentStateChanged, (ev: AgentStateChangedEvent) => {
      const free = ev.newState === 'listening' || ev.newState === 'idle';
      pending.setBusy(!free);
      if (ev.newState === 'speaking') {
        const line = timeline?.speaking(Date.now());
        if (line) console.log(line);
      }
      // Конец подтверждения «слушаю» — момент погасить микрофон.
      listenMute?.state(ev.newState);
      // Сначала коллеги, потом отложенное обращение: ответа специалиста уже
      // ждут вслух, а отложенный вопрос подождёт ещё один ход. flushDeferred
      // сам увидит занятость, если очередь коллег ход забрала.
      if (free) {
        flushPending();
        flushDeferred();
      }
    });

    // Записи разговора, уже попавшие в транскрипт.
    //
    // ⚠️ Разбор расшифровок владельца 30.10.2026: на 424 реплики пришлось 11
    // дословных повторов реплик Романа, и три из них — в пределах двадцати
    // секунд от первой, сразу после реплики человека. Повтор через минуту
    // модель могла допустить и сама, а такой — больше похож на то, что одна и
    // та же запись доехала сюда дважды. Сверяем по идентификатору записи: если
    // id тот же, это ТА ЖЕ реплика, а не сказанная повторно.
    //
    // ⚠️ Здесь стояло «заслон заодно и есть замер: пока в логе нет строки о
    // повторе, двойной записи не происходит». Вывод неверен и снят 03.11.2026:
    // заслон молчит и тогда, когда повтор принесла ДРУГАЯ запись, — а в
    // расшифровках владельца за те же недели таких повторов 72 на 35
    // разговоров. Замер делает RepeatWatch ниже, и он двусторонний.
    const seenItems = new Set<string>();

    // Повторы считаем ПОСЛЕ отсева внутренних вставок и эха, но ДО сверки по
    // идентификатору: иначе двойная доставка одной записи до счётчика не
    // доходит, и вердикт «та же запись» получить неоткуда.
    const repeats = new RepeatWatch();

    session.on(AgentSessionEventTypes.ConversationItemAdded, (ev: ConversationItemAddedEvent) => {
      if (ev.item.type !== 'message') return; // пропускаем agent_handoff-записи
      const { role, textContent } = ev.item;
      if (!textContent) return;
      const itemId = (ev.item as { id?: string }).id;
      const normalizedRole: 'user' | 'assistant' = role === 'user' ? 'user' : 'assistant';
      // Наши синтетические generateReply()-вставки заводятся с role:'user' —
      // это не реплики пользователя, в транскрипт звонка их не пускаем.
      if (normalizedRole === 'user' && textContent.startsWith(INTERNAL_PREFIX)) return;
      // Эхо подсказки распознаванию.
      //
      // На невнятном куске звука модель возвращает вместо расшифровки сам
      // prompt — «Рабочая встреча на русском языке. Ассистента зовут Роман…».
      // В нём есть имя, поэтому гейт считал это обращением и поднимал Романа
      // отвечать самому себе. Живая встреча 16.09.2026, дважды за десять минут.
      if (normalizedRole === 'user' && isTranscriptionEcho(textContent, agentName)) {
        console.log('[гейт] эхо подсказки распознавания — пропускаю');
        return;
      }
      // Кто это сказал — только для человеческих реплик на встрече: у
      // ассистента говорящий известен и так. Забираем накопленное время речи
      // за отрезок от прошлой реплики до этой, а не снимок «кто активен
      // сейчас»: на момент коммита человек уже замолчал (см. speaker-ledger.ts).
      if (isMeeting && normalizedRole === 'user') {
        currentSpeaker = speakers?.takeDominant(Date.now());
        // Речь человека — доказательство присутствия, не зависящее от вёрстки.
        //
        // Только на мосту: там состав читает со страницы свой бот, и когда
        // зацепка молчит, людей для правил выхода не существует — живая
        // встреча в Телемосте 13.10.2026 кончилась выходом через LOBBY_MS.
        // В своих комнатах и у Taler ID состав берётся из LiveKit и не врёт;
        // лишний источник там только задержал бы выход из опустевшей комнаты.
        //
        // Тот же принцип, что и у meet_speaking выше, — просто у своего бота
        // событий речи нет, и свидетельство приходится брать из расшифровки.
        if (isBridged) occupancy?.speechHeard(Date.now());
      }
      const repeat = repeats.note(normalizedRole, textContent, itemId, Date.now());
      if (repeat) console.log(repeatLine(repeat));
      // Одна и та же запись, доехавшая дважды, в транскрипт не идёт. Повтор
      // другой записью — идёт: если модель правда сказала это заново, запись
      // об этом верна.
      if (itemId) {
        if (seenItems.has(itemId)) return;
        seenItems.add(itemId);
      }

      transcript.push({
        role: normalizedRole,
        text: textContent,
        ts: Date.now(),
        ...(isMeeting && normalizedRole === 'user' && currentSpeaker
          ? { speaker: currentSpeaker }
          : {}),
      });

      if (!gate) return;
      if (normalizedRole === 'assistant') {
        // Текстом, а не фактом реплики: отговорка «я не расслышал вопрос»
        // окно продолжения продлевать не должна.
        gate.noteReplied(Date.now(), textContent);
        return;
      }
      // Реплика человека: спрашиваем гейт, дать ли модели ход. Синтетические
      // вставки (ответы коллег, готовые документы) сюда не попадают — они
      // отсеяны выше по INTERNAL_PREFIX и звучат всегда, их уже ждут.
      // Говорящего передаём в гейт: окно продолжения действует только для
      // того, кто ассистента позвал. Иначе вопрос, заданный одним участником
      // другому, поднимает его посреди чужого разговора.
      const decision = gate.decide(textContent, Date.now(), currentSpeaker);
      // Решение гейта — в лог вместе с текстом, который его вызвал.
      //
      // Без этой строки «не расслышал имя», «в режиме слушателя» и «окно
      // закрыто» выглядят одинаково: ассистент просто молчит. Ровно на этом
      // 28.08.2026 ушёл час — оказалось, распознавание превращало «Роман» в
      // «Норман», но увидеть это можно было только по транскрипту после
      // окончания встречи.
      console.log(`[гейт] ${decision} ← «${textContent.slice(0, 80)}»`);
      noteListening();
      switch (decision) {
        case 'respond':
          // Именно эта реплика, а не «разговор целиком»: иначе модель
          // отвечает на вопрос, который слышала полчаса назад в молчании.
          replyOrDefer({ instructions: answerTo(textContent) });
          break;
        case 'ack_listen':
          replyOrDefer({ instructions: listenAck(agentName) });
          break;
        case 'ack_resume':
          replyOrDefer({ instructions: resumeAck() });
          break;
        case 'leave':
          leaveByRequest();
          break;
        case 'silent':
          break;
      }
    });

    /**
     * Уйти по просьбе с встречи: попрощаться и выйти.
     *
     * Прощание обязательно, и не из вежливости: участники должны понять, что
     * ассистент ушёл, а не замолчал. Разницу между «молчит» и «вышел» на слух
     * иначе не уловить — на встрече 14.09.2026 люди сорок девять минут были
     * уверены, что ассистент их не слышит, хотя он был рядом.
     *
     * Уходим ПОСЛЕ прощания, а не одновременно: `session.close()` обрывает
     * незаконченную речь на полуслове. Ждём недолго — пять секунд хватает на
     * две фразы, а держать встречу дольше из-за собственного прощания нельзя.
     *
     * Повторную просьбу игнорируем: «Роман, завершай» часто говорят дважды, и
     * второй вызов обрывал бы прощание, начатое первым.
     */
    let leaving = false;
    function leaveByRequest(): void {
      if (leaving) return;
      leaving = true;
      console.log('[гейт] просьба уйти — прощаемся и выходим');
      replySafe({ instructions: farewell() });
      setTimeout(() => {
        void (async () => {
          try { await session.close(); } catch (e) { console.error('session.close()', e); }
          try { await ctx.room.disconnect(); } catch (e) { console.error('room.disconnect()', e); }
        })();
      }, FAREWELL_MS).unref?.();
    }

    // Разметка говорящего. LiveKit определяет активного сам — считать
    // громкость руками не нужно.
    // НЕ на мосту: наша комната там пуста по замыслу (звук идёт вебсокетом,
    // второй комнаты нет), и подписка слушала бы тишину — на каждый пустой тик
    // активные затирались бы в пустой список, перетирая разметку, которую ведёт
    // presence из вебхука meet_speaking (обработчик выше). Находка ревью
    // 07.09.2026.
    if (isMeeting && !isBridged) {
      const stage = foreign ?? ctx.room;
      // Себя из активных вычёркиваем. LiveKit держит в activeSpeakers и
      // локального участника, а в чужой комнате локальный — это мы: собственный
      // голос ассистента приезжал меткой говорящего на реплику человека. На
      // встрече 07.09.2026 шесть реплик уехали в транскрипт с
      // speaker='Роман · ассистент Дмитрий' и ролью user — выглядело так, будто
      // он слышит сам себя как участника.
      (stage as any).on(RoomEvent.ActiveSpeakersChanged, (active: any[]) => {
        // Личность читаем внутри колбэка, а не при подписке: на момент
        // регистрации обработчика localParticipant может быть ещё не заполнен,
        // и фильтр молча выродился бы в «никого не исключаем».
        const selfIdentity = stage.localParticipant?.identity;
        // Всех активных, а не первого: при хоровой речи время начисляется
        // каждому, и реплику заберёт тот, кто говорил дольше.
        speakers?.setActive(
          (active || [])
            .filter((p) => p && p.identity !== selfIdentity)
            .map((p) => p.name || p.identity)
            .filter(Boolean),
          Date.now(),
        );
      });
    }

    /**
     * Написанное в чате комнаты — такое же обращение, как сказанное вслух.
     *
     * Проходит через тот же гейт по имени: комната общая, участники пишут и
     * друг другу тоже, и отвечать на каждое сообщение ассистент не должен.
     * Своё эхо отсеивает ExternalRoomChat.parse — их сервер возвращает нам
     * наши же отправки тем же пакетом.
     */
    if (foreign && chat) {
      foreign.on(RoomEvent.DataReceived, (payload: Uint8Array) => {
        const msg = chat!.parse(payload);
        if (!msg) return;
        console.log(`[чат] ${msg.name}: ${msg.text.slice(0, 80)}`);
        // Буфер один на оба транспорта: инструмент чтения не должен знать,
        // комната это или мост.
        noteChat(msg.name, msg.text);

        // В транскрипт — с автором. Имя приходит от их сервера, то есть не
        // угадано по активности микрофона, как у речи. Но это и ДРУГАЯ строка
        // из другого источника: у речи берётся `p.name || p.identity` из
        // LiveKit. Совпадают ли они для одного человека — вопрос к живой
        // встрече; если нет, он раздвоится в транскрипте.
        transcript.push({ role: 'user', text: msg.text, ts: Date.now(), speaker: msg.name });

        // Гейт есть всегда, где есть чат: chat ⇒ isForeign ⇒ isMeeting. Ветка
        // «нет гейта — отвечаем на всё» была бы самой опасной из возможных.
        const decision = gate!.decide(msg.text, Date.now(), msg.name);
        console.log(`[гейт/чат] ${decision} ← «${msg.text.slice(0, 80)}»`);
        noteListening();
        switch (decision) {
          case 'respond':
            // userInput, а не instructions, и это не стилистика.
            //
            // generateReply заводит user-сообщение в контексте модели ТОЛЬКО
            // из userInput (agent_session.js: userMessage строится из
            // options.userInput). С instructions Роман отвечает на написанное
            // и тут же о нём забывает: спросили в чате про смету на 200
            // квадратов, он ответил, а на голосовое «а если 300?» отвечать
            // уже не по чему.
            //
            // Обёртка INTERNAL_PREFIX — та же, что у ответов специалистов:
            // строка осядет в контексте, но не попадёт ни в транскрипт (мы
            // записали его выше сами, с точным автором), ни второй раз в гейт.
            replyOrDefer({ userInput: `${INTERNAL_PREFIX}: ${answerToChat(msg.name, msg.text)}]` });
            break;
          case 'ack_listen':
            replyOrDefer({ instructions: listenAck(agentName) });
            break;
          case 'ack_resume':
            replyOrDefer({ instructions: resumeAck() });
            break;
          case 'silent':
            break;
        }

      });
    }

    // OpenAI Realtime отчитывается по аудио-токенам через 'realtime_model_metrics'
    // — это один из вариантов объединения AgentMetrics, у остальных (llm/stt/tts/…)
    // этих полей просто нет.
    session.on(AgentSessionEventTypes.MetricsCollected, (ev: MetricsCollectedEvent) => {
      if (ev.metrics.type === 'realtime_model_metrics') {
        audioIn += ev.metrics.inputTokenDetails.audioTokens;
        audioOut += ev.metrics.outputTokenDetails.audioTokens;
        // Кешированный вход — отдельно, иначе он оплачивается как свежий.
        //
        // `inputTokenDetails.audioTokens` — это ВЕСЬ аудио-вход хода, вместе с
        // переигранным контекстом разговора. У Realtime кеш стоит на два
        // порядка дешевле свежего звука, а бэкенд считал всё по полной ставке.
        // Встреча 07.09.2026: 107 642 входящих аудио-токена за 69 минут при
        // том, что живой речи там от силы на 41 000 — остальное переигранный
        // контекст, то есть кеш. Себестоимость разговора вышла завышенной
        // примерно вдвое.
        //
        // Берём именно cachedTokensDetails.audioTokens, а не cachedTokens:
        // второй складывает текст со звуком, и вычесть его из аудио нельзя.
        // Поля нет — считаем кеш нулевым, то есть ровно как считали раньше.
        cachedAudioIn += ev.metrics.inputTokenDetails.cachedTokensDetails?.audioTokens ?? 0;
      }
    });

    // Плагин сам переоткрывает WS каждые maxSessionDuration (по умолчанию 20 мин),
    // чтобы не упереться в серверный лимит OpenAI — это внутренний реконнект,
    // разговор не рвётся. Ниже — отдельный, более грубый предохранитель на
    // ОБЩУЮ длину звонка (продуктовое решение, не обход API-лимита): если что-то
    // пойдёт не так и звонок зависнет на час, лучше вежливо свернуть его, чем
    // жечь токены бесконечно.
    //
    // Встреча — два часа против часа у звонка: переговоры регулярно длиннее
    // часа. Это второй предохранитель; первый живёт в Occupancy и срабатывает
    // раньше. Держать их согласованными: если тот промолчит, последним рубежом
    // остаётся этот.
    const SESSION_LIMIT_MS = (isMeeting ? 2 : 1) * 60 * 60 * 1000;
    const warnAt = setTimeout(() => {
      pushLine(
        `${INTERNAL_PREFIX}: до конца звонка минута. Подведи короткий итог и попрощайся.]`,
      );
    }, SESSION_LIMIT_MS - 60_000);
    // unref обязателен: без него часовой таймер держит event loop, процесс
    // задания не может завершиться после закрытия сессии, и фреймворк через
    // минуту убивает его как «job is unresponsive» — вместе с недоотправленным
    // complete. Так дважды терялся транскрипт (25 и 26.08.2026).
    warnAt.unref?.();

    // Именно ЗАВЕРШАЕМ, а не только помечаем в БД. Раньше у предохранителя
    // здесь был один backend.failed(): статус менялся на 'failed', а
    // Realtime-сессия жила дальше и тарифицировалась — единственный
    // предохранитель по деньгам ничего не останавливал. Плюс подоспевший
    // следом complete перетирал 'failed' обратно на 'completed'.
    //
    // Зовут двое — предохранитель и сторож приёма, — и SDK может закрывать
    // сессию сам после невосстановимой ошибки. session.close() очередь не
    // проверяет: второй вызов гонит слив и закрытие записи повторно.
    let ending = false;
    const endSession = async () => {
      if (ending) return;
      ending = true;
      try {
        if (!(session as any).closingTask) await session.close();
      } catch (e) {
        console.error('session.close() failed', e);
      }
      try {
        await ctx.room.disconnect();
      } catch (e) {
        console.error('room.disconnect() failed', e);
      }
    };
    const hardStop = setTimeout(() => void endSession(), SESSION_LIMIT_MS);
    hardStop.unref?.();

    // Итоги отправляем при ПЕРВОМ же признаке конца звонка, а не только из
    // shutdown-колбэка. Полагаться на shutdown оказалось нельзя: фреймворк
    // может убить процесс раньше, чем колбэк доработает, и тогда транскрипт
    // теряется молча — так пропали разговоры на 11 и 20 минут.
    let sent = false;

    /**
     * ⚠️ Чем кончился звонок: человек положил трубку или связь порвалась.
     *
     * Сама сессия этого не знает — её CloseReason на оба случая отвечает
     * `participant_disconnected`. Знает LiveKit: у уходящего участника есть
     * СВОЯ причина, и `client_initiated` там отличается от `signal_close`.
     * До 29.10.2026 её никто не забирал, и сервер считал обрыв прощанием:
     * при перезвоне после обрыва Роман здоровался заново вместо «нас
     * прервало» (разговор владельца 28.10.2026).
     *
     * Берём только собеседника — личность вида `user_<id>` выдаёт бэкенд при
     * создании токена. Уход специалиста или бота встречи к тому, попрощался
     * ли человек, отношения не имеет.
     */
    let userDisconnect: string | undefined;
    let closeReason: string | undefined;
    ctx.room.on(RoomEvent.ParticipantDisconnected, (p: any) => {
      const who = String(p?.identity || '');
      const why = disconnectName(p?.disconnectReason);
      console.log(`участник ушёл: ${who || '?'} (${why ?? 'причина не пришла'})`);
      if (who.startsWith('user_')) userDisconnect = why;
    });
    // Прогресс-флаш транскрипта раз в 15с ВО ВРЕМЯ звонка: сбой Realtime API / пересоздание
    // сессии больше не теряют разговор — уже сказанное уходит на бэкенд ДО любого обрыва.
    // Бэкенд стейджит keep-longest; финальный complete берёт самый полный (owner 2026-09-01:
    // потерялся 20-мин разговор — в записи осталось только приветствие).
    const progressFlush = setInterval(() => {
      if (sent || transcript.length === 0) return;
      void backend
        .progress(meta.callId, transcript, roster?.list)
        .catch((e) => console.error('progress flush не отправлен', e));
    }, 15_000);
    progressFlush.unref?.();
    const sendComplete = async (why: string) => {
      if (sent) return;
      sent = true;
      clearInterval(progressFlush);
      clearTimeout(warnAt);
      clearTimeout(hardStop);
      try {
        await backend.complete(
          meta.callId,
          transcript,
          {
            audioInputTokens: audioIn,
            cachedAudioInputTokens: cachedAudioIn,
            audioOutputTokens: audioOut,
            model,
          },
          { disconnect: userDisconnect, close: closeReason },
          roster?.list,
        );
        console.log(`complete отправлен (${why}), реплик: ${transcript.length}`);
      } catch (e) {
        console.error(`complete не отправлен (${why})`, e);
      }
    };

    /**
     * Кто остался во встрече и пора ли выходить.
     *
     * У звонка этого нет: там собеседник один, и его уход закрывает сессию
     * штатным closeOnDisconnect. На встрече мы этот механизм отключили — он
     * обрывал бы разговор, когда выйдет первый вошедший, — поэтому решение
     * принимаем сами.
     */
    if (occupancy) {
      if (isBridged) {
        // Состав приезжает вебхуками (обработчик meet_participant выше сам
        // ведёт occupancy.joined/left и зовёт syncFromPresence). Здесь только
        // начальная раздача: до первого события гейт обязан быть строгим,
        // а не solo, — участников пока не показывал никто.
        syncFromPresence();
      } else {
        // Уже сидящие до нашего входа: participantConnected по ним не придёт, и
        // без этого прохода начавшаяся раньше встреча считалась бы пустой, а
        // ассистент вышел бы через LOBBY_MS.
        // Считаем участников ТОЙ комнаты, где идёт разговор: в своей при чужой
        // встрече никого нет и не будет, и ассистент вышел бы сразу.
        const stage = foreign ?? ctx.room;
        for (const [identity, p] of stage.remoteParticipants) {
          occupancy.joined(identity);
          roster?.seen(p.name || identity, Date.now());
        }

        /**
         * Наедине ассистент отвечает без имени.
         *
         * Гейт по имени защищает от вмешательства в ЧУЖОЙ разговор, а при одном
         * собеседнике чужого разговора не бывает. Считаем удалённых участников
         * комнаты разговора: сам ассистент в ней локальный и в счёт не идёт.
         */
        const syncSolo = () => {
          // РОВНО один, а не «не больше одного»: пустая комната — это не
          // разговор наедине, а встреча, где люди ещё не собрались или уже
          // разошлись. При `<= 1` гейт в пустой комнате срывался в свободный
          // режим, и ассистент отвечал на любой шум без обращения по имени.
          // Правило пришло из presence.ts, где оно было с самого начала:
          // «ровно ноль — это НЕ наедине». Здесь стояло `<= 1`, и это
          // вскрылось на живой встрече 10.09.2026, когда комната опустела.
          const solo = stage.remoteParticipants.size === 1;
          gate?.setSolo(solo);
          console.log(`[гейт] участников: ${stage.remoteParticipants.size} → ${solo ? 'наедине' : 'строгий гейт'}`);
        };
        syncSolo();

        stage.on(RoomEvent.ParticipantConnected, (p: any) => {
          occupancy.joined(p.identity);
          roster?.seen(p.name || p.identity, Date.now());
          syncSolo();
          void backend.meetingFirstHuman(meta.callId).catch(() => {
            // Отметка «встреча началась» — учётная, ради неё встречу не рвём.
          });
        });
        stage.on(RoomEvent.ParticipantDisconnected, (p: any) => {
          occupancy.left(p.identity);
          syncSolo();
        });
      }

      // Таймер вердикта общий для всех ветвей: verdict() читает только
      // occupancy, а для isBridged его ведёт обработчик meet_participant выше.
      const watch = setInterval(() => {
        const verdict = occupancy.verdict(Date.now());
        if (verdict === 'stay') return;
        clearInterval(watch);
        console.log(`выходим из встречи: ${verdict}`);
        void (async () => {
          if (verdict === 'never_started') {
            await backend.failed(meta.callId, 'во встречу так никто и не пришёл').catch(() => {});
          }
          try { await session.close(); } catch (e) { console.error('session.close()', e); }
          try { await ctx.room.disconnect(); } catch (e) { console.error('room.disconnect()', e); }
        })();
      }, 5_000);
      // unref обязателен: без него таймер держит event loop, процесс задания не
      // может завершиться, и фреймворк убивает его как «job is unresponsive» —
      // вместе с недоотправленным complete.
      watch.unref?.();
    }

    // Закрытие сессии — самый ранний надёжный сигнал: он приходит сразу после
    // того, как собеседник отключился, и процесс тогда ещё жив.
    session.on(AgentSessionEventTypes.Close, (ev?: { reason?: string }) => {
      sessionClosed = true;
      // Причина закрытия сама по себе неразличима (`participant_disconnected`
      // и на отбой, и на обрыв), но отделяет сбой сессии и наш предохранитель
      // по времени от ухода собеседника. Раньше аргумент события отбрасывался.
      closeReason = ev?.reason;
      void sendComplete('session_closed');
    });
    ctx.addShutdownCallback(async () => {
      await sendComplete('shutdown');
      // Чужую комнату закрываем сами: она не наша, и брошенный участник
      // останется висеть у них в списке.
      try { await foreignOutput?.close(); } catch {}
      try { await foreign?.disconnect(); } catch {}
      // Хаб закрывает и соединение, и слушающий порт: он их владелец. Своей
      // очереди звука у вывода нет, и метода close() у него, в отличие от
      // ExternalRoomAudioOutput, тоже — публиковать и снимать дорожку здесь
      // нечего.
      attendeeHub?.close();
    });

    // Свой вход выставляем ДО start() — это поддержанный фреймворком порядок.
    // Присвоить ПОСЛЕ значит отдать поле в гонку с RoomIO, на которой
    // ассистент трижды оставался глухим (27–28.08.2026).
    //
    // Но одного этого НЕ ХВАТАЕТ, и здесь была главная поломка встреч:
    // подстановку обязан дополнять `audioEnabled: false` у session.start(),
    // иначе RoomIO затрёт наш вход своим. Подробности — там же, у флага.
    if (isMeeting) {
      if (isBridged && attendeeHub) {
        // Мост: звук целиком в вебсокете, комнаты для него нет вовсе — ни
        // своей, ни чужой. Оба конца держат ХАБ, а не сокет: сокет сменится
        // при первом же переподключении моста.
        session.input.audio = new AttendeeAudioInput(attendeeHub);
        session.output.audio = new AttendeeAudioOutput(attendeeHub);
        console.log('[вход] звук моста подставлен до старта сессии');
      } else {
        // Оба конца — на ту комнату, где идёт разговор. Микшер принимает любую,
        // правок не потребовал.
        const stage = foreign ?? ctx.room;
        session.input.audio = new MixedRoomAudioInput(stage);
        if (foreign) {
          foreignOutput = new ExternalRoomAudioOutput(foreign, displayName);
          session.output.audio = foreignOutput;
        }
        console.log(`[вход] микшер подставлен до старта сессии (${foreign ? 'чужая' : 'своя'} комната)`);
      }
    }

    const agentObj = new voice.Agent({
      instructions: isMeeting
        ? meetingInstructions({
            name: agentName,
            persona: meta.agentPersona || '',
            // Для ответа на прямой вопрос «кто ты». Во вступлении имени
            // владельца больше нет — см. meetingIntro().
            ownerName: meta.ownerName,
            preamble: meta.preamble,
            specialists: meta.specialists,
            // Ровно то же условие, что и у тулов: промпт и набор инструментов
            // обязаны совпадать.
            hasChat,
            canWriteChat,
            // Лента до прихода бывает только у комнаты: мост историю чата
            // отдаёт отдельной ручкой, и мы её пока не спрашиваем.
            chatHistory: chatHistory.map((m) => `${m.name}: ${m.text}`),
          })
        : callInstructions(meta.preamble, meta.specialists),
      tools,
    });

    try {
      await session.start({
        agent: agentObj,
        // Комната СЕССИИ — та, где идут люди.
        //
        // Здесь я ошибся на живой встрече 02.09.2026: подменил вход и выход на
        // чужую комнату, а саму сессию оставил привязанной к нашей — пустой по
        // замыслу. RoomIO не нашёл в ней ни одного участника и остановил
        // планировщик речи: `skipping user input, speech scheduling is paused`.
        // Ассистент не произнёс даже представления, хотя звук из чужой комнаты
        // шёл исправно — микшер насчитал десять тысяч кадров.
        //
        // Наша комната по-прежнему нужна, но только ради job: жизненный цикл,
        // учёт и reaper завязаны на неё. Разговор же целиком в чужой.
        //
        // Для Meet комнату НЕ передаём вовсе: разговор идёт вне LiveKit
        // целиком, второй комнаты, как у Taler ID, тоже нет — привязывать
        // сессию некуда. Это поддержанный фреймворком режим, а не обход:
        // room в session.start() необязателен (agent_session.d.ts:434),
        // RoomIO заводится только веткой `else if (room && !this._roomIO)`
        // (agent_session.js:397) — без комнаты его не будет вовсе, а
        // дальнейшие обращения к ней в этом файле guarded через `if (room …)`.
        // AgentActivity.start() при этом всё равно безусловно снимает паузу
        // планировщика (agent_activity.js:490, пауза стартует в true — :173),
        // а shouldDiscardInputAudio() зависит только от прогрева эхоподавления
        // и неперебиваемой реплики, не от комнаты и не от связанного участника
        // (agent_activity.js:1046-1052). Наша комната при этом всё равно
        // подключена через ctx.connect() выше — по ней идут job и дата-канал,
        // сессия просто о ней не знает.
        ...(isBridged ? {} : { room: foreign ?? ctx.room }),
        // Оба флага — про то, чтобы встречу слышал наш микшер и чтобы она не
        // обрывалась на первом вышедшем. Обоснование целиком, вместе с
        // замерами, — в session-options.ts: там же оно проверяется тестом по
        // коду установленного SDK.
        ...(isMeeting ? { inputOptions: meetingInputOptions() } : {}),
      });

      // СТОРОЖ ЗАВИСШЕГО ОТВЕТА (28.10.2026) — подробности в stuck-generation.ts.
      //
      // Ответ без response.done запирает плановое переоткрытие сокета плагина,
      // и на двадцатой минуте ассистент глохнет до конца встречи — так прошли
      // встречи 20.10 и 27.10. Ставим на ВСЕ сессии, не только встречи: замок
      // в плагине общий, у звонка просто реже бывает прерванный ответ.
      const startedRt = realtimeOf(session);
      if (startedRt) attachResponseLog(startedRt);
      const stuckGuard = new StuckGenerationGuard(() => realtimeOf(session));
      // unref — по той же причине, что у всех таймеров здесь: иначе процесс
      // задания не завершится после закрытия сессии.
      setInterval(() => stuckGuard.check(Date.now()), GUARD_TICK_MS).unref?.();

      // СТОРОЖ ПРИЁМА (10.11.2026) — подробности в input-watch.ts.
      //
      // Модель сказала «речь началась» и замолчала: на встрече 10.11.2026 так
      // Роман оглох на 26 минут до конца. Сторож переоткрывает сокет, а не
      // помогло — закрывает сессию: глухой ассистент хуже ушедшего.
      if (startedRt) {
        const inputWatch = new InputWatch(startedRt);
        const inputTimer = setInterval(() => {
          if (sessionClosed) return clearInterval(inputTimer);
          if (inputWatch.check() !== 'dead') return;
          clearInterval(inputTimer);
          void endSession();
        }, INPUT_WATCH_TICK_MS);
        inputTimer.unref?.();
      }

      // СТОРОЖ ПУСТОГО ЗВОНКА (26.10.2026).
      //
      // Что было. Человек нажимает «позвонить», бэкенд заводит строку и
      // раздаёт job, воркер входит в комнату и произносит «Роман на связи» —
      // а собеседник не подключается вовсе. Шесть таких звонков за три недели
      // (24.10 11:05, 23.10 10:23, 11.10 09:27 и ещё три). В логе воркера
      // видно по отсутствию строки participant_identity: комната остаётся
      // пустой, через пять минут LiveKit удаляет её по emptyTimeout, процесс
      // задания гибнет вместе с недоотправленным complete — и строка звонка
      // висит в 'dialing', пока её через 70 минут не подберёт реапер.
      //
      // Для владельца это выглядело как «нажал, и ничего не произошло»: ни
      // разговора, ни следа, ни объяснения.
      //
      // Поэтому: полторы минуты — и если в комнате по-прежнему никого, честно
      // закрываемся с причиной, которую человек увидит в чате. Полторы, а не
      // пять: за это время нормальное подключение успевает трижды, а Realtime
      // перестаёт жечь сессию в пустоту. Встречи сторож не касается — там
      // пустая комната штатна, людей ждут минутами.
      if (!isMeeting) {
        const EMPTY_CALL_MS = 90_000;
        const guard = setTimeout(() => {
          if (sessionClosed || sent) return;
          if ((ctx.room.remoteParticipants?.size ?? 0) > 0) return;
          void (async () => {
            console.log('[звонок] собеседник так и не подключился — закрываюсь');
            // failed, а не complete: разговора не было, списывать не за что,
            // а причину человек должен увидеть.
            sent = true;   // complete больше не нужен и не должен уехать следом
            await backend
              .failed(meta.callId, 'собеседник не подключился к звонку')
              .catch((e) => console.error('failed не отправлен', e));
            try { await session.close(); } catch { /* уже закрыта */ }
            try { await ctx.room.disconnect(); } catch { /* уже отключены */ }
          })();
        }, EMPTY_CALL_MS);
        guard.unref?.();
        // Пришёл — сторож больше не нужен.
        ctx.room.on(RoomEvent.ParticipantConnected, () => clearTimeout(guard));
      }

      // С этого момента generateReply работает. До него в чужой комнате мы
      // уже сидим и уже слышим её чат — см. sessionStarted выше.
      sessionStarted = true;

      if (isBridged && attendeeHub) {
        // Звук потерян окончательно — то есть бот не вернулся за отведённые
        // хабу полторы минуты. Сам обрыв сюда не доходит: он внутреннее дело
        // хаба, иначе встреча кончалась бы на первом же сетевом чихе, как
        // 09.09.2026. Без этой подписки ассистент говорил бы в пустоту до
        // двухчасового потолка, а вход тикал бы тишиной — неотличимо от
        // «никто не говорит». Подписка ЗДЕСЬ, а не выше, потому что закрывать
        // до session.start() ещё нечего; хаб отдаёт уже случившуюся потерю
        // сразу при подписке.
        /**
         * Уйти из встречи по причине, не зависящей от состава.
         *
         * Разъединение комнаты здесь ОБЯЗАТЕЛЬНО, и одной session.close()
         * мало: 09.09.2026 задание после обрыва звука прожило ещё
         * четырнадцать минут — тикало тишиной и держало единственный порт под
         * Meet, то есть запирало следующий вход, — и вышло только по вердикту
         * `never_started`. А с исправленным составом вердикт был бы `stay`
         * (люди-то во встрече остались), и задание висело бы до двухчасового
         * потолка.
         */
        const abortMeet = async (log: string, reason: string): Promise<void> => {
          console.log(`[мост] ${log}`);
          await backend.failed(meta.callId, reason).catch(() => {});
          try { await session.close(); } catch (e) { console.error('session.close()', e); }
          // Порт отпускаем здесь, а не на завершении процесса: процесс задания
          // живёт ещё долго после конца разговора, а порт под звук один на весь
          // воркер — занятый, он не даёт начать следующую встречу.
          attendeeHub?.close();
          try { await ctx.room.disconnect(); } catch (e) { console.error('room.disconnect()', e); }
        };
        attendeeHub.onLost(() => {
          void abortMeet('звук Attendee потерян — уходим', 'звук встречи оборвался');
        });
        // Терминальное состояние бота: теперь есть что закрывать. До этой
        // строки его принимал раунд ожидания звука выше.
        onMeetFatal = (reason) => {
          if (sawHuman) {
            // Встреча БЫЛА. Значит это её конец, а не отказ: хозяин закрыл
            // встречу для всех (в Zoom это обычное дело), бота вывели или
            // площадка отключилась. Помечать звонок `failed` нельзя — есть
            // транскрипт, резюме и что списать, и штатное завершение сделает
            // всё это само по закрытию сессии.
            //
            // Проверено живой встречей Zoom 10.09.2026: прежняя редакция
            // успевала записать «Звонок не состоялся: бот Attendee: ended», и
            // только пришедшее следом complete переписывало запись на
            // completed. Повезло с порядком; не дожил бы воркер —
            // состоявшийся разговор остался бы «не состоявшимся».
            console.log(`[мост] встреча закончилась: ${reason}`);
            void (async () => {
              try { await session.close(); } catch (e) { console.error('session.close()', e); }
              attendeeHub?.close();
              try { await ctx.room.disconnect(); } catch (e) { console.error('room.disconnect()', e); }
            })();
            return;
          }
          void abortMeet(`встреча не состоялась: ${reason} — уходим`, reason);
        };
        // Могло приехать, пока сессия стартовала.
        if (meetFatal) onMeetFatal(meetFatal);
      }


      // Первую фразу задаём явно, а не отдаём модели на импровизацию.
      //
      // Она же — сигнал «трубку сняли»: до неё пользователь слышит гудки
      // дозвона (см. ringback.ts во фронте), и переход от гудков к живому
      // голосу должен читаться так же однозначно, как в телефоне.
      //
      // До первой реплики пользователя у Realtime нет звукового сигнала о
      // языке, и он берёт английский по умолчанию — текстовая инструкция в
      // промпте на это не влияет. Живой звонок 25.08.2026: «Hi there! Great
      // to meet you», и только на русский вопрос модель переключилась сама.
      replySafe({
        instructions: isMeeting
          ? meetingIntro(agentName)
          : callIntro(),
      });
    } catch (e: any) {
      await backend.failed(meta.callId, e?.message || 'session start failed');
      throw e;
    }
  },
});

cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: 'linkeon-voice-host',
    // Health-порт воркера. Дефолт SDK в production — 8081, а на прод-хосте его
    // уже занимает nginx (10.10.0.1:8081): процесс падал с EADDRINUSE и уходил
    // в цикл перезапусков pm2. Порт вынесен в env, чтобы не искать свободный
    // заново на другом хосте.
    port: Number(process.env.VOICE_HOST_PORT || 8137),
    // realtime-прокси нечего прогревать; дефолт min(cores,4) держит лишние
    // процессы впустую
    numIdleProcesses: 1,
  }),
);
