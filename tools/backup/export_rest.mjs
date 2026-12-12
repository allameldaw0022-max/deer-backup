// النسخة الاحتياطية الكاملة على دفعات (229): يسحب كل جدول public بمدى من الكتل، والحسابات بلا كلمات مرور،
// عبر REST بمفتاح الخدمة (لا يحتاج كلمة مرور القاعدة)، ويكتبها NDJSON مضغوطاً gzip. التشفير بعده في الـworkflow (gpg).
// السطر الأول: {"format":"deer-backup-2",...}، ثم {"t":"جدول","r":{صف}}، ثم {"u":{حساب}}، وآخرها {"end":{أعداد}}.
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node tools/backup/export_rest.mjs out.ndjson.gz
import { createWriteStream } from 'node:fs';
import { createGzip } from 'node:zlib';

export const BLOCKS = 256;

export function rpcClient(url, key, { fetchImpl = fetch, retries = 4, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const headers = { apikey: key, 'content-type': 'application/json', ...(key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` }) };
  return async (fn, args = {}) => {
    for (let i = 0; ; i++) {
      const r = await fetchImpl(`${url}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args) }).catch((e) => e);
      if (r instanceof Response && r.ok) return r.json();
      const why = r instanceof Response ? `${r.status} ${await r.text().catch(() => '')}` : String(r);
      // انتهاء مهلة الاستعلام (57014): الإعادة بنفس الحجم لا تنفع؛ المتصل يصغّر الدفعة (فشل 28 نوفمبر: جدول stores بشعاراته)
      if (why.includes('57014')) throw Object.assign(new Error(`${fn}: ${why.slice(0, 300)}`), { timeout: true });
      if (i >= retries || (r instanceof Response && r.status < 500 && r.status !== 429)) throw new Error(`${fn}: ${why.slice(0, 300)}`);
      await wait(1000 * 2 ** i);
    }
  };
}

/** دفعة من الكتل؛ إن انتهت مهلتها تُقسم نصفين حتى كتلة واحدة (جدول بصفوف ضخمة مثل شعارات المتاجر). */
async function chunk(rpc, write, t, from, n) {
  let rows;
  try {
    rows = await rpc('backup_chunk', { p_table: t, p_from: from, p_blocks: n });
  } catch (e) {
    if (!e.timeout || n <= 1) throw e;
    const half = Math.ceil(n / 2);
    return (await chunk(rpc, write, t, from, half)) + (await chunk(rpc, write, t, from + half, n - half));
  }
  for (const r of rows) write({ t, r });
  return rows.length;
}

/** يكتب النسخة بالأسطر عبر [write]، ويعيد الأعداد. */
export async function exportAll(rpc, write, now = new Date()) {
  write({ format: 'deer-backup-2', created_at: now.toISOString() });
  const tables = await rpc('backup_tables');
  const counts = {};
  for (const { t, blocks } of tables) {
    counts[t] = 0;
    for (let from = 0; from <= blocks; from += BLOCKS) {
      counts[t] += await chunk(rpc, write, t, from, BLOCKS);
    }
  }
  let users = 0;
  let after = null;
  for (;;) {
    const batch = await rpc('backup_auth_users', { p_after: after, p_limit: 5000 });
    for (const u of batch) write({ u });
    users += batch.length;
    if (batch.length < 5000) break;
    after = batch[batch.length - 1].id;
  }
  const rows = Object.values(counts).reduce((a, b) => a + b, 0);
  write({ end: { tables: tables.length, rows, users } });
  return { tables: tables.length, rows, users, counts };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = process.argv[2];
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!out || !url || !key) {
    console.error('SUPABASE_URL و SUPABASE_SERVICE_ROLE_KEY مطلوبان، ومسار الملف.');
    process.exit(1);
  }
  const gz = createGzip({ level: 9 });
  const done = new Promise((res, rej) => gz.pipe(createWriteStream(out)).on('finish', res).on('error', rej));
  const r = await exportAll(rpcClient(url, key), (o) => gz.write(JSON.stringify(o) + '\n'));
  gz.end();
  await done;
  console.log(JSON.stringify({ tables: r.tables, rows: r.rows, users: r.users }));
}
