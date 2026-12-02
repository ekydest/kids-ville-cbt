# Kids-Ville CBT Cloud Deployment and Operations

## 1. Architecture

The Electron application is now a client, not a server. It loads the existing local UI and sends authenticated HTTPS requests to a public Express API. That API is the only service allowed to access the central PostgreSQL database.

```text
Electron installations ── HTTPS + bearer sessions ──> Express cloud API ── TLS ──> Managed PostgreSQL
```

The application no longer starts a local Express service, uses Caddy, or has a host/client LAN mode. Client configuration stores only the public API origin in that install's Electron user-data directory. `CLOUD_API_URL` is also a non-secret build-time option for preconfiguring installers. Database URLs and JWT signing keys are server-side secrets and are never packaged in Electron.

## 2. Provision and deploy on Render

The checked-in `render.yaml` is the production deployment definition. It creates a Docker web service and a separate paid Render Postgres instance in the same region. The database is private (`ipAllowList: []`), has storage autoscaling enabled, and is not exposed to student computers. Render supplies a public `onrender.com` hostname and managed HTTPS for the API. The service checks `GET /health`; it starts automatically and applies pending migrations before and during startup. Automatic deploys wait for the GitHub test workflow to pass.

Before the first Blueprint sync:

1. Create/sign in to a Render account and connect the GitHub repository containing this source.
2. Confirm there is no existing Render production database or service with the names `kids-ville-cbt-production-db` or `kids-ville-cbt-api`. The Blueprint must create new resources. If either name already exists, stop and inspect it; do not sync until you have a reviewed plan that protects its data.
3. If Oregon is not a suitable region, edit both `region` fields in `render.yaml` to the same nearby Render region before syncing. Select **New > Blueprint**, choose the repository and branch, and review the proposed resources and current plan pricing. The template uses a 1 CPU/2 GB API service and 0.5 CPU/1 GB PostgreSQL service with 5 GB autoscaling storage.
4. Approve the new resources. Wait for the database and API deploy to finish. Copy the HTTPS URL shown for `kids-ville-cbt-api`; do not use an internal service URL on client computers.
5. In Render, confirm the API is healthy and `/health` returns `{"status":"ok"}`. Render automatically provisions the service's HTTPS certificate.

The Blueprint generates `JWT_SECRET` in Render's secret environment and wires `DATABASE_URL` from the private database connection string. Neither secret is in source control or an Electron build. The Render internal PostgreSQL endpoint uses a self-signed TLS certificate; `PG_SSL_REJECT_UNAUTHORIZED=false` is set only for this private connection. PostgreSQL traffic remains TLS-encrypted and the database allowlist blocks public access. For other providers, keep `PG_SSL_REJECT_UNAUTHORIZED=true` and use a certificate chain the Node.js runtime can verify.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Managed PostgreSQL connection string; Render references the private internal URL. |
| `JWT_SECRET` | Random secret of at least 32 characters; Render generates it and stores it server-side. |
| `NODE_ENV` | Set to `production`. |
| `PORT` | Supplied automatically by Render. |
| `PG_POOL_MAX` | Maximum connections per API instance; the template sets `20`. |
| `PG_SSL_REJECT_UNAUTHORIZED` | Defaults to `true`; set to `false` only for Render's private internal DB endpoint with its self-signed TLS certificate. |

Do not add production credentials to `.env.example`, GitHub variables, or Electron build settings. Render paid Postgres continuously creates backups and supports point-in-time recovery; the available recovery window depends on the Render workspace plan. Use a paid Postgres plan for production. The API writes JSON startup/error logs to standard output; Render retains and surfaces these in the service logs. Configure Render email/notification alerts for failed deploys and service incidents, and monitor `/health` and database recovery status.

The `npm run db:bootstrap-admin` command creates one administrator only when no administrator exists. Open the Render API service's Shell and enter these commands; `read -s` hides the password while typing, and the secret is not part of shell history:

