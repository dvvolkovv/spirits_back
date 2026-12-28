// src/chat/chat-tools.ts
import { Injectable, Logger, Optional } from '@nestjs/common';
import { MiscService } from '../misc/misc.service';
import { PgService } from '../common/services/pg.service';
import { VideoService, InsufficientTokensError } from '../video/video.service';
import { CreateVideoJobDto } from '../video/video.dto';
import { RoutineStore, ENERGY_PROMPT } from '../routine-push/routine-store.service';
import { CalendarService } from '../calendar/calendar.service';
import { CalEvent, EVENT_REMINDER_MIN, PendingReminder } from '../calendar/calendar.types';
import { MAX_INTERVAL, Recurrence, expandOccurrences } from '../calendar/recurrence';
import { SpeechService } from '../speech/speech.service';
import { TOP_UP_URL } from '../tokens/balance-context.service';
import { HumanDesignToolService, type HdToolResult } from '../human-design/hd-tool.service';
import { IMAGE_TOKENS_HD, imageTokens } from '../misc/image-pricing';
import { VkAdDraftService, type AdDraft } from '../vk-ads-user/vk-ad-draft.service';
import { VkAdsAccountService } from '../vk-ads-user/vk-ads-account.service';
import { isOwnImageUrl } from '../vk-ads-user/vk-ad-creatives';
import { TimezoneService } from '../common/services/timezone.service';
import { DEFAULT_TZ, instantToLocal, isValidTz, offsetIso } from '../common/timezone';

/**
 * Подсказка ассистенту к отказу по балансу (бэклог faa0d127, 16.11.2026):
 * кроме кода ошибки у него не было выхода, и разговор кончался отказом. Сумм и
 * ссылок здесь нет: вне магазинной сборки их несёт блок баланса, а в магазинной
 * правило 4 (result-rules.ts) запрещает говорить о деньгах.
 */
export const INSUFFICIENT_TOKENS_HINT =
  'Не повторяй этот же вызов. Предложи человеку вариант, который возможен сейчас: качество std вместо hd, если оно укладывается в баланс, или то, что можно сделать своими средствами без платной генерации (например, схему или простой рисунок в SVG — с согласия человека и с оговоркой, что это не генерация нейросетью; доработать готовый файл из рабочей папки). Спроси, как продолжить.';

/**
 * Единый ответ инструмента на нехватку токенов.
 *
 * Собран в одном месте намеренно: раньше шесть точек отказа собирали объект
 * руками, и седьмая приехала бы без ссылки на пополнение — ассистент в этот
 * момент импровизирует, потому что кроме кода ошибки у него ничего нет.
 */
export function insufficientTokens(balance: number, required: number) {
  return {
    ok: false as const,
    error: 'insufficient_tokens' as const,
    balance,
    required,
    shortfall: Math.max(0, required - balance),
    topUpUrl: TOP_UP_URL,
    hint: INSUFFICIENT_TOKENS_HINT,
  };
}

/** Момент → местное время человека со смещением: read_calendar отдаёт его модели как есть. */
function toLocalIso(utcIso: string, tz: string): string {
  const d = new Date(utcIso);
  return isNaN(d.getTime()) ? utcIso : offsetIso(instantToLocal(d, tz), tz);
}

/** Аргумент пояса — один на календарь и регулярные сообщения (needTimezone). */
const TIMEZONE_ARG = {
  type: 'string',
  description:
    'Часовой пояс человека, IANA (напр. "Europe/Moscow"). Обычно НЕ передавай: пояс известен из профиля. ' +
    'Передай, если вернулся need_timezone или человек сказал, что он теперь в другом городе.',
};

