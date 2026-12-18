/**
 * Макет кампании берётся только с нашего origin: его туда положил наш же
 * генератор картинок. Чужой адрес — это или ошибка модели, или попытка
 * заставить сервер сходить наружу за произвольным файлом и загрузить его в
 * рекламный кабинет человека.
 */
const OWN_HOSTS = ['my.linkeon.io', 'test.linkeon.io'];
const OWN_PATHS = ['/static/', '/smm-media/'];

export function isOwnImageUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !value) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (!OWN_HOSTS.includes(url.hostname)) return false;
  return OWN_PATHS.some((p) => url.pathname.startsWith(p));
}
