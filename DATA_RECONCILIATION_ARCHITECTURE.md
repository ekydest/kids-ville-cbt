# Kids-Ville CBT: unified data and question-bank preparation

## Status and safety boundary

This change prepares an additive PostgreSQL schema and a read-only reconciliation/staging importer. It does **not** run the new migration, connect to Neon, stage or import records, change the existing Render Blueprint, or alter any database.

The current `questions` table and the existing exam, attempt, answer, authentication, and results APIs remain in place. The new question bank is separate until a later, approved API cutover. Existing examination scoring remains single-answer and A–D.

## Question-bank model

Migration `003_question_bank_and_reconciliation.sql` adds:

| Table | Purpose |
| --- | --- |
| `question_bank` | Reusable exam-independent prompt, explanation, subject, difficulty, exam category, visibility, and explicit `single_choice` / `multiple_choice` type. |
| `question_options` | Four or five A–E choices, keyed by question and option letter. A question may be authored while hidden/draft; publishing requires four or five options. |
| `question_correct_options` | Correct option keys, constrained to existing options. Published single-choice questions require exactly one correct option; published multiple-choice questions require at least two. |
| `question_topics`, `question_topic_links` | Subject-linked topic hierarchy and many-to-many question/topic classification. |
| `question_media` | Question- or option-level media references, including legacy references and future storage metadata. No file migration is performed. |
| `exam_question_items` | Reusable question-to-exam links with exam-specific position and marks. |
| `exam_answers` | A future exam-answer format that can store zero or more A–E selections, enforces that the question belongs to the attempted exam, and rejects duplicate, nonexistent, or disallowed selections. |

Questions can remain hidden, be published, or be archived; `draft` is also available for authoring. Subjects, topics, source media references, and relationships may remain unresolved rather than being guessed. A question with multiple correct choices must be explicitly typed `multiple_choice`.

The additive model does not yet change the existing renderer or API. Before using it for live exams, a separately reviewed cutover must define the multiple-answer grading rule, update teacher authoring and student answer validation, and test old and new exam paths. Legacy answers including `E` remain in staging and can be represented in the new A–E model; the current A–D exam API is unchanged.

## Provenance and reconciliation

Every imported identity is source-qualified: `(source_key, source_table_name, original_record_id)`. Numeric IDs alone are never treated as globally unique.

The new staging tables preserve a source key, source kind, batch fingerprint, table name, original record ID, sanitized JSON record, record fingerprint, migration status, validation errors, and names of redacted fields. Passwords, password hashes, tokens, and other secret-like fields are omitted from staged JSON, including nested object fields and fields inside JSON-encoded text; the removed field paths are recorded, but values are not. No credentials are imported. Sources are opened read-only, and the importer does not change the SQLite files. Rows with unresolved declared foreign keys are staged with `migration_status = 'invalid'` and their validation errors; other rows begin as `pending`.

Explicit mapping tables cover users, classes, subjects, assignments, questions, topics, exams, and examination history. History rows can be reviewed against existing attempts/results, answers, or security events; source rows not represented by those canonical records remain preserved in staging. Mapping rows retain review status and notes. User mappings default to `credential_reset_required = true`; matching usernames or IDs only create review candidates and never merge accounts. Question-content matches are candidates for human review, not automatic deduplication.

The current CLI validates declared SQLite foreign keys. It deliberately does not infer undeclared legacy relationships from column names. A source-specific legacy adapter is still needed to validate/map the documented topic, subject, question-reference, novel, and exam-log relationships safely.

### Credential recovery for approved accounts

Legacy credentials are not staged. After a student or teacher mapping is manually approved, an existing administrator must issue a new password through the protected administrator password-reset workflow. That workflow stores a new bcrypt hash and revokes existing sessions. Do not reuse a source password, hash, or student credential. Legacy administrator accounts are not automatically recreated or reset; they must be reviewed and provisioned under an independently approved administrator-access procedure. The current system has no public email-based self-service reset flow, so no recovery link or message-delivery integration is introduced here.

## Importer workflow

The existing import command is now a dry-run by default:

```powershell
node scripts/import-sqlite-to-postgres.js `
  --source "development=C:\path\development.sqlite" `
  --source "installed=C:\path\installed.sqlite" `
  --source "legacy=C:\path\legacy.sqlite"