export const CHAT_TOOLS = [
  {
    name: 'generate_image',
    description:
      'Generate a single image from a text prompt using Nano Banana 2 (Gemini 3.1 Flash Image, std) or Nano Banana Pro (Gemini 3 Pro Image, hd). Use whenever the user asks for an image, picture, or illustration (Russian "нарисуй", "сгенерируй картинку", "изображение"). Cost: 5000 tokens (std → Nano Banana 2) or 10000 tokens (hd → Nano Banana Pro, 4K, лучше рендерит текст/кириллицу).',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        quality: { type: 'string', enum: ['std', 'hd'], default: 'std' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'generate_banner',
    description:
      'Сгенерировать РЕКЛАМНЫЙ БАННЕР / афишу / обложку с ИДЕАЛЬНЫМ текстом. ОБЯЗАТЕЛЬНО используй этот инструмент (а НЕ generate_image), когда на картинке нужен читаемый текст: заголовок, слоган, цена, призыв к действию, надпись на русском. Почему: модели плохо рендерят кириллицу прямо в картинке (буквы «плывут»). Здесь фон генерится БЕЗ текста, а текст накладывается программно поверх — буквы всегда идеальные. Передавай ТОЛЬКО осмысленный текст в title/subtitle/cta (НЕ дублируй его в prompt — prompt описывает только фон/сцену). Cost: 5000 tokens (std) / 10000 (hd).',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Описание ТОЛЬКО фоновой сцены/стиля (без текста). Напр.: «тёплое летнее побережье на закате, мягкое боке, кинематографичный свет».' },
        title: { type: 'string', description: 'Главный заголовок (крупно). Коротко, до ~6 слов.' },
        subtitle: { type: 'string', description: 'Подзаголовок / пояснение (опц.).' },
        cta: { type: 'string', description: 'Призыв к действию — текст на кнопке-плашке (опц.). Напр. «Записаться», «Купить со скидкой».' },
        aspect_ratio: { type: 'string', enum: ['1:1', '3:4', '4:3', '9:16', '16:9'], default: '1:1', description: '9:16 — истории/Reels, 1:1 — пост, 16:9 — обложка/горизонт.' },
        position: { type: 'string', enum: ['top', 'center', 'bottom'], default: 'bottom', description: 'Где разместить текстовый блок.' },
        theme: { type: 'string', enum: ['dark', 'light'], default: 'dark', description: 'dark = светлый текст на тёмной подложке (универсально); light = тёмный текст на светлой.' },
        accent: { type: 'string', description: 'HEX-цвет плашки CTA, напр. «#2f8f4e» (опц.).' },
        quality: { type: 'string', enum: ['std', 'hd'], default: 'std' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'edit_image',
    description:
      'Edit / modify an existing image using Nano Banana 2 (std) or Nano Banana Pro (hd, 4K). Use when the user wants to change, fix, or iterate on a previously generated image — "сделай небо закатным", "убери фон", "добавь шапку", "сделай его рыжим", "замени надпись на X". Pass sourceImageUrl from the previous generate_image / edit_image tool result (imageUrl field). Фото или картинку, которую загрузил сам пользователь, тоже можно править: можно передать url загрузки пользователя из find_files или из блока загрузок. Cost: 5000 tokens (std) or 10000 tokens (hd). Edits keep the composition: moving people or objects, changing distances or the size of elements in the scene often returns almost the same picture. If an edit did not change the layout, do not repeat the same edit (every call is charged) — tell the user and offer to redraw the scene with generate_image.',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What to change in the image (in the user\'s language).' },
        sourceImageUrl: { type: 'string', description: 'URL of the image to edit. Pass the imageUrl field returned by a previous generate_image / edit_image / compose_image tool result (absolute https:// MinIO URL). Legacy /static/generated/... paths are also accepted for backward compatibility with older chat history. Для картинки пользователя можно передать url загрузки пользователя из find_files или из блока загрузок.' },
        quality: { type: 'string', enum: ['std', 'hd'], default: 'std' },
      },
      required: ['prompt', 'sourceImageUrl'],
    },
  },
  {
    name: 'compose_image',
    description:
      'Combine 2-3 source images into one new image using Nano Banana 2 (std) or Nano Banana Pro (hd, 4K). Use when the user wants to merge, combine, or compose multiple images — "возьми моё фото и посади меня на этот трон", "соедини товар с этим фоном", "объедини эти две картинки". Pass 2-3 URLs in sourceImageUrls (order matters — first is usually the primary subject). Любой из исходников может быть загрузкой пользователя: можно передать url загрузки пользователя из find_files или из блока загрузок. Cost: 5000 tokens (std) or 10000 tokens (hd).',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Describe how to combine the images (in the user\'s language). Be specific about which element from which image goes where.' },
        sourceImageUrls: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          maxItems: 3,
          description: 'Array of 2-3 image URLs. Pass imageUrl fields from previous generate_image / edit_image / compose_image tool results (absolute https:// MinIO URLs). Legacy /static/generated/... paths also accepted for older chat history. Для картинок пользователя можно передать url загрузки пользователя из find_files или из блока загрузок.',
        },
        quality: { type: 'string', enum: ['std', 'hd'], default: 'std' },
      },
      required: ['prompt', 'sourceImageUrls'],
    },
  },
  {
    name: 'upscale_image',
    description:
      'Enhance image quality using Nano Banana Pro — sharpens details, reduces noise, preserves content identically. Use when the user asks "улучши качество", "сделай чётче", "убери шум", "enhance". Note: pixel resolution stays the same; detail fidelity is what improves. Для фото, которое загрузил пользователь, можно передать url загрузки пользователя из find_files или из блока загрузок. Cost: 10000 tokens.',
    input_schema: {
      type: 'object',
      properties: {
        sourceImageUrl: { type: 'string', description: 'URL of the image to upscale. Pass the imageUrl from a previous tool result (absolute https:// MinIO URL). Legacy /static/generated/... also accepted. Для фото пользователя можно передать url загрузки пользователя из find_files или из блока загрузок.' },
      },
      required: ['sourceImageUrl'],
    },
  },
  {
    name: 'generate_video',
    // Про сборку из клипов — пока продление Omni сломано (OMNI_EXTEND_WORKS в
    // video/video.dto.ts). Вернёте продление — верните и «одно непрерывное видео».
    description:
      'Генерация видео со звуком (Google Gemini Omni). ВАЖНО про взаимодействие:\n' +
      '• НИКОГДА не пиши и не придумывай ссылку на готовое видео сам — оно появляется у пользователя автоматически отдельной карточкой-плеером. Не вставляй URL вида /static/videos/... .\n' +
      '• Если инструмент вернул ошибку (например, дневной лимит генераций видео) — просто передай текст ошибки пользователю и НЕ давай никакой ссылки. Не выдумывай, что видео «готовится», если была ошибка.\n' +
      'Модель одна, качество и цена одинаковые: model можно не передавать ("veo-3.1-fast" и "veo-3.1" равнозначны, выбора качества нет — не предлагай его). Подходит и для «говорящей головы» / человека, говорящего в камеру / видео из ПОРТРЕТА, и для сцен без речи. Реплику/речь пиши ПРЯМО в prompt — модель сама произносит её с синхронными губами (нативный звук, отдельный аудио-шаг не нужен). Длина до 60с (targetDurationSec, по умолчанию 8): ролик длиннее 8с собирается из 8-секундных клипов — и вертикаль, и горизонталь; на стыках возможны лёгкие склейки. Портрет или картинка — передай sourceImageUrl + mode="image2video" (без картинки — mode="text2video"). Для фото, которое загрузил пользователь, можно передать url загрузки пользователя из find_files или из блока загрузок.\n' +
      '  ВАЖНО про длину речи: текст реплики должен СООТВЕТСТВОВАТЬ targetDurationSec. Ориентир — ~2–3 коротких предложения речи на каждые 8 секунд (≈20–25 слов / 8с). Для 24с дай ~6–9 предложений, для 16с — ~4–6. Если реплика короткая, а видео длинное — речь прозвучит один раз, а остаток будет естественная пауза (НЕ повтор). Поэтому либо напиши достаточно текста под нужную длину, либо подбери targetDurationSec под реальную длину реплики. Не проси длинное видео под одну короткую фразу.\n' +
      'Продлить готовый ролик или наложить на него чужую озвучку (lipsync) нельзя — таких режимов нет. Стоимость считается автоматически по длине и формату.',
    input_schema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['text2video', 'image2video'] },
        prompt: { type: 'string' },
        model: { type: 'string', enum: ['veo-3.1-fast', 'veo-3.1'], default: 'veo-3.1-fast' },
        targetDurationSec: {
          type: 'number',
          minimum: 5,
          maximum: 60,
          description: 'Final video length in seconds (default 8). A video over 8s, horizontal or vertical, is assembled from 8s clips; the result is trimmed to exactly this length.',
        },
        sourceImageUrl: { type: 'string', description: 'image2video: URL портрета или картинки; можно передать url загрузки пользователя из find_files или из блока загрузок.' },
        sourceImageUrls: {
          type: 'array',
          items: { type: 'string' },
          description: 'image2video: до 3 URL референс-фото человека (разные ракурсы). Сходство лица заметно лучше с 3 фото, чем с 1 — проси у пользователя несколько фото для «видео из портрета». Для его собственных фото можно передать url загрузки пользователя из find_files или из блока загрузок.',
        },
        aspectRatio: {
          type: 'string',
          enum: ['16:9', '9:16'],
          description: '9:16 — вертикаль для соцсетей/Reels/Shorts/Stories/TikTok; 16:9 — горизонталь. Если не задан, бэкенд авто-детектит вертикаль по словам в промпте. Спрашивай/ставь 9:16, когда пользователю нужно видео для телефона/соцсетей.',
        },
        resolution: {
          type: 'string',
          enum: ['720p', '1080p'],
          description: '1080p — выше детализация (кожа/поры), дефолт. 720p — быстрее/легче. Горизонталь от 9 до 36с всегда 720p, поэтому 1080p эффективнее на роликах ≤8с, на вертикали и на горизонтали длиннее 36с.',
        },
        negativePrompt: { type: 'string' },
      },
      required: ['mode', 'prompt'],
    },
  },
  {
    name: 'manage_routine',
    description:
      'Настроить/выключить/показать РЕГУЛЯРНОЕ проактивное сообщение от тебя пользователю (рутина: ты сам пишешь ему в заданный час в выбранные дни). ' +
      'Вызывай, КОГДА пользователь просит регулярно / каждый день / по будням / по утрам / в такое-то время напоминать, писать, присылать что-то (энергию дня, сводку, мотивацию, план и т.п.). ' +
      'Доставка — через push-уведомления. Если вернётся delivered_hint=true, у пользователя не включены уведомления — тактично попроси включить их в Настройках (тумблер «Уведомления на этом устройстве»), иначе рутина не дойдёт. ' +
      'ВАЖНО: не говори «настроил/буду присылать», ПОКА не вызвал инструмент и не получил ok:true. Не выдумывай эту возможность без вызова.\n' +
      '• action="enable" — создать/обновить рутину; "disable" — выключить твою рутину у этого пользователя; "list" — показать все его рутины и ближайшие напоминания о делах и встречах (reminders: id, title, at).\n' +
      '• action="cancel_reminder" с reminder_id из list — больше не напоминать о деле или встрече (у повтора — ни разу больше). ' +
      'Встречу kind="meeting" отменили — добавь delete_meeting=true, она удалится и сама; перенесли — то же и предложи новую карточкой (propose_calendar_event). ' +
      'У встречи с repeat удаляется вся серия: отменить один её день нельзя, так и скажи. Сначала list, id не выдумывай.\n' +
      '• assistant — ТВОЁ имя как ассистента (например "Райя", "Михаил"): рутина идёт от тебя. Обязательно для enable/disable.\n' +
      '• title — короткое имя рутины для пользователя (например "Энергия дня", "Сводка по бизнесу", "Зарядка"). \n' +
      '• hour — локальный час отправки, 0..23 (по умолчанию 8). Если пользователь назвал время — передай его час.\n' +
      '• days — массив дней недели (0=Вс,1=Пн,…,6=Сб), напр. [1,2,3,4,5] для будней, [0,6] для выходных. Пропусти или [] = каждый день.\n' +
      '• prompt — инструкция САМОМУ СЕБЕ: что именно генерировать и присылать (от первого лица, напр. «Дай короткую энергию дня и один фокус» или «Сделай сводку по моим задачам»). Если не задано — тёплая энергия дня.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['enable', 'disable', 'list', 'cancel_reminder'], default: 'enable' },
        reminder_id: { type: 'string', description: 'Только для cancel_reminder: id из reminders ответа list.' },
        delete_meeting: { type: 'boolean', description: 'Только для cancel_reminder: удалить и саму встречу (kind="meeting"), а не только напоминание.' },
        assistant: { type: 'string', description: 'Твоё имя как ассистента (напр. "Райя"). Обязательно для enable/disable.' },
        title: { type: 'string', description: 'Короткое имя рутины для пользователя (напр. "Энергия дня", "Сводка").' },
        hour: { type: 'number', minimum: 0, maximum: 23, description: 'Локальный час отправки 0..23 (по умолчанию 8).' },
        days: { type: 'array', items: { type: 'number', minimum: 0, maximum: 6 }, description: 'Дни недели 0=Вс..6=Сб. [1,2,3,4,5]=будни, [0,6]=выходные. Пусто = каждый день.' },
        prompt: { type: 'string', description: 'Что генерировать и присылать (инструкция себе). По умолчанию — энергия дня.' },
        timezone: TIMEZONE_ARG,
      },
      required: ['action'],
    },
  },
  {
    name: 'propose_calendar_event',
    description:
      'ПРЕДЛОЖИТЬ пользователю добавить событие/задачу (в т.ч. СЕРИЮ повторяющихся событий или набор дат) с датой-временем в его календарь ' +
      '(ты НЕ пишешь сам — только предлагаешь карточкой, пользователь подтверждает). ' +
      'Вызывай, когда просят о чём-то напомнить или в разговоре появляется конкретное дело с датой/временем (встреча, выезд, дедлайн, дело из плана) — ИЛИ дело без фиксированного времени, которое стоит просто держать в списке. ' +
      'Чат идёт как обычно — это ДОБАВОЧНОЕ предложение. НЕ говори «добавил/внёс в календарь», пока пользователь не подтвердил и не пришёл ok. ' +
      `Календарь — не условие: без календаря встречу хранит Linkeon и напоминает за ${EVENT_REMINDER_MIN} минут до начала. ` +
      'При connected=false можно одной фразой предложить подключить календарь, но не вместо карточки.\n' +
      'Делу со временем Linkeon напомнит в этот час, у повтора — каждый раз; «напомни завтра в 9» — это task с datetime. В результате no_channel=true — напомнить некуда: скажи об этом сразу и не обещай.\n' +
      '• title — краткое название.\n' +
      '• kind — ГЛАВНОЕ различие:\n' +
      '   – "task" (ДЕЛО/НАПОМИНАНИЕ/ЧЕКЛИСТ/ПРИВЫЧКА): то, что «делаешь» и отмечаешь галочкой «сделано» — уход/умывание, приём лекарств/добавок, зарядка, «позвонить», регулярные бытовые дела. МОЖЕТ иметь время и повтор (recurrence), но НЕ занимает блок времени. Принятое дело уходит в задачи Taler ID, если он подключён, иначе — во внутренний список дел Linkeon; в веб-кабинете этого списка нет, поэтому не называй раздел, где человек найдёт дело. Регулярное напоминание сообщением (каждый день, по будням) — это manage_routine.\n' +
      '   – "event" (СОБЫТИЕ): настоящая встреча/приём/звонок/выезд с конкретным временем И длительностью — занимает блок в календаре.\n' +
      '   ⚠️ Регулярные дела «утром и вечером каждый день» (уход за кожей, приёмы средств, привычки, чеклисты по расписанию) — это ЗАДАЧИ (kind="task") с recurrence, а НЕ события. Не превращай чеклист в кучу событий.\n' +
      'КАК ЗАДАТЬ ВРЕМЯ (ровно один способ из трёх, для task и event одинаково):\n' +
      '  1) Разово в конкретное время → только datetime.\n' +
      '  2) Регулярный повтор по правилу (каждый день, по будням, раз в N дней/недель) → recurrence + datetime = ПЕРВОЕ вхождение.\n' +
      '  3) Набор конкретных нерегулярных дат → dates (массив ISO-datetime); datetime/recurrence не заполняй.\n' +
      'ВАЖНО: даже если дел несколько или это повтор — вызови инструмент ОДИН РАЗ на весь запрос (через recurrence или dates), НЕ по разу на каждую дату.\n' +
      '• durationMin — длительность в минутах, ТОЛЬКО для event (наличие длительности = событие; для task НЕ указывай).\n• note — короткая заметка (необязательно).',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        timezone: TIMEZONE_ARG,
        kind: {
          type: 'string',
          enum: ['event', 'task'],
          default: 'event',
          description:
            '"task" — дело/напоминание/чеклист/привычка (уход, приём лекарств, зарядка, «позвонить»): отмечается галочкой, может иметь время и повтор, но НЕ занимает блок времени. "event" — встреча/приём/звонок с временем И длительностью (блок в календаре). Регулярные бытовые/уходовые дела по расписанию = task, НЕ event.',
        },
        datetime: {
          type: 'string',
          description:
            'ISO локальное время без зоны, напр. "2026-07-20T15:00:00". Для kind="event" без recurrence/dates — обязательно (разовое событие). ' +
            'Вместе с recurrence — это время ПЕРВОГО вхождения серии (тоже обязательно). Вместе с dates — не заполняй, используй сам массив dates. ' +
            'Для kind="task" — время дела/напоминания (напр. "2026-08-30T07:30:00"); с recurrence — время первого вхождения серии.',
        },
        recurrence: {
          type: 'object',
          description:
            'Регулярный ПОВТОР события по правилу (каждый будний день / раз в неделю по понедельникам / раз в 2 дня и т.д.). ' +
            'Для ДЕЛ (kind="task", напр. уход утром и вечером каждый день) и для событий. Передавай ВМЕСТЕ с datetime (время первого вхождения). НЕ используй одновременно с dates. ' +
            'Если повтор нерегулярный (разрозненные даты без общего правила) — используй dates вместо recurrence.',
          properties: {
            freq: { type: 'string', enum: ['daily', 'weekly'], description: '"daily" — каждый N-й день; "weekly" — по дням недели из byDay, каждые N недель.' },
            byDay: {
              type: 'array',
              items: { type: 'string' },
              description: 'Только для freq="weekly": дни недели MO,TU,WE,TH,FR,SA,SU. Напр. ["MO","TU","WE","TH","FR"] для будних дней. Если пусто — берётся день недели datetime.',
            },
            interval: { type: 'number', description: 'Шаг повтора, по умолчанию 1 (напр. interval=2 у weekly — через неделю, у daily — через день).' },
            count: { type: 'number', description: 'Сколько раз повторить, 1..100. Укажи РОВНО ОДНО из count/until.' },
            until: { type: 'string', description: 'Дата окончания повтора включительно, напр. "2026-08-21" (без времени). Укажи РОВНО ОДНО из count/until.' },
          },
        },
        dates: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Набор КОНКРЕТНЫХ нерегулярных дат-времени для одного и того же дела (когда нет единого правила повтора). ' +
            'Каждый элемент — ISO локальное время без зоны, как в datetime. Только для kind="event", НЕ используй одновременно с datetime/recurrence. ' +
            'Максимум 100 элементов. Передай их ВСЕ одним вызовом инструмента — не вызывай инструмент по одному разу на каждую дату.',
        },
        durationMin: { type: 'number', description: 'Длительность, мин (по умолчанию 60). Только для kind="event".' },
        note: { type: 'string' },
      },
      required: ['title'],
    },
  },
  {
    name: 'read_calendar',
    description:
      'ПРОЧИТАТЬ реальные события календаря пользователя за период (фактический календарь, НЕ предложения). ' +
      'Вызывай, когда пользователь спрашивает про своё расписание/занятость/прошедшие или будущие события/сколько времени потрачено: ' +
      '«что у меня на этой неделе», «сколько часов я занимался/потратил на X», «когда была встреча с …», «свободен ли вторник», «какие события были в августе». ' +
      'Возвращает список событий (title, start, end, durationMin, source) из ВСЕХ подключённых календарей пользователя (Яндекс/Exchange/ICS/TalerID) и встречи, которые хранит Linkeon (source="linkeon"), по времени. ' +
      'По полю durationMin можно посчитать суммарные часы (напр. сумма durationMin по событиям с нужным названием / 60). ' +
      'Текущую дату/время бери из контекста разговора и САМ вычисли границы периода («эта неделя», «вчера», «за август», «последние 7 дней»). ' +
      'Если connected=false и событий нет — тактично предложи подключить календарь в профиле, чтобы Линкеон видел расписание.\n' +
      '• from — начало периода (включительно). ISO локально без зоны: дата "2026-08-10" или дата-время "2026-08-10T09:00:00".\n' +
      '• to — конец периода. Если указана только дата — включает весь этот день целиком. Максимум окно 366 дней.',
    input_schema: {
      type: 'object',
      properties: {
        from: {
          type: 'string',
          description: 'Начало периода включительно. ISO локально без зоны: "2026-08-10" (дата) или "2026-08-10T09:00:00" (дата-время).',
        },
        to: {
          type: 'string',
          description: 'Конец периода. ISO локально; если указана только дата — включительно весь этот день. Максимум 366 дней от from.',
        },
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'generate_speech',
    description:
      'Озвучить текст голосом и показать пользователю аудио-плеер. Вызывай, когда просят «озвучь», ' +
      '«прочитай вслух», «наговори голосом», «сделай аудио». ' +
      'Голос можно выбрать любой — он НЕ обязан совпадать с твоей персоной: можно озвучить реплику ' +
      'женским голосом, а в одном ответе сделать несколько клипов разными голосами (диалог, сценка по ролям) — ' +
      'для этого вызови инструмент по разу на каждую реплику со своим voice. ' +
      'Язык берётся из настроек пользователя автоматически, параметра языка нет. ' +
      'НИКОГДА не придумывай ссылку на аудио сам — плеер появляется у пользователя отдельной карточкой. ' +
      'Если инструмент вернул ошибку — передай её текст пользователю и НЕ утверждай, что аудио «готовится». ' +
      'Стоимость: 1000 токенов за каждую начатую 1000 символов. Максимум за вызов — 2000 символов ' +
      'для русского и 4000 для остальных языков (ограничения провайдеров). Текст длиннее вернёт ' +
      'ошибку text_too_long с точным максимумом — тогда сократи или озвучь несколькими вызовами. ' +
      'Голоса для русского: alena (тёплый женский), jane (мягкий женский), omazh (деловой женский), ' +
      'marina (зрелый женский), zahar (уверенный мужской), filipp (дружелюбный мужской), ' +
      'ermil (мягкий мужской), madirus (глубокий деловой мужской). ' +
      'Голоса для остальных языков: alloy, nova, shimmer (женские), echo, onyx, fable (мужские). ' +
      'Если voice не передан — берётся голос, назначенный пользователем, иначе голос ассистента по умолчанию.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Текст для озвучки. До 2000 символов на русском, до 4000 на других языках.' },
        voice: { type: 'string', description: 'Необязательный id голоса из списка выше. Несуществующий id молча заменяется на голос по умолчанию.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'calculate_human_design',
    description:
      'Рассчитать карту Human Design (дизайн человека) и нарисовать бодиграф — тем же модулем, что калькулятор ' +
      'на linkeon.io/calculators/human-design/: карта в чате и на сайте совпадает. Вход: дата, местное время и ' +
      'город рождения. Город передавай так, как назвал человек, на любом языке сайта (ru, en, es, de, fr, pt, ' +
      'zh): «München», «Munich», «Мюнхен» и «慕尼黑» найдут один город; если человек назвал город на другом ' +
      'языке — переведи на английский или русский; подходит и нынешнее официальное название по-русски. Старые ' +
      'и разговорные названия меняй на нынешние (Ленинград → Санкт-Петербург, Куйбышев → Самара, Горький → ' +
      'Нижний Новгород, Свердловск → Екатеринбург, Питер → Санкт-Петербург, Алма-Ата → Алматы); регион и ' +
      'страну — после запятой («Москва, Россия», «München, Bayern»); страну по возможности указывай всегда ' +
      '(St. Petersburg без страны может оказаться Флоридой). Варианты и карта приходят с русскими названиями — ' +
      'человеку называй их на его языке. ' +
      'Ответ kind="chart" — тип, стратегия, авторитет, профиль, определённость, определённые и ' +
      'открытые центры, каналы, 26 активаций (ворота и линия) и imageUrl картинки бодиграфа: вставь её в ответ ' +
      'отдельной строкой ![](imageUrl); imageUrl может быть null — тогда скажи, что схемы сейчас нет. В ответе ' +
      'обязательно назови город, регион и часовой пояс (offset, UTC±N), для которых посчитана карта, — так ' +
      'человек увидит, если подставлен не тот город. kind="choose_city" — подходящих городов несколько: спроси ' +
      'человека, какой (регион, страна), и вызови снова с cityId выбранного варианта; если total больше числа ' +
      'candidates — в базе есть и другие варианты, уточни регион или страну точнее. kind="choose_dst" — время ' +
      'попало в час перевода стрелок: спроси, по часам до перевода или после, и вызови снова с dst. Ошибка ' +
      '«город не найден» — передай нынешнее официальное название (по-русски или на любом языке сайта; если ' +
      'человек назвал город на другом языке — переведи на английский или русский) со страной или ближайший ' +
      'крупный город в том же часовом поясе. Бесплатно.',
    input_schema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Дата рождения, YYYY-MM-DD.' },
        time: { type: 'string', description: 'Местное время рождения, HH:MM (24 часа).' },
        city: {
          type: 'string',
          description:
            'Город рождения — как назвал человек, на любом языке сайта (ru, en, es, de, fr, pt, zh); если человек ' +
            'назвал город на другом языке — переведи на английский или русский; подходит и нынешнее официальное ' +
            'название по-русски; старые названия — нынешними (Ленинград → Санкт-Петербург, Куйбышев → Самара, ' +
            'Горький → Нижний Новгород, Свердловск → Екатеринбург, Питер → Санкт-Петербург, Алма-Ата → Алматы); ' +
            'регион и страну — через запятую: «Кировск, Мурманская область», «München, Bayern»; страну по ' +
            'возможности указывай всегда (St. Petersburg без страны может оказаться Флоридой).',
        },
        cityId: { type: 'integer', description: 'Номер города из вариантов прошлого ответа choose_city.' },
        dst: {
          type: 'string',
          enum: ['before', 'after'],
          description: 'Ответ на вопрос о переводе стрелок: по часам до перевода или после.',
        },
      },
      required: ['date', 'time', 'city'],
    },
  },
  {
    name: 'manage_ad_draft',
    description:
      'Собрать ЧЕРНОВИК рекламной кампании VK для человека: куда ведём, кому показываем, сколько готов потратить, ' +
      'заголовок, текст и макеты. Этот инструмент НЕ запускает рекламу и не тратит деньги: запустить кампанию ' +
      'может только сам человек нажатием в кабинете (Студия → Реклама). Твоё дело — собрать черновик и действием ' +
      'submit показать его на подтверждение. Действия: show — что уже собрано и чего не хватает; set — задать поля; ' +
      'add_creative — добавить готовый макет (адрес картинки, которую ты сделал generate_image или generate_banner); ' +
      'submit — показать человеку на подтверждение. Заголовок не длиннее 40 знаков, текст — 90: длиннее обрежется.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['show', 'set', 'add_creative', 'submit'] },
        title: { type: 'string', description: 'Название кампании для самого человека.' },
        targetUrl: { type: 'string', description: 'Куда ведёт объявление: https-адрес сайта или страницы человека.' },
        amountRub: { type: 'integer', description: 'ПОТОЛОК расхода в рублях: больше этой суммы VK не спишет.' },
        dateStart: { type: 'string', description: 'Первый день показов, YYYY-MM-DD.' },
        dateEnd: { type: 'string', description: 'Последний день показов, YYYY-MM-DD.' },
        geo: { type: 'array', items: { type: 'integer' }, description: 'Регионы показа номерами VK (188 — Россия).' },
        ageFrom: { type: 'integer' },
        ageTo: { type: 'integer' },
        sex: { type: 'string', enum: ['any', 'female', 'male'] },
        headline: { type: 'string', description: 'Заголовок объявления, до 40 знаков.' },
        body: { type: 'string', description: 'Текст объявления, до 90 знаков.' },
        cta: { type: 'string', description: 'Надпись на кнопке по словарю VK: learnMore, signUp, book, enroll, call, buy.' },
        imageUrl: { type: 'string', description: 'Для add_creative: адрес картинки, сделанной тобой же в Linkeon.' },
      },
      required: ['action'],
    },
  },
];

