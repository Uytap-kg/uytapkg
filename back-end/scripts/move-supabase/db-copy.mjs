// Шаги 2 и 4: выгрузка данных из старой базы и загрузка в новую через Docker (postgres:17),
// чтобы не ставить pg_dump/psql на Windows. Нужен запущенный Docker Desktop.
//
// Дамп содержит персональные данные пользователей, поэтому кладётся НЕ в репозиторий,
// а в %USERPROFILE%\uytap-supabase-move\data.sql. Удалите его после переезда.
//
// Запуск: node scripts/move-supabase/db-copy.mjs dump      — только чтение старой базы
//         node scripts/move-supabase/db-copy.mjs restore   — загрузка в НОВУЮ базу
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig, pgClient } from "./_env.mjs";

const cfg = loadConfig();
const mode = process.argv[2];
const IMAGE = "postgres:17-alpine";
const outDir = path.join(os.homedir(), "uytap-supabase-move");
const dumpFile = path.join(outDir, "data.sql");

function docker(args) {
  const res = spawnSync("docker", ["run", "--rm", "-v", `${outDir}:/out`, IMAGE, ...args], {
    stdio: "inherit",
  });
  if (res.error) {
    console.error("❌ Не удалось запустить docker — запущен ли Docker Desktop?", res.error.message);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`❌ Команда завершилась с кодом ${res.status}`);
    process.exit(res.status || 1);
  }
}

if (mode === "dump") {
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`📤 Выгружаю данные public из ${cfg.oldRef} в ${dumpFile} ...`);
  docker([
    "pg_dump", cfg.oldDb,
    "--data-only",
    "--schema=public",
    "--exclude-table=public._schema_migrations",
    "--no-owner",
    "--no-privileges",
    "-f", "/out/data.sql",
  ]);
  const size = (fs.statSync(dumpFile).size / 1024 / 1024).toFixed(1);
  console.log(`✅ Готово: ${dumpFile} (${size} МБ)`);
} else if (mode === "restore") {
  if (!fs.existsSync(dumpFile)) {
    console.error(`❌ Нет файла ${dumpFile} — сначала выполните dump.`);
    process.exit(1);
  }
  // Защита: в новой базе не должно быть пользователей (её надо очистить prepare-target.mjs)
  const client = pgClient(cfg.newDb);
  await client.connect();
  const { rows: [{ n }] } = await client.query("SELECT count(*)::int AS n FROM public.users");
  await client.end();
  if (n > 0) {
    console.error(`❌ В новой базе (${cfg.newRef}) уже ${n} пользователей. Сначала: node scripts/move-supabase/prepare-target.mjs`);
    process.exit(1);
  }
  console.log(`📥 Загружаю ${dumpFile} в ${cfg.newRef} (одной транзакцией, триггеры выключены) ...`);
  docker([
    "psql", cfg.newDb,
    "-v", "ON_ERROR_STOP=1",
    "--single-transaction",
    "-q",
    "-c", "SET session_replication_role = replica",
    "-f", "/out/data.sql",
  ]);
  console.log("✅ Данные загружены. Дальше: copy-storage.mjs и rewrite-urls.mjs.");
} else {
  console.log("Использование: node scripts/move-supabase/db-copy.mjs dump|restore");
  process.exit(1);
}
