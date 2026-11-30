// Требования к хосту релея, которые не видны из кода. Как и живой write-gate,
// включается только RELAY_LIVE_CLI_WRITE_TEST=1 на relay-host (scripts/deploy-relay.sh).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const LIVE = process.env.RELAY_LIVE_CLI_WRITE_TEST === "1";

// Прокси песочницы CLI задан как localhost:3128, а в её сетевом namespace нет
// DNS-заглушки systemd-resolved: localhost резолвится только из /etc/hosts.
// На релее файл был пустым с образа (до 30.11.2026) — npm, pip и git в
// песочнице падали с «getaddrinfo EAI_AGAIN localhost».
test("хост: localhost есть в /etc/hosts", {
  skip: LIVE ? false : "проверка хоста включается только RELAY_LIVE_CLI_WRITE_TEST=1",
}, () => {
  const entries = fs.readFileSync("/etc/hosts", "utf8").split("\n")
    .map((line) => line.replace(/#.*/, "").trim().split(/\s+/));
  assert.ok(
    entries.some(([ip, ...names]) => ip === "127.0.0.1" && names.includes("localhost")),
    "в /etc/hosts нет строки «127.0.0.1 localhost» — в песочнице не заработает прокси",
  );
});