```sh
read -r -p "Admin username: " BOOTSTRAP_ADMIN_USERNAME
read -r -s -p "Admin password: " BOOTSTRAP_ADMIN_PASSWORD
printf '\n'
export BOOTSTRAP_ADMIN_USERNAME BOOTSTRAP_ADMIN_PASSWORD
npm run db:bootstrap-admin
unset BOOTSTRAP_ADMIN_USERNAME BOOTSTRAP_ADMIN_PASSWORD
```

Use a unique password of at least 12 characters. The command refuses to create another admin if one already exists.

For another Docker host, deploy `Dockerfile`, set the variables above in that host's secret manager, use a managed PostgreSQL service with TLS, and configure its health check to `GET /health`. Keep API and database in a private network/region when possible.

For local API development, create an ignored `.env` from `.env.example`, set `DATABASE_URL` and `JWT_SECRET`, then run:

```powershell
npm.cmd install
npm.cmd run db:migrate
npm.cmd run api
```

Local development may use a local PostgreSQL service, but installed clients must always be configured with the deployed public HTTPS API origin.

## 3. Migrate existing school records safely

Choose the SQLite database that contains the authoritative school records. Stop the old application and make a separate backup before migration. If different standalone computers have different SQLite databases, the importer does not guess how to merge conflicting accounts or results; reconcile those records separately and select one clean source database.

For source development, the default file is `data\kidsville-cbt.sqlite`. A packaged legacy Electron install normally stores it at `%APPDATA%\kids-ville-cbt\kidsville-cbt.sqlite`.

The Render Blueprint is for a **new, empty** database. Let the deployed API apply schema migrations before importing. If the destination already has any school records, stop: the importer is intentionally designed to refuse a populated target. For a database that already contains production data, do not re-run the importer or replace its `DATABASE_URL`; first create and verify a database backup, then plan a separate, reviewed migration.

To import an authoritative SQLite file into the new Render database, allow only the administrator workstation's current public IP temporarily in the database's external-access allowlist. Copy the external TLS connection string from Render's Connect panel into a process-local `DATABASE_URL` (do not save it in project files), then run:

```powershell
try {
    $env:DATABASE_URL = Read-Host "Paste the Render external PostgreSQL URL"
    npm.cmd run db:import-sqlite -- --file "C:\path\to\kidsville-cbt.sqlite"
    if ($LASTEXITCODE -ne 0) { throw "SQLite import failed." }
} finally {
    Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
}
```

Remove the temporary external IP allowlist entry immediately after the import. The API continues to use its private internal connection. Keep the original SQLite file and a separate backup unchanged until account, question, attempt, answer, and result counts have been compared.

The import command:

- Requires all expected tables in the source SQLite file and a migrated PostgreSQL schema.
- Refuses to run if any destination school-data table already contains records.
- Imports records in foreign-key order inside a single PostgreSQL transaction.
- Preserves primary keys, account password hashes, student ID sequences, examinations, attempts, answers, scores, and security events.
- Resets PostgreSQL identity sequences to the imported maximum IDs.
- Opens SQLite read-only and does not change or remove the source file.

The importer intentionally does not copy active login sessions. Everyone must sign in again after cutover. Old student records created by the previous app have random password hashes that students were not given; set a new password for each affected student using the administrator's **Set password** action. New student accounts now require an initial password when created.
Imported staff password hashes are preserved; change any default or previously shared administrator/teacher passwords immediately after cutover.

Do not run the importer a second time against a populated destination. Take a PostgreSQL backup before any subsequent data operations.

## 4. Configure and install Electron clients

Build an installer with the cloud API origin embedded:

```powershell
$env:CLOUD_API_URL="https://your-cloud-api.example.com"
npm.cmd run build:win
```

`CLOUD_API_URL` is public endpoint configuration, not a credential. If no URL is embedded, open **Client mode · cloud connection** at the login screen, enter the public HTTPS API origin, and save/restart. Repeat on each install. All clients authenticate against the same cloud API/database from any internet connection.

