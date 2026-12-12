// Общая загрузка настроек для скриптов переноса Supabase.
// Ключи читаются из back-end/scripts/move-supabase/.env.move (файл в .gitignore, не коммитить!).
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env.move") });

export function requireEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    console.error(`❌ Не задана переменная ${name} (см. env.move.example)`);
    process.exit(1);
  }
  return value.trim();
}

/** Достаёт project ref из URL вида https://<ref>.supabase.co */
export function refFromUrl(url) {
  const m = /^https:\/\/([a-z0-9]+)\.supabase\.co\/?$/i.exec(url);
  if (!m) {
    console.error(`❌ Ожидался URL вида https://<ref>.supabase.co, получено: ${url}`);
    process.exit(1);
  }
  return m[1].toLowerCase();
}

/** Достаёт project ref из строки подключения (direct db.<ref>.supabase.co или pooler postgres.<ref>) */
export function refFromDbUrl(dbUrl) {
  const u = new URL(dbUrl);
  const direct = /^db\.([a-z0-9]+)\.supabase\.co$/i.exec(u.hostname);
  if (direct) return direct[1].toLowerCase();
  const pooler = /^postgres\.([a-z0-9]+)$/i.exec(decodeURIComponent(u.username));
  if (pooler) return pooler[1].toLowerCase();
  return null;
}

/**
 * Загружает и проверяет конфиг: старый и новый проект не должны совпадать,
 * а DATABASE_URL должны указывать на те же проекты, что и SUPABASE_URL.
 */
export function loadConfig() {
  const cfg = {
    oldUrl: requireEnv("OLD_SUPABASE_URL").replace(/\/$/, ""),
    oldKey: requireEnv("OLD_SUPABASE_SERVICE_KEY"),
    oldDb: requireEnv("OLD_DATABASE_URL"),
    newUrl: requireEnv("NEW_SUPABASE_URL").replace(/\/$/, ""),
    newKey: requireEnv("NEW_SUPABASE_SERVICE_KEY"),
    newDb: requireEnv("NEW_DATABASE_URL"),
  };
  cfg.oldRef = refFromUrl(cfg.oldUrl);
  cfg.newRef = refFromUrl(cfg.newUrl);

  if (cfg.oldRef === cfg.newRef) {
    console.error("❌ OLD и NEW указывают на один и тот же проект Supabase — остановка.");
    process.exit(1);
  }
  for (const [label, dbUrl, ref] of [
    ["OLD_DATABASE_URL", cfg.oldDb, cfg.oldRef],
    ["NEW_DATABASE_URL", cfg.newDb, cfg.newRef],
  ]) {
    const dbRef = refFromDbUrl(dbUrl);
    if (dbRef && dbRef !== ref) {
      console.error(`❌ ${label} указывает на проект ${dbRef}, а SUPABASE_URL — на ${ref}. Проверьте .env.move.`);
      process.exit(1);
    }
  }
  return cfg;
}

export function pgClient(connectionString) {
  return new pg.Client({ connectionString, ssl: { rejectUnauthorized: false } });
}
