// Живая проверка render-page на relay-host: установленная копия совпадает с
// репозиторием и рисует страницу. Включается только RELAY_LIVE_CLI_WRITE_TEST=1
// (scripts/deploy-relay.sh), как и write-gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const LIVE = process.env.RELAY_LIVE_CLI_WRITE_TEST === "1";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const INSTALLED = "/opt/linkeon-agent/render-page.py";
const BIN = "/opt/linkeon-agent/bin/render-page";
const skip = LIVE ? false : "живой render-page включается только RELAY_LIVE_CLI_WRITE_TEST=1";

test("render-page в /opt совпадает с репозиторием", { skip }, () => {
  assert.ok(
    fs.readFileSync(INSTALLED).equals(fs.readFileSync(path.join(HERE, "render-page.py"))),
    `${INSTALLED} отличается от relay-agent/render-page.py — поставить вручную (README, «render-page»)`,
  );
  assert.equal(fs.realpathSync(BIN), INSTALLED);
});

test("render-page рисует свою страницу и сообщает об ошибке JS", { skip, timeout: 90_000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "render-page-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const html = path.join(dir, "page.html");
  const png = path.join(dir, "shot.png");
  fs.writeFileSync(html, "<h1 id=t>x</h1><script>document.getElementById('t').textContent='Готово';throw new Error('probe-js-error')</script>");

  const run = spawnSync(BIN, [html, png, "--width", "390"], { encoding: "utf8", timeout: 80_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^OK .*shot\.png 390x800/m);
  assert.match(run.stdout, /JS errors: 1\n.*probe-js-error/);
  assert.ok(fs.readFileSync(png).subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
});