The Super Admin creates teachers and students in the existing account screen. Students receive a generated student ID and the initial password set by the administrator. Teacher accounts use their assigned username and password. Administrators can reset teacher/student passwords from the registered-users list.

The app requires a live internet connection for sign-in and to start an examination. Temporary interruptions during an active examination are handled by the encrypted response queue, but the cloud server still rejects answers received after the scheduled deadline; offline examination mode is not supported.

## 5. Authentication, sessions, and examinations

- Password hashes are generated with bcrypt; password values are never stored as plaintext.
- Staff sign in with username/password; students sign in with generated student ID/password.
- JWTs expire after 12 hours and have a matching database session row. Logout, account deactivation, and password reset revoke sessions.
- The API re-loads the active account and role for each authenticated request. Route authorization is enforced server-side.
- Login attempts are rate-limited per API instance. If horizontally scaling the API, use a shared rate-limit store or route requests consistently.
- Exam starts are validated against the server's schedule, class, duration, and existing attempts. PostgreSQL transactions and unique constraints prevent a student from creating duplicate attempts.
- Exam start/deadline validation and submission timestamps use PostgreSQL's clock; changing a client computer's clock cannot extend an examination.
- Answer writes use a unique attempt/question row, so retrying after an uncertain network response updates the same answer rather than duplicating it. Submissions are idempotent and can safely be retried.
- During a temporary outage, unacknowledged answer and submission operations are kept in an OS-encrypted Electron queue and replayed in order after reconnection. The connection indicator reports connection and pending/successful submission states.
- Submission and objective grading are performed by the API, not by the renderer.
- Set `PG_POOL_MAX` to fit the PostgreSQL provider's connection cap when choosing the number of API instances.

## 6. Database migrations and backups

SQL migrations live in `server/migrations/` and are recorded in `schema_migrations`. Render runs `npm run db:migrate` before deploying a new service version, and API startup checks/applies pending migrations while holding a PostgreSQL advisory lock. Current migrations are additive. Before shipping any migration that changes production schema, create a logical export or verify a recent point-in-time-recovery point; review migration SQL and use expand/contract changes rather than dropping/renaming data in place.

Render's paid Postgres service provides continuous point-in-time recovery and on-demand logical exports. Before the first exam, confirm the database's Recovery page shows backups/recovery availability. Run a restore drill into a **new disposable database**, validate it, and never test a restore by overwriting the live database. Keep a second copy of important exports in encrypted storage with access limited to school administrators.

For an additional manual logical backup from Windows, install PostgreSQL client tools, temporarily allow the trusted workstation IP if required, and set the Render external connection string in the current PowerShell session without saving it in project files:

```powershell
try {
    $env:DATABASE_URL = Read-Host "Paste the Render external PostgreSQL URL"
    $backupDirectory = Join-Path $env:USERPROFILE "Documents\KidsVilleBackups"
    New-Item -ItemType Directory -Force -Path $backupDirectory | Out-Null
    $backupPath = Join-Path $backupDirectory ("kidsville-{0}.dump" -f (Get-Date -Format "yyyyMMdd-HHmmss"))
    pg_dump --format=custom --no-owner --no-acl --file $backupPath $env:DATABASE_URL
    if ($LASTEXITCODE -ne 0) { throw "PostgreSQL backup failed." }
} finally {
    Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
}
```

Protect the resulting dump as sensitive student data. For a restore drill, use a **new empty test database** and run:

```powershell
try {
    $env:RESTORE_DATABASE_URL = Read-Host "Paste the empty test database URL"
    pg_restore --dbname $env:RESTORE_DATABASE_URL --no-owner --no-acl --single-transaction $backupPath
    if ($LASTEXITCODE -ne 0) { throw "PostgreSQL restore drill failed." }
} finally {
    Remove-Item Env:RESTORE_DATABASE_URL -ErrorAction SilentlyContinue
}
```