export type ToolResult =
  | HdToolResult
  | { ok: true; kind: 'image'; imageUrl: string; tokensSpent: number }
  | {
      ok: true;
      kind: 'video';
      jobId: string;
      status: string;
      tokensSpent: number;
      stillImageUrl?: string;
      imageTokensSpent?: number;
    }
  | {
      ok: true;
      kind: 'routine';
      action: string;
      title?: string;
      hour?: number;
      days?: number[] | null;
      enabled?: boolean;
      assistant?: string;
      delivered_hint?: boolean;
      routines?: Array<{ title: string; hour: number; days: number[] | null; enabled: boolean; assistantId: string }>;
      reminders?: PendingReminder[];
      meetingDeleted?: boolean;
    }
  | {
      ok: true;
      kind: 'calendar_proposal';
      proposalId: string;
      itemKind: 'event' | 'task';
      event: { title: string; datetime?: string; durationMin?: number; note?: string; recurrence?: Recurrence; dates?: string[] };
      connected: boolean;
      conflicts: { title: string; at: string }[];
      occurrenceCount?: number;
    }
  | {
      ok: true;
      kind: 'calendar_read';
      from: string;
      to: string;
      connected: boolean;
      count: number;
      totalDurationMin: number;
      events: { title: string; start: string; end?: string; durationMin?: number; source: string; uid?: string }[];
    }
  | {
      ok: true;
      kind: 'audio';
      clipId: string;
      /** audioUrl намеренно отсутствует — см. ветку generate_speech в executeTool. */
      durationSec: number;
      chars: number;
      voice: string;
      tokensSpent: number;
      cached: boolean;
    }
  | {
      ok: true;
      kind: 'ad_draft';
      /** null — черновика ещё нет; форму строки задаёт adDraftView ниже. */
      draft: ReturnType<typeof adDraftView> | null;
      hint?: string;
    }
  | { ok: false; error: string; [k: string]: any };

