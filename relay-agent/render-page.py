#!/opt/linkeon-agent/venv/bin/python
"""render-page <file.html|https://url> <out.png> [--width N] [--height N] [--full-page]

Отрисовать страницу в headless Chromium и сохранить скриншот — чтобы ассистент
в песочнице релея видел, как выглядит собранный им сайт. Ставится вручную в
/opt/linkeon-agent (README релея, «render-page»), Chromium — в
/opt/linkeon-agent/ms-playwright.

В песочнице прямые запросы браузера виснут до таймаута: сеть идёт только через
её прокси (HTTPS_PROXY с логином хода). Поэтому браузер ведём через него —
сайты из белого списка грузятся, остальные сразу отказывают, а не держат
событие load. Общий релей: одна страница, потолок времени и памяти V8.
"""
import argparse
import os
import signal
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

HARD_LIMIT_S = 60
GOTO_TIMEOUT_MS = 20_000
SETTLE_MS = 500
MAX_LINES = 10


def proxy_from_env(env):
    """Прокси песочницы для Chromium: логин и пароль отдельно — из URL он их не берёт."""
    raw = env.get("HTTPS_PROXY") or env.get("https_proxy") or ""
    if not raw:
        return None
    u = urlsplit(raw)
    if not u.hostname or not u.port:
        return None
    proxy = {"server": f"{u.scheme or 'http'}://{u.hostname}:{u.port}"}
    if u.username:
        proxy["username"] = unquote(u.username)
        proxy["password"] = unquote(u.password or "")
    return proxy


def target_url(target):
    if target.startswith(("http://", "https://")):
        return target
    path = Path(target)
    if not path.is_file():
        raise SystemExit(f"render-page: нет файла {target}")
    return path.resolve().as_uri()


def main(argv):
    ap = argparse.ArgumentParser(prog="render-page", description=__doc__.split("\n\n")[0])
    ap.add_argument("target", help="путь к HTML-файлу или https://-адрес")
    ap.add_argument("out", help="куда сохранить PNG")
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--height", type=int, default=800)
    ap.add_argument("--full-page", action="store_true", help="снимок всей страницы, а не первого экрана")
    args = ap.parse_args(argv)
    if not (200 <= args.width <= 3840 and 200 <= args.height <= 4000):
        raise SystemExit("render-page: ширина и высота — от 200 до 3840/4000")
    url = target_url(args.target)

    def too_long(*_):
        print(f"render-page: страница не отрисовалась за {HARD_LIMIT_S} с", file=sys.stderr)
        os._exit(2)

    signal.signal(signal.SIGALRM, too_long)
    signal.alarm(HARD_LIMIT_S)

    os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", "/opt/linkeon-agent/ms-playwright")
    from playwright.sync_api import sync_playwright, TimeoutError as PwTimeout

    errors, failed = [], []
    with sync_playwright() as p:
        browser = p.chromium.launch(
            proxy=proxy_from_env(os.environ),
            args=["--js-flags=--max-old-space-size=512"],
        )
        try:
            page = browser.new_page(viewport={"width": args.width, "height": args.height})
            page.on("console", lambda m: m.type == "error" and errors.append(m.text))
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("requestfailed", lambda r: failed.append(f"{r.failure or 'failed'}: {r.url[:200]}"))
            note = ""
            try:
                page.goto(url, wait_until="load", timeout=GOTO_TIMEOUT_MS)
            except PwTimeout:
                note = f" (загрузка не закончилась за {GOTO_TIMEOUT_MS // 1000} с — снимок того, что успело)"
            page.wait_for_timeout(SETTLE_MS)
            Path(args.out).parent.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=args.out, full_page=args.full_page)
            title = page.title()
        finally:
            browser.close()

    print(f"OK {args.out} {args.width}x{args.height}{' full-page' if args.full_page else ''}{note}")
    print(f"title: {title}")
    for label, items in (("JS errors", errors), ("failed requests", failed)):
        print(f"{label}: {len(items)}")
        for line in items[:MAX_LINES]:
            print("  " + line.replace("\n", " ")[:300])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