```

In PowerShell, quote the entire `key=path` value so paths with spaces remain one argument. The report contains source/table counts, read-only SQLite integrity results, unresolved declared references, possible cross-source ID collisions, duplicate-question candidates, and user/profile conflict counts. It does not print record contents, credentials, or account identifiers. The deterministic batch key makes an identical sanitized source snapshot idempotent.

Only after a separate approval to stage data, and after creating and verifying an isolated Neon branch, the operator may set:

- `RECONCILIATION_DATABASE_URL` — the isolated branch connection string, kept in a local secret manager or process environment.
- `RECONCILIATION_BRANCH_ID` — the isolated branch ID.
- `PRODUCTION_NEON_BRANCH_ID` — the production branch ID, which must differ from the staging branch ID.

Then add `--stage` to the same command. Staging writes only the `migration_*` tables in one transaction. Conflicting or repeated staged rows are not overwritten. Before beginning a transaction, the importer reads Neon’s server-reported `neon.branch_id` from the active connection and requires it to match `RECONCILIATION_BRANCH_ID` and differ from `PRODUCTION_NEON_BRANCH_ID`. It refuses missing branch identity, mismatched IDs, equal configured IDs, and a reconciliation URL equal to `DATABASE_URL` or `MIGRATION_DATABASE_URL`. This connection-level check is required; environment declarations alone do not establish the connected branch.

This command does not apply mappings or insert canonical users, questions, exams, attempts, or results. The schema includes `migration_batch_actions` for an eventual audited apply/rollback phase, but no canonical apply or rollback operation is implemented yet. That phase must require explicit reviewed mappings, run in a transaction, journal each action, and only create new canonical records or link to a reviewed existing record. Existing canonical rows must not be overwritten. Rollback of this prepared stage is non-destructive: mark its batch `rolled_back`; staged source evidence remains available for audit. Any later canonical rollback must be separately designed and tested against its action journal and current foreign-key dependencies.

An un-applied staging batch can be marked rolled back without deleting its records:

```powershell
node scripts/import-sqlite-to-postgres.js --rollback-batch 123
```

This requires the same isolated-branch environment settings and refuses batches already approved or completed. It is not a rollback mechanism for canonical imports.

## Safe future sequence

1. Stop writes to each SQLite source and make verified, separate backups. Keep the originals unchanged.
2. Create an isolated Neon branch from the intended baseline and verify the branch URL before any staging write.
3. Review the additive migration and apply it to the isolated branch only; test rollback/recovery on that branch.
4. Run dry-run reconciliation for all source databases. Review integrity results, collision counts, duplicate candidates, and unresolved relationships.
5. Stage sanitized records on the isolated branch. Review and approve mappings manually; reject or archive unresolved records rather than inventing relationships.
6. Create new accounts without legacy credentials and reset their passwords through the protected admin workflow.
7. Prepare and review a separate canonical import plan with before/after counts and rollback journal. Validate foreign keys, question-option correctness, attempt history, and result totals before requesting approval for production.
8. Back up production and use an explicitly approved maintenance/cutover window. Keep source backups until post-cutover reconciliation is signed off.

## Render configuration for a later Neon cutover

The current `render.yaml` still defines a Render-managed PostgreSQL database and binds the web service's `DATABASE_URL` to that resource. It also sets `PG_SSL_REJECT_UNAUTHORIZED` to `"false"`. This preparation deliberately leaves the Blueprint unchanged.

After confirming the live Render database's ownership, data, and backup/recovery state, a separately approved Neon cutover would require:

1. In `render.yaml`, replace the web service's `DATABASE_URL` `fromDatabase` reference with `sync: false`, and add `MIGRATION_DATABASE_URL` with `sync: false`. Then enter the Neon **pooled** `DATABASE_URL` and **direct/non-pooled** `MIGRATION_DATABASE_URL` in the Render service's secret environment-variable UI. The migration hostname must not contain `-pooler`. Do not put either value in source, the Electron app, or this guide.
2. Change the web service's `PG_SSL_REJECT_UNAUTHORIZED` value from `"false"` to `"true"` (or remove the override so the backend's secure default applies).
3. Keep `JWT_SECRET` backend-only and unchanged unless an intentional session invalidation/rotation is planned. Keep `preDeployCommand: npm run db:migrate`; migration execution requires a separately approved deployment.
4. Stop sourcing `DATABASE_URL` from `kids-ville-cbt-production-db` in the Blueprint. Keep the existing `databases:` resource declaration until the live Render database has been independently confirmed backed up and no longer needed; removing it from a later Blueprint sync can alter or deprovision that resource.
5. Verify `/health`, database connectivity, TLS, migrations, authentication, and a cross-computer test before directing clients to the backend.

No production connection URL, secret, API URL, or live resource status is assumed here.