/** Местное время, момент со смещением или дата без времени. */
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Pure validation for propose_calendar_event's time-spec (Task 3 of the recurring-calendar plan).
 * `kind==='task'` may omit the time or combine specs freely. `kind==='event'` must pick EXACTLY ONE way to say "when": a plain `datetime`, a `recurrence`
 * (which itself requires `datetime` as the series' first occurrence — that pairing counts as ONE choice,
 * not two), or a `dates` list. `recurrence` additionally requires exactly one of `count`/`until`, with
 * `count` (when given) an integer 1..100. `dates` (when given) must be non-empty and ≤100 entries.
 * For both kinds every time must be readable and `recurrence.interval` sane: we count reminders from them.
 */
export function validateProposedEvent(input: {
  kind: 'event' | 'task';
  datetime?: string;
  recurrence?: Recurrence;
  dates?: string[];
}): { ok: true } | { ok: false; error: string } {
  const { kind, datetime, recurrence, dates } = input;

  const interval = recurrence?.interval ?? 1;
  if (!Number.isInteger(interval) || interval < 1 || interval > MAX_INTERVAL) {
    return { ok: false, error: `recurrence.interval должен быть целым числом от 1 до ${MAX_INTERVAL}` };
  }
  const times = [...(datetime ? [datetime] : []), ...(Array.isArray(dates) ? dates : [])];
  const bad = times.find((t) => !ISO_TIME_RE.test(t) || Number.isNaN(Date.parse(t)));
  if (bad !== undefined) return { ok: false, error: `Укажи дату и время в виде YYYY-MM-DDTHH:MM:SS, а не «${bad.slice(0, 40)}»` };

  if (kind === 'task') return { ok: true };

  const hasRecurrence = recurrence !== undefined && recurrence !== null;
  const hasDates = dates !== undefined && dates !== null;
  // `datetime` only counts as its own "way to say when" if it's not the mandatory start of a
  // recurrence — otherwise datetime+recurrence would wrongly look like two specs.
  const hasPlainDatetime = !!datetime && !hasRecurrence;
  const specsCount = (hasRecurrence ? 1 : 0) + (hasDates ? 1 : 0) + (hasPlainDatetime ? 1 : 0);
  if (specsCount !== 1) {
    return { ok: false, error: 'Укажи ровно один способ времени для события: datetime (разово), recurrence (регулярный повтор) или dates (набор дат)' };
  }

  if (hasRecurrence) {
    if (!datetime) return { ok: false, error: 'recurrence требует datetime — время первого вхождения серии' };
    const hasCount = recurrence!.count !== undefined && recurrence!.count !== null;
    const hasUntil = recurrence!.until !== undefined && recurrence!.until !== null;
    if (hasCount === hasUntil) {
      return { ok: false, error: 'Укажи ровно одно из recurrence.count или recurrence.until' };
    }
    if (hasCount && (!Number.isInteger(recurrence!.count) || recurrence!.count! < 1 || recurrence!.count! > 100)) {
      return { ok: false, error: 'recurrence.count должен быть целым числом от 1 до 100' };
    }
  }

  if (hasDates) {
    if (!Array.isArray(dates) || dates.length === 0) return { ok: false, error: 'dates не должен быть пустым' };
    if (dates.length > 100) return { ok: false, error: 'dates: максимум 100 элементов' };
  }

  return { ok: true };
}

