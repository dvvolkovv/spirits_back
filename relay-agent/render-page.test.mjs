// Разбор прокси песочницы в render-page.py — без Playwright: модуль
// импортирует его только в main(), поэтому хватает голого python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "render-page.py");

function proxyFromEnv(env) {
  const code = [
    "import importlib.util, json, sys",
    `spec = importlib.util.spec_from_file_location("render_page", ${JSON.stringify(SCRIPT)})`,
    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "print(json.dumps(m.proxy_from_env(json.loads(sys.argv[1]))))",
  ].join("\n");
  const run = spawnSync("python3", ["-B", "-c", code, JSON.stringify(env)], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test("прокси песочницы: логин и пароль отдельно от адреса", () => {
  assert.deepEqual(
    proxyFromEnv({ HTTPS_PROXY: "http://srt.abc%3D:p%40ss@localhost:3128" }),
    { server: "http://localhost:3128", username: "srt.abc=", password: "p@ss" },
  );
});

test("прокси: строчная переменная и адрес без логина", () => {
  assert.deepEqual(proxyFromEnv({ https_proxy: "http://127.0.0.1:3128" }), { server: "http://127.0.0.1:3128" });
});

test("прокси: нет переменной или нет порта — без прокси", () => {
  assert.equal(proxyFromEnv({}), null);
  assert.equal(proxyFromEnv({ HTTPS_PROXY: "http://localhost" }), null);
});

test("нет файла — понятная ошибка, а не трейс Playwright", () => {
  const run = spawnSync("python3", ["-B", SCRIPT, "/definitely/missing.html", "/tmp/x.png"], { encoding: "utf8" });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /render-page: нет файла \/definitely\/missing\.html/);
});
