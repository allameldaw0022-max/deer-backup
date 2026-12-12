# deer-backup

النسخة الاحتياطية اليومية لقاعدة «دير» (Actions ← «Database backup»، 3:17 صباحاً بتوقيت الخرطوم).

- لا توجد بيانات في الكود. النسخة مشفّرة (AES-256) في Artifacts لمدة 7 أيام، ولا تُفتح إلا بكلمة السر.
- الاسترجاع: Actions ← «Database backup» ← آخر تشغيل ناجح ← Artifacts ← نزّل `deer-db-YYYY-MM-DD`، ثم:
  - `gpg -d deer-db-YYYY-MM-DD.ndjson.gz.gpg > backup.ndjson.gz` (كلمة السر: BACKUP_PASSPHRASE)
  - `node tools/restore/backup_to_sql.mjs backup.ndjson.gz restore.sql`
  - طبّق migrations المستودع الرئيسي بالترتيب على القاعدة الجديدة، ثم `psql "<رابط القاعدة>" -f restore.sql`