/**
 * Ход Telegram: карточку шлёт бот, а не ответ модели (tg-calendar-cards.service.ts). Без подсказки
 * модель пересказывала бы её текстом или говорила «записал» до нажатия.
 */
const TELEGRAM_PROPOSAL_NOTE =
  'Карточка с кнопками «Добавить» и «Отклонить» сама придёт человеку в личку с ботом сразу после твоего ответа. ' +
  'Не повторяй её текстом и не говори, что записал: запись появится после нажатия. Если вы в группе — скажи, что ' +
  'прислал карточку в личку, без подробностей. Попросит поправить — предложи заново с тем же title: прежняя карточка закроется.';

const NO_CHANNEL_NOTE =
  'Напомнить пока некуда: уведомления Linkeon у человека не включены. Скажи об этом сразу и не обещай напомнить; ' +
  'включить их можно в настройках кабинета (где именно — linkeon_help).';

/** Целое из того, что прислала модель: '3000' и 3000 одинаковы, мусор — undefined. */
function intOrNull(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Черновик рекламы наружу: без userId и без внутренних отметок. Модель видит
 * ровно то, что увидит человек на экране подтверждения, — и ничего сверх.
 */
export function adDraftView(d: AdDraft, missing: string[]) {
  return {
    id: d.id,
    state: d.state,
    title: d.title,
    targetUrl: d.targetUrl,
    amountRub: d.amountRub,
    dateStart: d.dateStart,
    dateEnd: d.dateEnd,
    geoRegions: d.geoRegions,
    ageFrom: d.ageFrom,
    ageTo: d.ageTo,
    sex: d.sex,
    headline: d.headline,
    body: d.body,
    cta: d.cta,
    creatives: d.creatives.map((c) => ({ url: c.url })),
    version: d.version,
    missing,
  };
}

@Injectable()
export class ChatToolsService {
  private readonly logger = new Logger(ChatToolsService.name);

  constructor(
    private readonly misc: MiscService,
    private readonly pg: PgService,
    private readonly video: VideoService,
    private readonly routines: RoutineStore,
    private readonly calendar: CalendarService,
    private readonly speech: SpeechService,
    private readonly humanDesign: HumanDesignToolService,
    private readonly adDrafts: VkAdDraftService,
    private readonly vkAccounts: VkAdsAccountService,
    @Optional() private readonly timezones?: TimezoneService,
  ) {}

  /**
   * null — можно продолжать; иначе ответ модели: спросить город. Событие «в 15:00» без пояса
   * записалось бы на чужой час, поэтому лучше один вопрос, чем тихая ошибка. timed — в вызове
   * названо время (делу «купить хлеб» пояс не нужен).
   */
  private async needTimezone(userId: string, arg: unknown, timed: boolean): Promise<ToolResult | null> {
    if (!this.timezones) return null;
    if (typeof arg === 'string' && arg.trim() && (await this.timezones.set(userId, arg.trim()))) return null;
    if (!timed || (await this.timezones.forUser(userId)).known) return null;
    return {
      ok: false, need_timezone: true,
      error: 'Часовой пояс человека неизвестен, а время названо. Если пояс указан в блоке «Время пользователя» — возьми его, ' +
        'иначе спроси, в каком он городе, и повтори этот же вызов с timezone (IANA).',
    } as any;
  }

  /**
   * Правится только тот черновик, который ещё не ушёл в VK. Запросом, а не
   * поиском в первых 50 строках списка: у человека с полусотней кампаний
   * «показать» говорило бы «черновика нет», а «задать» молча правило старый.
   */
  private async editableDraft(userId: string): Promise<AdDraft | null> {
    return this.adDrafts.editableFor(userId);
  }

  /**
   * Права хода (канал и scope=guest) здесь не проверяются — это делает
   * вызывающий: src/mcp/mcp.controller.ts через src/mcp/linkeon-tool-access.ts.
   * Новый прямой вызов executeTool обязан проверить их сам.
   *
   * ctx.turn — метка хода из подписи токена инструментов (у веба null): ею
   * помечаются видео и предложения календаря, и ход Telegram находит свои
   * по метке. ctx.channel — канал хода из той же подписи.
   */
  async executeTool(
    userId: string, name: string, input: any, ctx: { turn?: string | null; channel?: 'web' | 'telegram' } = {},
  ): Promise<ToolResult> {
    try {
      if (name === 'calculate_human_design') {
        // Бесплатный расчёт: токены не списываются, userId нужен только
        // точке инструментов linkeon (mcp.controller.ts) для журнала вызовов.
        return await this.humanDesign.calculate(input);
      }
      if (name === 'manage_routine') {
        const action = ['disable', 'list', 'cancel_reminder'].includes(input?.action) ? input.action : 'enable';

        if (action === 'cancel_reminder') {
          const id = String(input?.reminder_id ?? '').trim();
          const done = id ? await this.calendar.cancelReminder(userId, id, input?.delete_meeting === true) : null;
          if (!done) return { ok: false, error: 'Такого напоминания нет или оно уже пришло. Возьми id из action="list".' };
          return { ok: true, kind: 'routine', action: 'cancel_reminder', ...done };
        }

        // Показать текущие рутины пользователя и напоминания о делах и встречах.
        if (action === 'list') {
          const [rows, reminders] = await Promise.all([this.routines.list(userId), this.calendar.listReminders(userId)]);
          return {
            ok: true, kind: 'routine', action: 'list',
            routines: rows.map((r) => ({ title: r.title, hour: r.sendHour, days: r.days, enabled: r.enabled, assistantId: r.assistantId })),
            reminders,
          };
        }

        // Резолвим ассистента (от кого рутина) по имени/display_name или числовому id.
        const who = String(input?.assistant ?? '').trim();
        let assistantId: string | null = null;
        if (/^\d+$/.test(who)) {
          assistantId = who;
        } else if (who) {
          const a = await this.pg.query(
            `SELECT id FROM agents
              WHERE lower(COALESCE(display_name, name)) = lower($1) OR lower(name) = lower($1)
              LIMIT 1`,
            [who],
          );
          if (a.rows[0]) assistantId = String(a.rows[0].id);
        }
        if (!assistantId) {
          return { ok: false, error: 'Укажи assistant — своё имя ассистента (например "Райя"), чтобы привязать рутину к тебе.' };
        }

        // Существующая рутина этого ассистента (одна на ассистента в чат-потоке) —
        // обновляем её, иначе создаём новую (без дублей от повторных просьб).
        const existing = await this.routines.findByAssistant(userId, assistantId);

        if (action === 'disable') {
          if (existing) await this.routines.update(userId, existing.id, { enabled: false });
          return { ok: true, kind: 'routine', action: 'disable', assistant: who, enabled: false };
        }

        // enable → create-or-update
        const hour = Number.isFinite(input?.hour) ? Math.min(23, Math.max(0, Math.trunc(input.hour))) : (existing?.sendHour ?? 8);
        const prompt = String(input?.prompt ?? '').trim().slice(0, 1000) || existing?.prompt || ENERGY_PROMPT;
        const title = String(input?.title ?? '').trim().slice(0, 80) || existing?.title || (assistantId === '14' ? 'Энергия дня' : 'Напоминание');
        const days = Array.isArray(input?.days) ? input.days : (existing?.days ?? null);
        // Пояс: названный сейчас → у этой рутины → из профиля → у прежних рутин. Нигде нет — спросить.
        const earlierTz = existing?.tz || (await this.routines.knownTz(userId));
        const ask = await this.needTimezone(userId, input?.timezone, !earlierTz);
        if (ask) return ask;
        const profile = await this.timezones?.forUser(userId);
        const tz = isValidTz(input?.timezone)
          ? input.timezone
          : existing?.tz || (profile?.known ? profile.tz : earlierTz) || 'Europe/Moscow';

        const row = existing
          ? await this.routines.update(userId, existing.id, { title, prompt, sendHour: hour, tz, days, enabled: true })
          : await this.routines.create(userId, { title, assistantId, prompt, sendHour: hour, tz, days, enabled: true });

        const subs = await this.pg.query('SELECT 1 FROM push_subscriptions WHERE user_id = $1 LIMIT 1', [userId]);
        return {
          ok: true, kind: 'routine', action: 'enable',
          title: row?.title, hour: row?.sendHour, days: row?.days ?? null, enabled: true, assistant: who,
          delivered_hint: subs.rowCount === 0,
        };
      }

      if (name === 'generate_speech') {
        // assistantId из аргументов сознательно игнорируется: по MCP модель сама
        // подставляет аргументы, ассистент берётся из preferred_agent в БД.
        const r = await this.speech.synthesize(userId, {
          text: String(input?.text ?? ''),
          voice: typeof input?.voice === 'string' ? input.voice : undefined,
        });
        if (!r.ok) return r as any;
        // audioUrl наружу НЕ отдаём. Результат инструмента уходит в контекст
        // модели, и инструкция «не придумывай ссылку» не мешает ей вставить
        // ссылку, которую ей же и дали — пользователь видел голый URL MinIO
        // рядом с плеером. Плеер собирается из clipId маркером
        // `{{audio:id=<uuid>}}`, сам URL модели не нужен.
        return {
          ok: true, kind: 'audio', clipId: r.clipId,
          durationSec: r.durationSec, chars: r.chars, voice: r.voice,
          tokensSpent: r.tokensSpent, cached: r.cached,
        };
      }

      if (name === 'generate_image') {
        const prompt = String(input?.prompt ?? '').slice(0, 2000);
        if (!prompt) return { ok: false, error: 'empty prompt' };
        const quality = input?.quality === 'hd' ? 'hd' : 'std';

        // Delegate to MiscService.generateImage — it runs Nano Banana 2 (std) /
        // Nano Banana Pro (hd) (Imagen снят Google 17.08.2026), handles balance/deduction
        // and history. Throws on insufficient funds or model failure.
        try {
          const result = await this.misc.generateImage(userId, { prompt, quality });
          const imageUrl = result?.images?.[0]?.url;
          if (!imageUrl) return { ok: false, error: 'image generation failed' };
          return { ok: true, kind: 'image', imageUrl, tokensSpent: Number(result.tokensSpent || 0) };
        } catch (e: any) {
          if (/недостаточно|insufficient/i.test(e?.message || '')) {
            const bal = await this.pg.query('SELECT tokens FROM ai_profiles_consolidated WHERE user_id=$1', [userId]);
            return insufficientTokens(Number(bal.rows[0]?.tokens || 0), imageTokens(quality));
          }
          return { ok: false, error: e?.message || 'image generation failed' };
        }
      }

      if (name === 'generate_banner') {
        const prompt = String(input?.prompt ?? '').slice(0, 2000);
        if (!prompt) return { ok: false, error: 'empty prompt' };
        const title = String(input?.title ?? '').slice(0, 200);
        const subtitle = String(input?.subtitle ?? '').slice(0, 300);
        const cta = String(input?.cta ?? '').slice(0, 120);
        if (!title && !subtitle && !cta) return { ok: false, error: 'banner requires at least title, subtitle or cta' };
        const quality = input?.quality === 'hd' ? 'hd' : 'std';
        const aspect_ratio = ['1:1', '3:4', '4:3', '9:16', '16:9'].includes(input?.aspect_ratio) ? input.aspect_ratio : '1:1';
        const position = ['top', 'center', 'bottom'].includes(input?.position) ? input.position : 'bottom';
        const theme = input?.theme === 'light' ? 'light' : 'dark';
        const accent = typeof input?.accent === 'string' ? input.accent : undefined;

        try {
          const result = await this.misc.generateBanner(userId, {
            prompt, title, subtitle, cta, quality, aspect_ratio, position, theme, accent,
          });
          const imageUrl = result?.images?.[0]?.url;
          if (!imageUrl) return { ok: false, error: 'banner generation failed' };
          return { ok: true, kind: 'image', imageUrl, tokensSpent: Number(result.tokensSpent || 0) };
        } catch (e: any) {
          if (/недостаточно|insufficient/i.test(e?.message || '')) {
            const bal = await this.pg.query('SELECT tokens FROM ai_profiles_consolidated WHERE user_id=$1', [userId]);
            return insufficientTokens(Number(bal.rows[0]?.tokens || 0), imageTokens(quality));
          }
          return { ok: false, error: e?.message || 'banner generation failed' };
        }
      }

      if (name === 'edit_image') {
        const prompt = String(input?.prompt ?? '').slice(0, 2000);
        const sourceImageUrl = String(input?.sourceImageUrl ?? '').trim();
        if (!prompt) return { ok: false, error: 'empty prompt' };
        if (!sourceImageUrl) return { ok: false, error: 'sourceImageUrl required' };
        const quality = input?.quality === 'hd' ? 'hd' : 'std';

        try {
          const result = await this.misc.editImage(userId, { prompt, sourceImageUrl, quality });
          const imageUrl = result?.images?.[0]?.url;
          if (!imageUrl) return { ok: false, error: 'image edit failed' };
          return { ok: true, kind: 'image', imageUrl, tokensSpent: Number(result.tokensSpent || 0) };
        } catch (e: any) {
          if (/недостаточно|insufficient/i.test(e?.message || '')) {
            const bal = await this.pg.query('SELECT tokens FROM ai_profiles_consolidated WHERE user_id=$1', [userId]);
            return insufficientTokens(Number(bal.rows[0]?.tokens || 0), imageTokens(quality));
          }
          return { ok: false, error: e?.message || 'image edit failed' };
        }
      }

      if (name === 'compose_image') {
        const prompt = String(input?.prompt ?? '').slice(0, 2000);
        const sourceImageUrls = Array.isArray(input?.sourceImageUrls)
          ? input.sourceImageUrls.map((u: any) => String(u || '').trim()).filter(Boolean)
          : [];
        if (!prompt) return { ok: false, error: 'empty prompt' };
        if (sourceImageUrls.length < 2) return { ok: false, error: 'compose_image requires at least 2 sourceImageUrls' };
        if (sourceImageUrls.length > 3) return { ok: false, error: 'compose_image supports at most 3 sourceImageUrls' };
        const quality = input?.quality === 'hd' ? 'hd' : 'std';

        try {
          const result = await this.misc.composeImage(userId, { prompt, sourceImageUrls, quality });
          const imageUrl = result?.images?.[0]?.url;
          if (!imageUrl) return { ok: false, error: 'image compose failed' };
          return { ok: true, kind: 'image', imageUrl, tokensSpent: Number(result.tokensSpent || 0) };
        } catch (e: any) {
          if (/недостаточно|insufficient/i.test(e?.message || '')) {
            const bal = await this.pg.query('SELECT tokens FROM ai_profiles_consolidated WHERE user_id=$1', [userId]);
            return insufficientTokens(Number(bal.rows[0]?.tokens || 0), imageTokens(quality));
          }
          return { ok: false, error: e?.message || 'image compose failed' };
        }
      }

      if (name === 'upscale_image') {
        const sourceImageUrl = String(input?.sourceImageUrl ?? '').trim();
        if (!sourceImageUrl) return { ok: false, error: 'sourceImageUrl required' };

        try {
          const result = await this.misc.upscaleImage(userId, { sourceImageUrl });
          const imageUrl = result?.images?.[0]?.url;
          if (!imageUrl) return { ok: false, error: 'upscale failed' };
          return { ok: true, kind: 'image', imageUrl, tokensSpent: Number(result.tokensSpent || 0) };
        } catch (e: any) {
          if (/недостаточно|insufficient/i.test(e?.message || '')) {
            const bal = await this.pg.query('SELECT tokens FROM ai_profiles_consolidated WHERE user_id=$1', [userId]);
            return insufficientTokens(Number(bal.rows[0]?.tokens || 0), IMAGE_TOKENS_HD);
          }
          return { ok: false, error: e?.message || 'upscale failed' };
        }
      }

      if (name === 'generate_video') {
        // Тот же VideoService.createJob, что у формы /webhook/video/jobs, — чтобы
        // и форма, и инструмент чата отрабатывали одинаково.
        const dto = input as CreateVideoJobDto;
        const r = await this.video.createJob(userId, dto, { chatTurnId: ctx.turn ?? null });
        return {
          ok: true,
          kind: 'video',
          jobId: r.jobId,
          status: r.status,
          tokensSpent: r.tokensSpent,
        };
      }

      if (name === 'propose_calendar_event') {
        const kind: 'event' | 'task' = input?.kind === 'task' ? 'task' : 'event';
        const rawDatetime = input?.datetime ? String(input.datetime) : '';
        const recurrence: Recurrence | undefined = input?.recurrence && typeof input.recurrence === 'object' ? input.recurrence : undefined;
        const dates: string[] | undefined = Array.isArray(input?.dates) ? input.dates.map((d: any) => String(d)) : undefined;
        const event = {
          title: String(input?.title || '').trim(),
          datetime: rawDatetime || undefined,
          durationMin: input?.durationMin,
          note: input?.note,
          recurrence,
          dates,
        };
        if (!event.title) return { ok: false, error: 'title обязателен' };
        const validation = validateProposedEvent({ kind, datetime: event.datetime, recurrence: event.recurrence, dates: event.dates });
        if (validation.ok === false) return { ok: false, error: validation.error };
        const ask = await this.needTimezone(userId, input?.timezone, !!event.datetime || !!event.dates?.length);
        if (ask) return ask;
        const occ = expandOccurrences(event);
        const occurrenceCount = occ.length;
        const status = await this.calendar.getStatus(userId);
        const connected = status.connected || !!status.talerid?.connected;
        // Conflicts only make sense when there's a concrete point in time to collide with —
        // task without datetime has nothing to check against. Series-awareness (checking every
        // occurrence, not just the first) is Task 4 — findConflicts still takes the raw event here.
        // Check conflicts for any EVENT that has occurrences — single datetime, a recurrence
        // (which carries datetime), OR a dates-only series (no top-level datetime). The old
        // `event.datetime` guard silently skipped conflict detection for dates-only series.
        const hasOccurrences = !!event.datetime || !!(event.dates && event.dates.length);
        // Календарь не подключён — пересечения всё равно бывают: свои встречи хранит Linkeon.
        const conflicts = kind === 'event' && hasOccurrences
          ? (await this.calendar.findConflicts(userId, event as any)).map((c) => ({ title: c.title, at: c.at }))
          : [];
        const proposalId = await this.calendar.saveProposal(userId, event as any, connected, conflicts, kind, ctx.turn ?? null);
        // Напоминаем мы — о деле и о встрече, которую хранит Linkeon; о событии в подключённом календаре — он сам.
        const ours = kind === 'task' ? !!event.datetime : !connected;
        const noChannel = ours && !(await this.calendar.canRemind(userId));
        const note = [ctx.channel === 'telegram' && TELEGRAM_PROPOSAL_NOTE, noChannel && NO_CHANNEL_NOTE].filter(Boolean).join(' ');
        return {
          ok: true, kind: 'calendar_proposal', proposalId, itemKind: kind, event, connected, conflicts, occurrenceCount,
          ...(noChannel ? { no_channel: true } : {}),
          ...(note ? { note } : {}),
        };
      }

      if (name === 'read_calendar') {
        const from = String(input?.from || '').trim();
        const to = String(input?.to || '').trim();
        if (!from || !to) return { ok: false, error: 'from и to обязательны (период чтения календаря)' };
        let events: CalEvent[];
        try {
          events = await this.calendar.listEventsLocalRange(userId, from, to);
        } catch (e: any) {
          return { ok: false, error: e?.message || 'не удалось прочитать календарь' };
        }
        // connected: события есть → точно подключён; иначе спрашиваем статус (Яндекс/Exchange), чтобы
        // ассистент мог тактично предложить подключение, если календарь пуст И не подключён.
        const status = await this.calendar.getStatus(userId);
        const connected = events.length > 0 || status.connected || !!status.exchange?.connected || !!status.talerid?.connected;
        const tz = (await this.timezones?.forUser(userId))?.tz ?? DEFAULT_TZ;
        const mapped = events.map((e) => {
          const startMs = new Date(e.at).getTime();
          const endMs = e.end ? new Date(e.end).getTime() : NaN;
          const durationMin = !isNaN(endMs) && endMs > startMs ? Math.round((endMs - startMs) / 60_000) : undefined;
          return { title: e.title, start: toLocalIso(e.at, tz), end: e.end ? toLocalIso(e.end, tz) : undefined, durationMin, source: e.source, uid: e.uid };
        });
        const totalDurationMin = mapped.reduce((s, e) => s + (e.durationMin || 0), 0);
        return { ok: true, kind: 'calendar_read', from, to, connected, count: mapped.length, totalDurationMin, events: mapped };
      }

      if (name === 'manage_ad_draft') {
        const action = String(input?.action ?? 'show');
        if (!['show', 'set', 'add_creative', 'submit'].includes(action)) {
          return {
            ok: false,
            error: `Неизвестное действие «${action}». Запустить рекламу этот инструмент не может: кампанию запускает сам человек кнопкой в кабинете.`,
          };
        }

        if (action === 'show') {
          const d = await this.editableDraft(userId);
          if (!d) return { ok: true, kind: 'ad_draft', draft: null, hint: 'Черновика ещё нет: задай поля действием set.' };
          return { ok: true, kind: 'ad_draft', draft: adDraftView(d, this.adDrafts.missingFields(d)) };
        }

        if (action === 'set') {
          const patch: Record<string, unknown> = {};
          const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
          const title = str(input?.title);
          if (title) patch.title = title;
          const url = str(input?.targetUrl);
          if (url) {
            if (!/^https:\/\//i.test(url)) return { ok: false, error: 'Ссылка должна начинаться с https://' };
            patch.targetUrl = url;
          }
          const amount = intOrNull(input?.amountRub);
          if (amount !== undefined) {
            if (amount <= 0) return { ok: false, error: 'Сумма должна быть больше нуля' };
            patch.amountRub = amount;
          }
          for (const [key, field] of [['dateStart', 'dateStart'], ['dateEnd', 'dateEnd']] as const) {
            const v = str(input?.[key]);
            if (v) {
              if (!DAY_RE.test(v)) return { ok: false, error: `Дата ${key} должна быть вида 2026-12-20` };
              patch[field] = v;
            }
          }
          if (Array.isArray(input?.geo)) {
            const geo = input.geo.map(intOrNull).filter((n: number | undefined): n is number => n !== undefined);
            if (geo.length) patch.geoRegions = geo;
          }
          const ageFrom = intOrNull(input?.ageFrom);
          if (ageFrom !== undefined) patch.ageFrom = ageFrom;
          const ageTo = intOrNull(input?.ageTo);
          if (ageTo !== undefined) patch.ageTo = ageTo;
          const sex = str(input?.sex);
          if (sex && ['any', 'female', 'male'].includes(sex)) patch.sex = sex;
          // Длина — требование VK к ролям title_40_vkads и text_90: длиннее объявление не создастся.
          const headline = str(input?.headline);
          if (headline) patch.headline = headline.slice(0, 40);
          const body = str(input?.body);
          if (body) patch.body = body.slice(0, 90);
          const cta = str(input?.cta);
          if (cta) patch.cta = cta;
          if (!Object.keys(patch).length) return { ok: false, error: 'Нечего менять: ни одно поле не передано' };

          const d = await this.adDrafts.upsert(userId, patch as any);
          return { ok: true, kind: 'ad_draft', draft: adDraftView(d, this.adDrafts.missingFields(d)) };
        }

        if (action === 'add_creative') {
          const imageUrl = input?.imageUrl;
          if (!isOwnImageUrl(imageUrl)) {
            return { ok: false, error: 'Макет берётся только из картинок, сделанных здесь же (generate_image или generate_banner).' };
          }
          const cur = await this.editableDraft(userId);
          const creatives = [...(cur?.creatives ?? []), { url: String(imageUrl) }];
          const d = await this.adDrafts.upsert(userId, { creatives } as any);
          return { ok: true, kind: 'ad_draft', draft: adDraftView(d, this.adDrafts.missingFields(d)) };
        }

        // submit
        const acc = await this.vkAccounts.statusFor(userId);
        if (!acc.connected) {
          return {
            ok: false,
            error: 'Рекламный кабинет VK ещё не подключён. Человеку нужно подключить его в кабинете: Студия → Реклама.',
          };
        }
        const d = await this.editableDraft(userId);
        if (!d) return { ok: false, error: 'Черновика ещё нет: сначала задай поля действием set.' };
        const missing = this.adDrafts.missingFields(d);
        if (missing.length) return { ok: false, error: `Черновику не хватает: ${missing.join(', ')}`, missing };
        const sent = await this.adDrafts.submit(userId, d.id);
        return {
          ok: true,
          kind: 'ad_draft',
          draft: adDraftView(sent, []),
          hint: 'Черновик ждёт человека в разделе Студия → Реклама. Запустить его можешь не ты: человек сам нажимает «Запустить», и только тогда тратятся его деньги.',
        };
      }

      return { ok: false, error: `unknown tool: ${name}` };
    } catch (e: any) {
      this.logger.warn(`executeTool(${name}) failed: ${e.message}`);
      if (e instanceof InsufficientTokensError) {
        return insufficientTokens(e.balance, e.required);
      }
      return { ok: false, error: e?.message || 'tool execution failed' };
    }
  }
}
