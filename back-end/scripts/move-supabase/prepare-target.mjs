// Шаг 3: очищает таблицы public в НОВОЙ базе после миграций (миграции вставляют сиды —
// тарифы, настройки и т.п., — которые иначе конфликтуют с данными из дампа).
// _schema_migrations не трогается.
//
// Защита от ошибки «очистил прод»: работает только с NEW_DATABASE_URL, отказывается,
// если NEW == OLD или если в новой базе уже есть пользователи (без флага --force).
//
// Запуск: node scripts/move-supabase/prepare-target.mjs
import { loadConfig, pgClient } from "./_env.mjs";

const cfg = loadConfig();
const force = process.argv.includes("--force");

const client = pgClient(cfg.newDb);
await client.connect();
try {
  const { rows: tables } = await client.query(`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_schema_migrations'
    ORDER BY tablename`);

  if (!tables.some((t) => t.tablename === "users")) {
    console.error("❌ В новой базе нет таблицы public.users — сначала прогоните миграции (npm run migrate).");
    process.exit(1);
  }

  const { rows: [{ n }] } = await client.query("SELECT count(*)::int AS n FROM public.users");
  if (n > 0 && !force) {
    console.error(`❌ В новой базе (${cfg.newRef}) уже ${n} пользователей. Если это точно новая база и вы перезаливаете данные повторно — запустите с --force.`);
    process.exit(1);
  }

  console.log(`🧹 Очищаю ${tables.length} таблиц в проекте ${cfg.newRef}:`);
  console.log("   " + tables.map((t) => t.tablename).join(", "));
  const list = tables.map((t) => `public."${t.tablename.replace(/"/g, '""')}"`).join(", ");
  await client.query(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  console.log("✅ Готово. Теперь можно заливать данные (шаг 4).");
} finally {
  await client.end();
}
