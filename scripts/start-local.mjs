import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import nodemailer from "nodemailer";

const host = "127.0.0.1";
const state = resolve(".my-medic");
const modules = resolve("..", "..", "modules");
const mailUI = `http://${host}:19025`;

function localUrl(name, protocols) {
  const url = URL.parse(process.env[name]);
  if (!url || url.hostname !== host || !protocols.includes(url.protocol)) {
    throw new Error(`Проверьте ${name} в .env.local. Для этой установки нужен адрес на ${host}.`);
  }
  return url;
}

async function ensureHttpService(name, url, matches, command, args) {
  async function ready() {
    let response;
    try {
      response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10000) });
    } catch (error) {
      if (error.cause?.code === "ECONNREFUSED") return false;
      throw new Error(`Нет ответа от ${name} по адресу ${url}.`);
    }
    if (await matches(response).catch(() => false)) return true;
    throw new Error(`По адресу ${url} получен неожиданный ответ для ${name}.`);
  }

  if (await ready()) return;
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  await once(child, "spawn");
  child.unref();
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    await delay(300);
    if (await ready()) return;
  }
  throw new Error(`Не удалось запустить ${name}. Проверьте доступность его портов.`);
}

async function startLocal() {
  const db = localUrl("DATABASE_URL", ["postgres:", "postgresql:"]);
  const smtp = localUrl("SMTP_URL", ["smtp:"]);
  const app = localUrl("APP_URL", ["http:"]);
  const pgData = join(state, "postgres18");
  if (process.platform !== "win32" || process.env.MY_MEDIC_STORAGE === "sqlite" || !existsSync(join(pgData, "PG_VERSION"))) {
    throw new Error("Команда рассчитана на настроенный PostgreSQL 18 в Windows / OSPanel. Первичная настройка описана в README.");
  }
  if (!existsSync(".next/BUILD_ID")) throw new Error("Сначала соберите кабинет командой npm run build.");

  const pgCtl = join(modules, "PostgreSQL-18", "bin", "pg_ctl.exe");
  const status = spawnSync(pgCtl, ["status", "-D", pgData], { windowsHide: true, stdio: "ignore" });
  if (status.error) throw status.error;
  if (status.status === 3) {
    execFileSync(pgCtl, ["start", "-D", pgData, "-l", join(state, "pg-server.log"),
      "-o", `-h ${host} -p ${db.port || 5432}`, "-w", "-t", "60"], { windowsHide: true, stdio: "inherit" });
  } else if (status.status !== 0) {
    throw new Error("Не удалось проверить состояние PostgreSQL. См. .my-medic/pg-server.log.");
  }
  const client = new Client({ connectionString: db.href, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT to_regclass('medic.cards') IS NOT NULL AS migrated");
    if (!rows[0].migrated) throw new Error("Примените миграции командой npm run db:migrate.");
  } finally {
    await client.end();
  }

  await ensureHttpService("Mailpit", `${mailUI}/api/v1/info`,
    async response => response.ok && typeof (await response.json()).Version === "string",
    join(modules, "Mailpit", "mailpit.exe"), ["--listen", `${host}:19025`, "--smtp", `${host}:${smtp.port || 587}`,
      "--database", join(state, "test-mail.db"), "--quiet"]);
  await nodemailer.createTransport(smtp.href).verify();

  await ensureHttpService("my.medic", app.origin,
    async response => response.ok && (await response.text()).includes("<title>my.medic"),
    process.execPath, [resolve("node_modules/next/dist/bin/next"), "start", "--hostname", host, "--port", app.port || "80"]);
  console.log(`Кабинет — ${app.origin}\nПисьма регистрации — ${mailUI}`);
}

startLocal().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
