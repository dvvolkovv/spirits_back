// EWS (Exchange Web Services) коннектор для локального Exchange, когда публикация календаря
// сломана/закрыта, а Basic/CalDAV недоступны. Авторизация — NTLM (username = login@domain).
// Read-only: тянем CalendarView за окно, отдаём CalEvent'ы в co-pilot. Записи нет.
//
// ПОЧЕМУ curl, а не axios-ntlm: NTLMv2 через JS-библиотеки нестабилен на Node 20 (OpenSSL-3:
// MD4 доступен только в legacy-провайдере; axios-ntlm молча аутентифицируется с 401 на проде,
// хотя на Node 24 локально проходит). curl несёт собственную реализацию NTLM и стабильно
// отдаёт 200 и с прод-бокса, и локально — поэтому вызываем его через execFile (без shell).
import { execFile } from 'child_process';
import { promisify } from 'util';
import { writeFile, unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { isIP } from 'net';
import { CalEvent, SourceTrouble } from './calendar.types';
import { pickMeetingUrl, normDetail } from './meeting-url';
import { assertPublicUrl, PublicTarget } from '../common/net/safe-fetch';

const execFileP = promisify(execFile);

export interface ExchangeCreds {
  server: string; // хост, напр. mail.clearwayintegration.com
  username: string; // NTLM username, храним как login@domain
  password: string;
}

/**
 * Сбой запроса к EWS с УЖЕ РАЗОБРАННОЙ причиной.
 *
 * Прежде наружу уходил сырой `Error` от execFile, в тексте которого лежала вся команда
 * curl вместе с SOAP-конвертом: журнал прода от этого нечитаем (одна строка на пол-экрана),
 * а вызывающий всё равно не мог отличить «не принял пароль» от «сервер не ответил» — и,
 * значит, не мог сказать человеку, что делать. Код ответа разбираем ЗДЕСЬ, один раз, в том
 * месте, где он ещё есть; выше по стеку гадать по тексту уже не нужно и нельзя.
 */
export class ExchangeRequestFailed extends Error {
  readonly trouble: SourceTrouble;

  constructor(readonly httpStatus: number | null, message: string) {
    super(message);
    this.name = 'ExchangeRequestFailed';
    this.trouble = httpStatus === 401 || httpStatus === 403 ? 'auth'
      : httpStatus === 429 ? 'rate_limited'
      : httpStatus === null ? 'unreachable'
      : 'unknown';
  }

  /**
   * Разбор отказа curl. С `--fail-with-body` ответ HTTP ≥ 400 даёт код выхода 22 и строку
   * «curl: (22) The requested URL returned error: NNN» — это собственный формат curl,
   * которым мы же его и запускаем, а не догадка по чужому тексту.
   */
  static from(e: any): ExchangeRequestFailed {
    const text = `${e?.stderr || ''}\n${e?.message || ''}`;
    const m = text.match(/returned error:\s*(\d{3})/);
    if (m) return new ExchangeRequestFailed(Number(m[1]), `EWS ответил ${m[1]}`);
    if (e?.killed || e?.signal === 'SIGTERM' || e?.code === 28) {
      return new ExchangeRequestFailed(null, 'сервер не ответил вовремя');
    }
    return new ExchangeRequestFailed(null, `не достучались до сервера (curl ${e?.code ?? '?'})`);
  }
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

// Тело события в EWS приходит HTML — снимаем теги в читаемый текст (для показа описания в лаунчере).
function stripHtml(html: string): string {
  return html
    .replace(/<\s*(br|\/p|\/div|\/li|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Экранируем для curl-config («user = "…"»): внутри кавычек значимы \ и ".
function cfgEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Адрес Exchange: только https, порт любой — on-prem серверы бывают на
 * нестандартных, — но во внутреннюю сеть нельзя.
 */
export const EXCHANGE_URL_POLICY = { allowAnyPort: true } as const;

/** `--resolve host:port:ip[,ip]` на проверенные адреса. Для IP-литерала не нужен: curl и так идёт туда. */
export function curlResolveArgs(target: PublicTarget): string[] {
  if (isIP(target.hostname)) return [];
  const port = target.url.port || '443';
  const addrs = target.addresses.map((a) => (a.family === 6 ? `[${a.address}]` : a.address)).join(',');
  return ['--resolve', `${target.hostname}:${port}:${addrs}`];
}

export class ExchangeEwsConnector {
  private ewsUrl(creds: ExchangeCreds): string {
    const host = creds.server.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return `https://${host}/EWS/Exchange.asmx`;
  }

  private findItemSoap(start: Date, end: Date): string {
    return (
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types">' +
      '<soap:Header><t:RequestServerVersion Version="Exchange2013"/></soap:Header>' +
      '<soap:Body><FindItem xmlns="http://schemas.microsoft.com/exchange/services/2006/messages" Traversal="Shallow">' +
      '<ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties>' +
      '<t:FieldURI FieldURI="item:Subject"/><t:FieldURI FieldURI="calendar:Start"/><t:FieldURI FieldURI="calendar:End"/>' +
      // деталь для просмотра в лаунчере [2026-09-30]: место + тело (в нём обычно ссылка на встречу Teams/Zoom)
      '<t:FieldURI FieldURI="calendar:Location"/><t:FieldURI FieldURI="item:Body"/>' +
      '</t:AdditionalProperties></ItemShape>' +
      `<CalendarView MaxEntriesReturned="200" StartDate="${start.toISOString()}" EndDate="${end.toISOString()}"/>` +
      '<ParentFolderIds><t:DistinguishedFolderId Id="calendar"/></ParentFolderIds>' +
      '</FindItem></soap:Body></soap:Envelope>'
    );
  }

  // curl --ntlm; креды кладём в 600-конфиг во временный файл (не в argv), удаляем в finally.
  //
  // Сервер ввёл пользователь, поэтому адрес проверяется как любая чужая
  // ссылка (assertPublicUrl: внутренние адреса, localhost, DNS), а curl
  // пиннится на проверенные IP через --resolve — сам он в DNS не ходит, и
  // подмена ответа DNS между проверкой и запросом ничего не даёт. --proto
  // запрещает всё, кроме https; прокси из окружения не используется.
  private async post(creds: ExchangeCreds, soap: string, timeoutSec: number): Promise<string> {
    const target = await assertPublicUrl(this.ewsUrl(creds), EXCHANGE_URL_POLICY);
    const cfg = join(tmpdir(), `.ews-${randomUUID()}.cfg`);
    await writeFile(cfg, `user = "${cfgEscape(creds.username)}:${cfgEscape(creds.password)}"\n`, { mode: 0o600 });
    try {
      const { stdout } = await execFileP(
        'curl',
        [
          '--ntlm', '-K', cfg, '-s', '--show-error', '--fail-with-body',
          '--proto', '=https', '--noproxy', '*',
          ...curlResolveArgs(target),
          '--max-time', String(timeoutSec),
          '-X', 'POST', target.url.href,
          '-H', 'Content-Type: text/xml; charset=utf-8',
          '--data', soap,
        ],
        { maxBuffer: 20 * 1024 * 1024, timeout: (timeoutSec + 5) * 1000 },
      );
      return stdout;
    } catch (e: any) {
      // Причина разбирается здесь и наружу уходит короткой: без команды и без SOAP.
      throw ExchangeRequestFailed.from(e);
    } finally {
      await unlink(cfg).catch(() => {});
    }
  }

  /** Валидация кредов: короткое окно, успех = ответ содержит ResponseCode NoError. */
  async test(creds: ExchangeCreds): Promise<boolean> {
    try {
      const now = new Date();
      const xml = await this.post(creds, this.findItemSoap(now, new Date(now.getTime() + 864e5)), 15);
      return xml.includes('NoError');
    } catch {
      return false;
    }
  }

  /**
   * ⚠️ Сбой НЕ глушим. Раньше здесь стоял `catch { return [] }` без записи в журнал, и
   * протухший доменный пароль выглядел на экране как «встреч нет» — владелец 28.12.2026
   * пропустил из-за этого два совещания. Решение «показать то, что дошло от остальных»
   * принимает `CalendarService`, но ЗНАТЬ о сбое он обязан.
   */
  async listEvents(creds: ExchangeCreds, start: Date, end: Date): Promise<CalEvent[]> {
    const xml = await this.post(creds, this.findItemSoap(start, end), 15);
    const out: CalEvent[] = [];
    const items = xml.match(/<t:CalendarItem[\s\S]*?<\/t:CalendarItem>/g) || [];
    for (const it of items) {
      const s = (it.match(/<t:Start>([^<]+)<\/t:Start>/) || [])[1];
      if (!s) continue;
      const e = (it.match(/<t:End>([^<]+)<\/t:End>/) || [])[1];
      const subj = (it.match(/<t:Subject>([\s\S]*?)<\/t:Subject>/) || [])[1] || '(без темы)';
      const sd = new Date(s);
      if (isNaN(sd.getTime())) continue;
      const ed = e ? new Date(e) : null;
      // Деталь [2026-09-30]: место + тело (снять HTML) → описание + ссылка на встречу.
      const loc = (it.match(/<t:Location>([\s\S]*?)<\/t:Location>/) || [])[1];
      const bodyRaw = (it.match(/<t:Body[^>]*>([\s\S]*?)<\/t:Body>/) || [])[1];
      const location = normDetail(loc ? decodeXml(loc) : undefined);
      const description = normDetail(bodyRaw ? stripHtml(decodeXml(bodyRaw)) : undefined);
      const meetingUrl = pickMeetingUrl(description, location);
      const item: CalEvent = {
        at: sd.toISOString(),
        end: ed && !isNaN(ed.getTime()) ? ed.toISOString() : sd.toISOString(),
        title: decodeXml(subj).trim() || '(без темы)',
        source: 'outlook',
      };
      if (description) item.description = description;
      if (location) item.location = location;
      if (meetingUrl) item.meetingUrl = meetingUrl;
      out.push(item);
    }
    return out;
  }
}