Never add `--clean` when restoring into any database that might contain production records. Remove any temporary IP allowlist rule after the backup or restore.

The legacy SQLite file is retained as a migration/backup source only. The cloud API has no SQLite runtime fallback and clients do not create local school databases.

## 7. Install the same Windows client on every computer

After deployment, set the API URL on each client once. You can produce one preconfigured installer for every computer:

```powershell
$env:CLOUD_API_URL="https://your-render-api.onrender.com"
npm.cmd run build:win
```

Install the same `release\KidsVille_CBT_Setup.exe` on the administrator workstation and all student/teacher computers. The app URL is public configuration, not a credential. If the installer was built without it, configure the same HTTPS API origin under **Client mode · cloud connection** on each computer. No machine is a host/server, and the school LAN is not required.

## 8. Publish future application updates

The Electron updater downloads public GitHub Releases from `ekydest/kids-ville-cbt`. The repository must remain public so installed computers can download release assets without embedding a token. The included `release.yml` workflow uses GitHub's short-lived workflow token; it does not need a personal token. Set a GitHub **repository variable** named `CLOUD_API_URL` to the production API origin. Never store database credentials or `JWT_SECRET` in GitHub, and never store a GitHub publishing token in Electron metadata.

For each application update:

1. Make and test changes; bump the `version` in `package.json` to a new version.
2. If a database schema change is needed, add a numbered SQL migration. Back up the production DB, inspect the migration for data loss, and let the API's migration runner apply it. Electron-only updates do not alter PostgreSQL data.
3. Merge to the deployment branch after the test workflow succeeds. Render deploys the API only after GitHub CI checks pass.
4. In GitHub, open **Actions > Publish Windows Release > Run workflow**. The workflow runs `npm test`, validates the public HTTPS API URL and newer version, confirms the live `/health` response, then builds and publishes the Windows installer and updater metadata.
5. Verify the GitHub Release contains `KidsVille_CBT_Setup.exe`, `latest.yml`, and the blockmap. Test update detection on a non-exam client before wider rollout.
6. Installed computers download the release over HTTPS and install it on quit/restart. Updates are deferred while an examination is active.

NSIS application updates replace program files; shared student accounts, schedules, questions, attempts, answers, and results remain in PostgreSQL and are not part of the installer. Keep the existing cloud API URL saved on each client. Older installs without the updater need a one-time manual installation.

## 9. Production acceptance checks

Do not treat deployment as accepted until all of these are verified against the public HTTPS address:

1. `GET https://<api-host>/health` returns HTTP 200 and `{"status":"ok"}`.
2. Create a test student from the Super Admin account on computer A; sign in using that student's ID/password from computer B over a separate internet connection, with no LAN/host server running.
3. From different computers, log in two test students, start simultaneously scheduled exams, save distinct answers, submit both, and confirm both results appear in the shared admin result screen.
4. During a controlled test, temporarily disconnect one client, confirm the pending state appears, restore internet, and verify queued answers/submission sync without duplicate attempts/results.
5. Confirm new API error log entries include an `X-Request-Id` but do not include passwords, bearer tokens, or request bodies.
6. Confirm the latest database backup/recovery point exists and complete a restore drill to a separate disposable database.
7. Publish a test release and confirm an installed test client detects and installs it without changing cloud records.

These are deployment acceptance steps, not results from this development environment. A real cross-computer test requires the Render resources to be deployed and authorized test accounts to exist.

```powershell
npm.cmd run publish:update
```

For GitHub Actions, set a repository variable named `CLOUD_API_URL` to the public API origin. The release workflow embeds this non-secret origin in new installers. Existing installs retain their saved API address when updated.

Increase `version` in `package.json` before each release. Older clients without the updater need a one-time manual installation of a current installer. Update checks and UI remain under the administrator's **Updates** navigation item. Updates are deferred while an examination is active.

The installer is unsigned unless a Windows code-signing certificate is configured. Windows may display an unknown-publisher warning.
