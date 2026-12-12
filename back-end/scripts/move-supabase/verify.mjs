// Шаг 7: сверка старого и нового проекта (только чтение обоих).
// - число строк в каждой таблице public;
// - последовательности (чтобы новые id не конфликтовали);
// - число файлов в каждом бакете Storage;
// - остались ли в новой базе ссылки на старый проект.
//
// Запуск: node scripts/move-supabase/verify.mjs [--skip-storage]
import { createClient } from "@supabase/supabase-js";
import { loadConfig, pgClient } from "./_env.mjs";

const cfg = loadConfig();
const skipStorage = process.argv.includes("--skip-storage");

async function tableCounts(dbUrl) {
  const client = pgClient(dbUrl);
  await client.connect();
  try {
    const { rows: tables } = await client.query(`
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_schema_migrations' ORDER BY tablename`);
    const counts = new Map();
    for (const { tablename } of tables) {
      const { rows: [{ n }] } = await client.query(
        `SELECT count(*)::bigint AS n FROM public."${tablename.replace(/"/g, '""')}"`);
      counts.set(tablename, Number(n));
    }
    const { rows: seqs } = await client.query(`
      SELECT sequencename AS name, last_value FROM pg_sequences WHERE schemaname = 'public'`);
    const { rows: [version] } = await client.query("SHOW server_version");
    return { counts, seqs: new Map(seqs.map((s) => [s.name, s.last_value])), version: version.server_version };
  } finally {
    await client.end();
  }
}

console.log(`🔍 Сверка ${cfg.oldRef} (старый) ↔ ${cfg.newRef} (новый)\n`);
const [oldDb, newDb] = await Promise.all([tableCounts(cfg.oldDb), tableCounts(cfg.newDb)]);
console.log(`Postgres: старый ${oldDb.version}, новый ${newDb.version}`);

const rows = [];
let mismatches = 0;
for (const name of new Set([...oldDb.counts.keys(), ...newDb.counts.keys()])) {
  const o = oldDb.counts.get(name);
  const n = newDb.counts.get(name);
  const ok = o === n;
  if (!ok) mismatches++;
  rows.push({ table: name, old: o ?? "— нет таблицы", new: n ?? "— нет таблицы", ok: ok ? "✔" : "✘" });
}
console.log("\nТаблицы:");
console.table(rows);

const seqRows = [];
for (const [name, oldVal] of oldDb.seqs) {
  const newVal = newDb.seqs.get(name);
  if (oldVal !== null && (newVal === null || newVal === undefined || BigInt(newVal) < BigInt(oldVal))) {
    seqRows.push({ sequence: name, old: oldVal, new: newVal ?? "—" });
  }
}
if (seqRows.length) {
  mismatches += seqRows.length;
  console.log("⚠ Последовательности в новой базе отстают:");
  console.table(seqRows);
}

// Оставшиеся ссылки на старый проект (быстрый поиск по основным колонкам с картинками)
{
  const client = pgClient(cfg.newDb);
  await client.connect();
  try {
    const checks = [
      ["listing_photos", "url"], ["user_profiles", "avatar_url"], ["developers", "logo_url"],
      ["residential_complexes", "cover_photo"], ["complex_layouts", "image_url"], ["banners", "image_url"],
    ];
    const left = [];
    for (const [t, c] of checks) {
      try {
        const { rows: [{ n }] } = await client.query(
          `SELECT count(*)::int AS n FROM public."${t}" WHERE "${c}"::text LIKE $1`, [`%${cfg.oldRef}.supabase.co%`]);
        if (n > 0) left.push({ table: t, column: c, rows: n });
      } catch { /* колонки может не быть — пропускаем */ }
    }
    if (left.length) {
      mismatches++;
      console.log("⚠ В новой базе остались ссылки на старый проект (запустите rewrite-urls.mjs --apply):");
      console.table(left);
    } else {
      console.log("✔ Ссылок на старый проект в основных колонках нет.");
    }
  } finally {
    await client.end();
  }
}

if (!skipStorage) {
  const opts = { auth: { persistSession: false, autoRefreshToken: false } };
  const oldSb = createClient(cfg.oldUrl, cfg.oldKey, opts);
  const newSb = createClient(cfg.newUrl, cfg.newKey, opts);
  async function countFiles(sb, bucket, prefix = "") {
    let total = 0;
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await sb.storage.from(bucket).list(prefix, { limit: 1000, offset });
      if (error) return null;
      for (const item of data) {
        const p = prefix ? `${prefix}/${item.name}` : item.name;
        if (item.id === null) {
          const sub = await countFiles(sb, bucket, p);
          if (sub === null) return null;
          total += sub;
        } else if (item.name !== ".emptyFolderPlaceholder") total++;
      }
      if (data.length < 1000) break;
    }
    return total;
  }
  const { data: buckets } = await oldSb.storage.listBuckets();
  const storageRows = [];
  for (const b of buckets || []) {
    const [o, n] = await Promise.all([countFiles(oldSb, b.id), countFiles(newSb, b.id)]);
    if (o !== n) mismatches++;
    storageRows.push({ bucket: b.id, public: b.public, old: o, new: n ?? "— нет бакета", ok: o === n ? "✔" : "✘" });
  }
  console.log("\nStorage:");
  console.table(storageRows);
}

console.log(mismatches ? `\n⚠ Расхождений: ${mismatches}` : "\n✅ Всё совпадает.");
process.exit(mismatches ? 2 : 0);
