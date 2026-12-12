// Шаг 6: в НОВОЙ базе заменяет адрес старого проекта (<old_ref>.supabase.co) на новый
// во всех текстовых/JSON/массивных колонках схемы public (фото объявлений, аватары, логотипы,
// баннеры, обложки ЖК, планировки и т.д. — колонки находятся автоматически).
//
// По умолчанию — «сухой прогон»: только показывает, сколько строк в каких колонках затронет.
// С флагом --apply выполняет замену в одной транзакции. Триггеры (updated_at, счётчики)
// при этом отключены через session_replication_role, чтобы не менять другие данные.
// Работает только с NEW_DATABASE_URL; старая база не меняется.
//
// Запуск: node scripts/move-supabase/rewrite-urls.mjs          (проверка)
//         node scripts/move-supabase/rewrite-urls.mjs --apply  (замена)
import { loadConfig, pgClient } from "./_env.mjs";

const cfg = loadConfig();
const apply = process.argv.includes("--apply");
const oldHost = `${cfg.oldRef}.supabase.co`;
const newHost = `${cfg.newRef}.supabase.co`;

const ident = (s) => `"${s.replace(/"/g, '""')}"`;

const client = pgClient(cfg.newDb);
await client.connect();
try {
  const { rows: columns } = await client.query(`
    SELECT c.relname AS table_name, a.attname AS column_name,
           t.typname AS type_name, format_type(a.atttypid, a.atttypmod) AS full_type
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
      AND t.typname IN ('text', 'varchar', 'bpchar', 'json', 'jsonb', '_text', '_varchar')
      AND c.relname <> '_schema_migrations'
    ORDER BY c.relname, a.attname`);

  const plans = [];
  for (const col of columns) {
    const tbl = `public.${ident(col.table_name)}`;
    const c = ident(col.column_name);
    const isArray = col.type_name.startsWith("_");
    const asText = isArray ? `array_to_string(${c}, ' ')` : `${c}::text`;
    const where = `strpos(${asText}, $1) > 0`;

    const { rows: [{ n }] } = await client.query(
      `SELECT count(*)::int AS n FROM ${tbl} WHERE ${where}`, [oldHost]);
    if (n === 0) continue;

    let setExpr;
    if (isArray) {
      setExpr = `(SELECT array_agg(replace(x, $1, $2) ORDER BY o) FROM unnest(${c}) WITH ORDINALITY AS u(x, o))::${col.full_type}`;
    } else if (col.type_name === "json" || col.type_name === "jsonb") {
      setExpr = `replace(${c}::text, $1, $2)::${col.type_name}`;
    } else {
      setExpr = `replace(${c}, $1, $2)`;
    }
    plans.push({ table: col.table_name, column: col.column_name, rows: n,
      sql: `UPDATE ${tbl} SET ${c} = ${setExpr} WHERE ${where}` });
  }

  console.log(`🔎 ${oldHost} → ${newHost} в базе ${cfg.newRef}`);
  if (!plans.length) {
    console.log("✅ Ссылок на старый проект не найдено.");
  } else {
    console.table(plans.map(({ table, column, rows }) => ({ table, column, rows })));
  }

  if (!apply) {
    if (plans.length) console.log("Это сухой прогон. Для замены запустите с --apply.");
  } else if (plans.length) {
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL session_replication_role = replica");
      for (const p of plans) {
        const res = await client.query(p.sql, [oldHost, newHost]);
        console.log(`   ✔ ${p.table}.${p.column}: ${res.rowCount}`);
      }
      await client.query("COMMIT");
      console.log("✅ Замена выполнена.");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
} finally {
  await client.end();
}
