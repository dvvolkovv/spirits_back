import { bridgeJoinUrl, parseMeetingLink } from './meeting-link';

describe('parseMeetingLink', () => {
  it('находит код в нашей ссылке', () => {
    expect(parseMeetingLink('заходи https://my.linkeon.io/room/ABC234 в три')).toEqual({ provider: 'linkeon', code: 'ABC234' });
  });

  it('находит на тестовом домене', () => {
    expect(parseMeetingLink('https://test.linkeon.io/room/ABC234')).toEqual({ provider: 'linkeon', code: 'ABC234' });
  });

  it('находит на домене без поддомена', () => {
    expect(parseMeetingLink('https://linkeon.io/room/ABC234')).toEqual({ provider: 'linkeon', code: 'ABC234' });
  });

  it('приводит код к верхнему регистру', () => {
    expect(parseMeetingLink('https://my.linkeon.io/room/abc234')).toEqual({ provider: 'linkeon', code: 'ABC234' });
  });

  it('игнорирует хвост и query', () => {
    expect(parseMeetingLink('https://my.linkeon.io/room/ABC234?x=1#top')).toEqual({ provider: 'linkeon', code: 'ABC234' });
  });

  it('находит ссылку внутри markdown', () => {
    expect(parseMeetingLink('[встреча](https://my.linkeon.io/room/ABC234)')).toEqual({ provider: 'linkeon', code: 'ABC234' });
  });

  it('берёт первую из нескольких', () => {
    const text = 'https://my.linkeon.io/room/AAA234 или https://my.linkeon.io/room/BBB234';
    expect(parseMeetingLink(text)?.code).toBe('AAA234');
  });

  it('отвергает код с двусмысленным знаком — такого мы не выдаём', () => {
    expect(parseMeetingLink('https://my.linkeon.io/room/ABC01D')).toBeNull();
  });

  it('отвергает код неверной длины', () => {
    expect(parseMeetingLink('https://my.linkeon.io/room/ABC')).toBeNull();
    expect(parseMeetingLink('https://my.linkeon.io/room/ABCDEFGH')).toBeNull();
  });

  it('отвергает чужой домен', () => {
    expect(parseMeetingLink('https://evil.com/room/ABC234')).toBeNull();
  });

  it('не ловит домен, лишь заканчивающийся на linkeon.io', () => {
    expect(parseMeetingLink('https://notlinkeon.io/room/ABC234')).toBeNull();
  });

  it('не путает с другими нашими путями', () => {
    expect(parseMeetingLink('https://my.linkeon.io/chat/ABC234')).toBeNull();
  });

  it('текст без ссылок — null', () => {
    expect(parseMeetingLink('созвонимся завтра')).toBeNull();
  });

  it('не падает на пустом и не строке', () => {
    expect(parseMeetingLink('')).toBeNull();
    expect(parseMeetingLink(undefined as any)).toBeNull();
  });

  describe('комнаты Taler ID', () => {
    it('находит код в их ссылке', () => {
      // Настоящая ссылка, выданная владельцем 02.09.2026.
      expect(parseMeetingLink('https://api.talerid.io/room/36fc367a')).toEqual({
        provider: 'talerid', code: '36fc367a',
      });
    });

    it('находит на edge-домене', () => {
      // Абсолютные ссылки на api.talerid.io у пользователей из СНГ режет DPI,
      // поэтому их страница отдаётся и с других поддоменов.
      expect(parseMeetingLink('https://ru2.talerid.io/room/36fc367a')).toEqual({
        provider: 'talerid', code: '36fc367a',
      });
    });

    it('не трогает регистр их кода', () => {
      // Код hex и сверяется точно: приведение к верхнему регистру, уместное
      // для нашего алфавита, увело бы запрос в 404.
      expect(parseMeetingLink('https://api.talerid.io/room/36FC367A')).toEqual({
        provider: 'talerid', code: '36FC367A',
      });
    });

    it('отвергает домен, лишь оканчивающийся на их имя', () => {
      // Без точки перед доменом сюда прошёл бы nottalerid.io и увёл человека
      // на чужую встречу — та же ловушка, что и с linkeon.io.
      expect(parseMeetingLink('https://nottalerid.io/room/36fc367a')).toBeNull();
    });

    it('отвергает не-hex код', () => {
      expect(parseMeetingLink('https://api.talerid.io/room/zzzzzzzz')).toBeNull();
    });

    it('находит ссылку внутри текста и markdown', () => {
      expect(parseMeetingLink('созвон [тут](https://api.talerid.io/room/36fc367a) в пять')).toEqual({
        provider: 'talerid', code: '36fc367a',
      });
    });

    it('своя ссылка не путается с чужой', () => {
      expect(parseMeetingLink('https://my.linkeon.io/room/ABC234')).toEqual({
        provider: 'linkeon', code: 'ABC234',
      });
    });
  });

  describe('встречи Google Meet', () => {
    it('находит код встречи', () => {
      expect(parseMeetingLink('созвон https://meet.google.com/abc-defg-hij в пять')).toEqual({
        provider: 'meet', code: 'abc-defg-hij',
      });
    });

    it('приводит код к нижнему регистру', () => {
      // Код у Meet всегда строчный; вставленный из письма ВЕРСАЛОМ должен
      // сойтись с тем, что мы положим в external_room и в meeting_url.
      expect(parseMeetingLink('https://meet.google.com/ABC-DEFG-HIJ')).toEqual({
        provider: 'meet', code: 'abc-defg-hij',
      });
    });

    it('игнорирует query и хвост', () => {
      expect(parseMeetingLink('https://meet.google.com/abc-defg-hij?authuser=0')).toEqual({
        provider: 'meet', code: 'abc-defg-hij',
      });
    });

    it('находит внутри markdown', () => {
      expect(parseMeetingLink('[созвон](https://meet.google.com/abc-defg-hij)')).toEqual({
        provider: 'meet', code: 'abc-defg-hij',
      });
    });

    it('отвергает домен, лишь оканчивающийся на meet.google.com', () => {
      // Поддомен здесь НЕ необязателен, в отличие от linkeon.io и talerid.io:
      // у Meet его не бывает, а группа (?:[a-z0-9-]+\.)? пропустила бы это.
      expect(parseMeetingLink('https://notmeet.google.com/abc-defg-hij')).toBeNull();
      expect(parseMeetingLink('https://meet.google.com.evil.ru/abc-defg-hij')).toBeNull();
    });

    it('отвергает код неверной формы', () => {
      expect(parseMeetingLink('https://meet.google.com/abcd-efgh-ijkl')).toBeNull();
      expect(parseMeetingLink('https://meet.google.com/abc-def-hij')).toBeNull();
      expect(parseMeetingLink('https://meet.google.com/abc123-defg-hij')).toBeNull();
    });

    it('не путает с другими путями Meet', () => {
      expect(parseMeetingLink('https://meet.google.com/lookup/abc-defg-hij')).toBeNull();
    });

    it('находит код при полностью капсовом URL', () => {
      // Канонический код Meet строчный, но протокол, хост и код могут прийти
      // в любом регистре — отсюда /i в регулярке, а не голый [a-z].
      expect(parseMeetingLink('HTTPS://MEET.GOOGLE.COM/ABC-DEFG-HIJ')).toEqual({
        provider: 'meet', code: 'abc-defg-hij',
      });
    });

    it('битый код своей комнаты не скрывает валидную ссылку Meet', () => {
      // `return null` в ветке linkeon съедал всё сообщение целиком: карточка
      // не показывалась, хотя ссылка на живую встречу в нём была.
      expect(parseMeetingLink('https://my.linkeon.io/room/ABC01D и https://meet.google.com/abc-defg-hij')).toEqual({
        provider: 'meet', code: 'abc-defg-hij',
      });
    });

    it('при двух ссылках разных площадок выигрывает порядок проверки, а не текста', () => {
      // Фиксируем фактическое поведение: ветви идут linkeon → talerid → meet,
      // и своя комната побеждает даже стоя второй в тексте. Выбор «первая по
      // позиции» — отдельное решение, здесь его нет.
      const text = 'https://meet.google.com/abc-defg-hij потом https://my.linkeon.io/room/ABC234';
      expect(parseMeetingLink(text)).toEqual({ provider: 'linkeon', code: 'ABC234' });
    });

    it('каждая площадка узнаётся по отдельности', () => {
      expect(parseMeetingLink('https://my.linkeon.io/room/ABC234')?.provider).toBe('linkeon');
      expect(parseMeetingLink('https://api.talerid.io/room/36fc367a')?.provider).toBe('talerid');
      expect(parseMeetingLink('https://meet.google.com/abc-defg-hij')?.provider).toBe('meet');
    });
  });
  describe('комната Taler ID на настроенном хосте', () => {
    // Клиент комнат ходит по адресу из TALERID_BASE_URL: на проде это
    // api.talerid.io, на стенде — их стейдж. Разбор ссылки знал только
    // канонический хост, и встреча Taler ID на стенде была недостижима в
    // принципе — 14.09.2026 модель на такую ссылку ответила, что «подключилась
    // к комнате и ведёт запись», чего не было.
    const OLD = process.env.TALERID_BASE_URL;
    afterEach(() => {
      if (OLD === undefined) delete process.env.TALERID_BASE_URL;
      else process.env.TALERID_BASE_URL = OLD;
    });

    it('ссылка на стейдж узнаётся, когда он и настроен', () => {
      process.env.TALERID_BASE_URL = 'https://staging.id.taler.tirol';
      expect(parseMeetingLink('зайди https://staging.id.taler.tirol/room/3f29bc06')).toEqual({
        provider: 'talerid', code: '3f29bc06',
      });
    });

    it('без настройки та же ссылка не узнаётся', () => {
      // Иначе карточка появлялась бы там, где входить некуда: клиент пошёл бы
      // в другую среду и получил 404.
      delete process.env.TALERID_BASE_URL;
      expect(parseMeetingLink('https://staging.id.taler.tirol/room/3f29bc06')).toBeNull();
    });

    it('хост сверяется точно, без поддоменов', () => {
      // Тот же класс защиты, что у notmeet.google.com и notzoom.us.
      process.env.TALERID_BASE_URL = 'https://staging.id.taler.tirol';
      expect(parseMeetingLink('https://notstaging.id.taler.tirol/room/3f29bc06')).toBeNull();
      expect(parseMeetingLink('https://staging.id.taler.tirol.evil.ru/room/3f29bc06')).toBeNull();
    });

    it('канонический talerid.io узнаётся при любой настройке', () => {
      process.env.TALERID_BASE_URL = 'https://staging.id.taler.tirol';
      expect(parseMeetingLink('https://api.talerid.io/room/08518042')).toEqual({
        provider: 'talerid', code: '08518042',
      });
    });

    it('битый TALERID_BASE_URL ничего не ломает', () => {
      process.env.TALERID_BASE_URL = 'не-адрес';
      expect(parseMeetingLink('https://staging.id.taler.tirol/room/3f29bc06')).toBeNull();
      expect(parseMeetingLink('https://talerid.io/room/3f29bc06')).toEqual({
        provider: 'talerid', code: '3f29bc06',
      });
    });

    it('регистр кода не трогается — их ручка сверяет строку точно', () => {
      process.env.TALERID_BASE_URL = 'https://staging.id.taler.tirol';
      expect(parseMeetingLink('https://staging.id.taler.tirol/room/3F29BC06')?.code).toBe('3F29BC06');
    });
  });

  describe('Яндекс Телемост', () => {
    it('код — номер встречи, адрес — канонический', () => {
      // Параметры отбрасываем: мост всё равно приводит адрес к этой форме.
      expect(parseMeetingLink('зайди на новую встречу https://telemost.yandex.ru/j/00000000000001')).toEqual({
        provider: 'telemost',
        code: '00000000000001',
        url: 'https://telemost.yandex.ru/j/00000000000001',
      });
    });

    it('параметры ссылки не уезжают в базу', () => {
      expect(parseMeetingLink('https://telemost.yandex.ru/j/00000000000001?from=mail&utm_source=x')?.url)
        .toBe('https://telemost.yandex.ru/j/00000000000001');
    });

    it('чужой домен с telemost.yandex.ru внутри не проходит', () => {
      // Тот же класс защиты, что у notmeet.google.com и notzoom.us.
      expect(parseMeetingLink('https://nottelemost.yandex.ru/j/00000000000001')).toBeNull();
      expect(parseMeetingLink('https://telemost.yandex.ru.evil.ru/j/00000000000001')).toBeNull();
    });

    it('прочие страницы Телемоста встречей не считаются', () => {
      expect(parseMeetingLink('https://telemost.yandex.ru/')).toBeNull();
      expect(parseMeetingLink('https://telemost.yandex.ru/about')).toBeNull();
    });

    it('«созвонимся в телемосте» без ссылки — не встреча', () => {
      expect(parseMeetingLink('давай созвонимся в телемосте после обеда')).toBeNull();
    });
  });

  describe('Microsoft Teams', () => {
    const LIVE = 'https://teams.live.com/meet/0000000000001?p=EXAMPLEpwd00000000';
    const CORP =
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting_NzQ3Yzk%40thread.v2/0' +
      '?context=%7B%22Tid%22%3A%22a1b2%22%2C%22Oid%22%3A%22c3d4%22%7D';

    it('личная ссылка: код — числовой id, адрес — ссылка целиком', () => {
      // Пароль живёт в `?p=`, и потерять его значит потерять вход, поэтому
      // адрес не нормализуется вовсе.
      expect(parseMeetingLink(`присоединяйся ${LIVE}`)).toEqual({
        provider: 'teams',
        code: '0000000000001',
        url: LIVE,
      });
    });

    it('корпоративная ссылка: код — отпечаток адреса, адрес целиком', () => {
      // Короткого опознавателя у неё нет: идентичность несёт весь адрес
      // вместе с context, где tenant и organizer. Класть такое в
      // external_room и в карточку нельзя — берём отпечаток.
      const r = parseMeetingLink(`вот встреча ${CORP}`);
      expect(r?.provider).toBe('teams');
      expect(r?.url).toBe(CORP);
      expect(r?.code).toMatch(/^[0-9a-f]{16}$/);
    });

    it('отпечаток устойчив: одна встреча — один код', () => {
      // На нём держится сверка с записью звонка, и «случайный» код развёл бы
      // одну встречу на две записи.
      expect(parseMeetingLink(CORP)?.code).toBe(parseMeetingLink(CORP)?.code);
    });

    it('разные встречи — разные коды', () => {
      const other = CORP.replace('NzQ3Yzk', 'ODg4ZmE');
      expect(parseMeetingLink(CORP)?.code).not.toBe(parseMeetingLink(other)?.code);
    });

    it('чужой домен с teams.live.com внутри не проходит', () => {
      // Тот же класс защиты, что у notmeet.google.com и notzoom.us.
      expect(parseMeetingLink('https://notteams.live.com/meet/0000000000001')).toBeNull();
      expect(parseMeetingLink('https://teams.live.com.evil.ru/meet/0000000000001')).toBeNull();
      expect(parseMeetingLink('https://teams.microsoft.com.evil.ru/l/meetup-join/19%3ax')).toBeNull();
    });

    it('короткий id личной ссылки не проходит', () => {
      expect(parseMeetingLink('https://teams.live.com/meet/12345')).toBeNull();
    });

    it('прочие пути Teams не считаются встречей', () => {
      // Ссылка на канал или чат — не приглашение во встречу, и карточка на
      // ней только мешала бы.
      expect(parseMeetingLink('https://teams.microsoft.com/l/channel/19%3aabc/General')).toBeNull();
      expect(parseMeetingLink('https://teams.live.com/dl/launcher')).toBeNull();
    });

    it('«созвонимся в тимсе» без ссылки — не встреча', () => {
      expect(parseMeetingLink('давай созвонимся в тимсе завтра')).toBeNull();
    });
  });

  describe('Zoom', () => {
    const LINK = 'https://us04web.zoom.us/j/00000000000?pwd=EXAMPLEpwd00000000000000000000.1';

    it('код — числовой id, адрес — нормализованная ссылка', () => {
      // Разделение принципиальное: код опознаёт встречу для человека и для
      // базы, адрес нужен боту. Из кода адрес не собрать — в ссылке хост
      // аккаунта и хеш пароля.
      expect(parseMeetingLink(`зайди сюда ${LINK}`)).toEqual({
        provider: 'zoom',
        code: '00000000000',
        url: LINK,
      });
    });

    it('поддомен аккаунта сохраняется, регистр хоста приводится', () => {
      // us04web, us05web, <компания>.zoom.us — потерять поддомен значит
      // потерять вход.
      expect(parseMeetingLink('https://ACME.Zoom.US/j/123456789')?.url)
        .toBe('https://acme.zoom.us/j/123456789');
    });

    it('вебинарная ссылка /w/ тоже узнаётся', () => {
      expect(parseMeetingLink('https://us05web.zoom.us/w/987654321?pwd=abc')).toEqual({
        provider: 'zoom', code: '987654321', url: 'https://us05web.zoom.us/w/987654321?pwd=abc',
      });
    });

    it('мусорные параметры отбрасываются, pwd и tk остаются', () => {
      // Ссылка уезжает в базу и в чужой сервис: utm-метки там только мешают
      // сверять, а pwd и tk — единственное, без чего бот не войдёт.
      const url = parseMeetingLink(
        'https://us04web.zoom.us/j/71077562785?pwd=SECRET.1&utm_source=mail&tk=TOKEN&uuid=xyz#success',
      )?.url;
      expect(url).toBe('https://us04web.zoom.us/j/71077562785?pwd=SECRET.1&tk=TOKEN');
    });

    it('регистр pwd не трогается', () => {
      // Хеш пароля регистрозависим: приведение к нижнему регистру, уместное
      // для хоста, здесь увело бы в отказ входа.
      expect(parseMeetingLink('https://us04web.zoom.us/j/123456789?pwd=AbCdEf.1')?.url)
        .toBe('https://us04web.zoom.us/j/123456789?pwd=AbCdEf.1');
    });

    it('чужой домен с zoom.us внутри не проходит', () => {
      // Тот же класс защиты, что у notmeet.google.com и notlinkeon.io.
      expect(parseMeetingLink('https://notzoom.us/j/123456789')).toBeNull();
      expect(parseMeetingLink('https://zoom.us.evil.ru/j/123456789')).toBeNull();
    });

    it('личная ссылка /my/ не поддержана — это не встреча с id', () => {
      // Мост достаёт из пути первую числовую группу и на такой ссылке
      // получает пусто. Пусть остаётся обычной ссылкой в разговоре.
      expect(parseMeetingLink('https://us04web.zoom.us/my/dmitry')).toBeNull();
    });

    it('короткий или слишком длинный id не проходит', () => {
      expect(parseMeetingLink('https://us04web.zoom.us/j/12345')).toBeNull();
      expect(parseMeetingLink('https://us04web.zoom.us/j/1234567890123')?.code).not.toBe('1234567890123');
    });

    it('«созвонимся в зуме» карточку не рисует', () => {
      // Та же проверка, что для «созвонимся завтра» у Meet: слово площадки в
      // тексте не ссылка.
      expect(parseMeetingLink('давай созвонимся в зуме после обеда')).toBeNull();
      expect(parseMeetingLink('пришлю zoom.us позже')).toBeNull();
    });

    it('своя комната по-прежнему побеждает по порядку проверки', () => {
      const text = `${LINK} потом https://my.linkeon.io/room/ABC234`;
      expect(parseMeetingLink(text)?.provider).toBe('linkeon');
    });

    it('у остальных площадок адреса в разборе нет', () => {
      // Поле обязано появляться ТОЛЬКО там, где адрес не выводится из кода:
      // иначе оно расползётся по коду как «иногда есть, иногда нет».
      expect(parseMeetingLink('https://meet.google.com/abc-defg-hij')?.url).toBeUndefined();
      expect(parseMeetingLink('https://my.linkeon.io/room/ABC234')?.url).toBeUndefined();
      expect(parseMeetingLink('https://api.talerid.io/room/36fc367a')?.url).toBeUndefined();
    });
  });

});
describe('bridgeJoinUrl — адрес, который откроет браузер бота', () => {
  const TELEMOST = 'https://telemost.yandex.ru/j/00000000000001';

  it('настоящую ссылку площадки приводит к канонической', () => {
    expect(bridgeJoinUrl('telemost', `${TELEMOST}?utm=1`)).toBe(TELEMOST);
    expect(bridgeJoinUrl('meet', 'https://meet.google.com/ABC-defg-hij')).toBe('https://meet.google.com/abc-defg-hij');
    expect(bridgeJoinUrl('zoom', 'https://us04web.zoom.us/j/71077562785?pwd=SECRET.1')).toBe('https://us04web.zoom.us/j/71077562785?pwd=SECRET.1');
    expect(bridgeJoinUrl('teams', 'https://teams.live.com/meet/0000000000001?p=X')).toBe('https://teams.live.com/meet/0000000000001?p=X');
  });

  // Ссылка площадки где-то внутри строки ещё не делает адрес ссылкой площадки.
  it.each([
    ['страница со скриптом', `data:text/html,<script>1</script>#${TELEMOST}`],
    ['чужой хост с адресом в параметре', `https://example.com/?x=${TELEMOST}`],
    ['чужой хост за учётными данными', 'https://telemost.yandex.ru@example.com/j/00000000000001'],
    ['javascript', `javascript:fetch('/')//${TELEMOST}`],
    ['файл', `file:///etc/passwd#${TELEMOST}`],
    ['внутренний адрес', `http://127.0.0.1:8180/#${TELEMOST}`],
    ['похожий хост', 'https://telemost.yandex.ru.example.com/j/00000000000001'],
    ['текст вокруг ссылки', `заходи ${TELEMOST}`],
    ['пусто', ''],
  ])('не пропускает: %s', (_name, raw) => {
    expect(bridgeJoinUrl('telemost', raw)).toBeNull();
  });

  it('площадка не та, что заявлена, — null', () => {
    expect(bridgeJoinUrl('zoom', TELEMOST)).toBeNull();
  });

  it('код Meet не уводит на другие страницы Google', () => {
    expect(bridgeJoinUrl('meet', 'https://meet.google.com/linkredirect?dest=https://example.com')).toBeNull();
  });
});
