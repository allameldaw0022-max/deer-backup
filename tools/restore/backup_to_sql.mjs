// تحويل النسخة الاحتياطية إلى ملف SQL يُشغَّل على قاعدة جديدة. خطة التعافي: docs/disaster_recovery.md.
//
// النسخة اليومية: Actions ← «Database backup» ← آخر تشغيل ناجح ← Artifacts ← نزّل deer-db-….
//   gpg -d deer-db-YYYY-MM-DD.ndjson.gz.gpg > backup.ndjson.gz      (كلمة السر: BACKUP_PASSPHRASE)
//   node tools/restore/backup_to_sql.mjs backup.ndjson.gz restore.sql
// النسخة القديمة من KV (deer-backup-1، قبل 18 نوفمبر): DRIVE_ENC_KEY=... node tools/restore/backup_to_sql.mjs backup.bin restore.sql
// ثم على القاعدة الجديدة: طبّق كل supabase/migrations بالترتيب، ثم: psql "<رابط القاعدة>" -f restore.sql
//
// الناتج: حسابات auth.users (بلا كلمات مرور: كل تاجر يعيّن كلمة جديدة من «نسيت كلمة المرور» أو يدخل بـ Google)
// ثم بيانات كل جداول public. القيود والمشغّلات معطلة أثناء الإدخال (session_replication_role = replica) فالترتيب لا يهم
// ولا تُعاد حسابات المشغّلات. صف تكرر (تحرّك أثناء النسخ) يُتجاهل بـ on conflict do nothing.
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
// نسخة KV القديمة (deer-backup-1) تُفتح من المستودع الرئيسي فقط؛ هنا النسخة اليومية NDJSON.
const openBackup = async () => { throw new Error('legacy KV backup: use the main repository'); };

/** النسخة اليومية (deer-backup-2، أسطر NDJSON) إلى نفس شكل النسخة القديمة. يرفض نسخة ناقصة (بلا سطر النهاية). */
export function ndjsonToBackup(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  const head = JSON.parse(lines[0] ?? '{}');
  if (head.format !== 'deer-backup-2') throw new Error('صيغة غير معروفة: ' + head.format);
  const tables = {};
  const users = [];
  let end = null;
  for (const l of lines.slice(1)) {
    const o = JSON.parse(l);
    if (o.t) (tables[o.t] ??= []).push(o.r);
    else if (o.u) users.push(o.u);
    else if (o.end) end = o.end;
  }
  if (!end) throw new Error('النسخة ناقصة: لا يوجد سطر النهاية');
  return { format: 'deer-backup-1', created_at: head.created_at, tables, auth_users: users };
}

export function backupToSql(backup) {
  if (backup?.format !== 'deer-backup-1') throw new Error('صيغة غير معروفة: ' + backup?.format);
  const tag = `$d${randomBytes(6).toString('hex')}$`;
  const lit = (v) => {
    const s = JSON.stringify(v);
    if (s.includes(tag)) throw new Error('tag collision');
    return `${tag}${s}${tag}`;
  };
  const ident = (n) => {
    if (!/^[a-z_][a-z0-9_]*$/.test(n)) throw new Error('اسم جدول غير صالح: ' + n);
    return n;
  };
  const out = ['-- استرجاع نسخة دير: ' + backup.created_at, 'begin;', 'set local session_replication_role = replica;'];
  const users = (backup.auth_users ?? []).map((u) => ({
    id: u.id, email: u.email, created_at: u.created_at, raw_user_meta_data: u.meta ?? {},
  }));
  if (users.length) {
    out.push(`insert into auth.users (instance_id, id, aud, role, email, email_confirmed_at, created_at, updated_at, raw_user_meta_data, raw_app_meta_data)
select '00000000-0000-0000-0000-000000000000', u.id, 'authenticated', 'authenticated', u.email, now(), u.created_at, now(), u.raw_user_meta_data,
       '{"provider":"email","providers":["email"]}'::jsonb
  from jsonb_to_recordset(${lit(users)}::jsonb) as u(id uuid, email text, created_at timestamptz, raw_user_meta_data jsonb)
on conflict (id) do nothing;`);
  }
  const counts = {};
  for (const [t, rows] of Object.entries(backup.tables ?? {})) {
    counts[t] = rows.length;
    if (!rows.length) continue;
    const n = ident(t);
    out.push(`insert into public.${n} select * from jsonb_populate_recordset(null::public.${n}, ${lit(rows)}::jsonb) on conflict do nothing;`);
  }
  out.push('commit;');
  return { sql: out.join('\n\n') + '\n', counts, users: users.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [inFile, outFile] = process.argv.slice(2);
  if (!inFile || !outFile) {
    console.error('الاستعمال: node tools/restore/backup_to_sql.mjs backup.ndjson.gz restore.sql');
    process.exit(1);
  }
  const raw = readFileSync(inFile);
  let backup;
  if (inFile.endsWith('.bin')) {
    const key = process.env.DRIVE_ENC_KEY;
    if (!key) throw new Error('DRIVE_ENC_KEY مطلوب للنسخة القديمة');
    backup = JSON.parse(await openBackup(new Uint8Array(raw), key));
  } else {
    backup = ndjsonToBackup((inFile.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8'));
  }
  const { sql, counts, users } = backupToSql(backup);
  writeFileSync(outFile, sql);
  const rows = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(`نسخة ${backup.created_at}: ${users} حساب، ${Object.keys(counts).length} جدول، ${rows} صف ← ${outFile}`);
}
