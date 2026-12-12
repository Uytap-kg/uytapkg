// Шаг 5: копирует все бакеты Supabase Storage из старого проекта в новый.
// - Создаёт в новом проекте недостающие бакеты с теми же настройками (public, лимит размера, MIME-типы).
// - Копирует файлы с теми же путями, contentType и cacheControl.
// - Повторный запуск докачивает только новые/изменившиеся файлы (сравнение по размеру),
//   поэтому его удобно запустить ещё раз при финальном переключении.
// Старый проект только читается.
//
// Запуск: node scripts/move-supabase/copy-storage.mjs [--bucket avatars] [--concurrency 8]
import { createClient } from "@supabase/supabase-js";
import { loadConfig } from "./_env.mjs";

const cfg = loadConfig();
const argValue = (name) => {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
};
const onlyBucket = argValue("--bucket");
const concurrency = Math.max(1, Number(argValue("--concurrency")) || 8);

const clientOpts = { auth: { persistSession: false, autoRefreshToken: false } };
const oldSb = createClient(cfg.oldUrl, cfg.oldKey, clientOpts);
const newSb = createClient(cfg.newUrl, cfg.newKey, clientOpts);

/** Рекурсивно возвращает все файлы бакета: Map<path, {size, mimetype, cacheControl}> */
async function listAll(sb, bucket, prefix = "", out = new Map()) {
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await sb.storage.from(bucket).list(prefix, {
      limit: PAGE,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    if (error) throw new Error(`list ${bucket}/${prefix}: ${error.message}`);
    for (const item of data) {
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) {
        // Папка
        await listAll(sb, bucket, fullPath, out);
      } else if (item.name !== ".emptyFolderPlaceholder") {
        out.set(fullPath, {
          size: item.metadata?.size ?? null,
          mimetype: item.metadata?.mimetype,
          cacheControl: item.metadata?.cacheControl,
        });
      }
    }
    if (data.length < PAGE) break;
  }
  return out;
}

async function ensureBucket(b) {
  const { data: existing } = await newSb.storage.getBucket(b.id);
  const opts = {
    public: b.public,
    fileSizeLimit: b.file_size_limit ?? undefined,
    allowedMimeTypes: b.allowed_mime_types ?? undefined,
  };
  if (existing) {
    if (existing.public !== b.public) {
      const { error } = await newSb.storage.updateBucket(b.id, opts);
      if (error) throw new Error(`updateBucket ${b.id}: ${error.message}`);
      console.log(`   ↻ бакет ${b.id}: обновлены настройки (public=${b.public})`);
    }
    return;
  }
  const { error } = await newSb.storage.createBucket(b.id, opts);
  if (error) throw new Error(`createBucket ${b.id}: ${error.message}`);
  console.log(`   ＋ создан бакет ${b.id} (public=${b.public})`);
}

function parseCacheControl(value) {
  const m = /max-age=(\d+)/.exec(value || "");
  return m ? m[1] : "3600";
}

async function copyFile(bucket, filePath, meta) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { data: blob, error: dlErr } = await oldSb.storage.from(bucket).download(filePath);
      if (dlErr) throw new Error(`download: ${dlErr.message}`);
      const buffer = Buffer.from(await blob.arrayBuffer());
      const { error: upErr } = await newSb.storage.from(bucket).upload(filePath, buffer, {
        contentType: meta.mimetype || blob.type || "application/octet-stream",
        cacheControl: parseCacheControl(meta.cacheControl),
        upsert: true,
      });
      if (upErr) throw new Error(`upload: ${upErr.message}`);
      return;
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

async function copyBucket(b) {
  console.log(`\n📦 Бакет ${b.id}`);
  await ensureBucket(b);
  const [src, dst] = await Promise.all([listAll(oldSb, b.id), listAll(newSb, b.id)]);
  const todo = [...src].filter(([p, meta]) => {
    const d = dst.get(p);
    return !d || (meta.size != null && d.size !== meta.size);
  });
  console.log(`   файлов в старом: ${src.size}, уже в новом: ${dst.size}, к копированию: ${todo.length}`);

  let done = 0;
  const failed = [];
  let idx = 0;
  async function worker() {
    while (idx < todo.length) {
      const [p, meta] = todo[idx++];
      try {
        await copyFile(b.id, p, meta);
      } catch (err) {
        failed.push({ path: p, error: err.message });
      }
      done++;
      if (done % 50 === 0 || done === todo.length) {
        process.stdout.write(`\r   скопировано ${done}/${todo.length}`);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (todo.length) process.stdout.write("\n");
  if (failed.length) {
    console.log(`   ⚠ ошибок: ${failed.length}`);
    for (const f of failed.slice(0, 20)) console.log(`     ${f.path}: ${f.error}`);
  }
  return { bucket: b.id, total: src.size, copied: todo.length - failed.length, failed: failed.length };
}

const { data: buckets, error } = await oldSb.storage.listBuckets();
if (error) {
  console.error("❌ Не удалось получить список бакетов старого проекта:", error.message);
  process.exit(1);
}
const selected = onlyBucket ? buckets.filter((b) => b.id === onlyBucket) : buckets;
console.log(`🚚 Storage: ${cfg.oldRef} → ${cfg.newRef}; бакеты: ${selected.map((b) => b.id).join(", ")}`);

const results = [];
for (const b of selected) results.push(await copyBucket(b));

console.log("\n=== Итог ===");
console.table(results);
if (results.some((r) => r.failed > 0)) {
  console.log("Есть ошибки — запустите скрипт ещё раз, он докачает только недостающее.");
  process.exit(2);
}
