# Kids-Ville Academy CBT

Kids-Ville CBT is an Electron desktop application backed by a cloud-hosted Express API and PostgreSQL. Installed computers are clients only: they do not start a local school server or store a second school database. All accounts, schedules, questions, answers, examination attempts, and results use the same cloud database over HTTPS.

## Architecture

- **Electron client:** Keeps the existing school-management and examination interface. The only client-side deployment setting is the public HTTPS API address; it contains no database credentials or signing keys.
- **Express API:** Enforces password authentication, database-backed sessions, role permissions, examination schedules and deadlines, answer persistence, and grading.
- **PostgreSQL:** Holds the authoritative shared school data. Versioned SQL migrations are applied by the API startup command.
- **Cloud hosting:** The included [Render Blueprint](./render.yaml) provisions the Docker API and a private managed PostgreSQL database. Render terminates public HTTPS; API-to-database connections use TLS. The Dockerfile can also be deployed to another compatible provider.

The application requires an internet connection to sign in and start examinations. During a temporary outage, the Electron client keeps unsent answers in an OS-encrypted local queue and retries them after connectivity returns. The server remains authoritative and rejects answers received after the examination deadline; this is not offline exam mode. The host workstation connects to the same cloud API as every other computer.

See the [deployment and operations guide](./DEVELOPMENT_AND_UPDATE_GUIDE.md) for Render provisioning, safe data migration, backup/restore drills, client installation, production acceptance checks, and publishing future updates.

## Cloud deployment

Configure these values as **server-side secrets/environment variables** in the cloud provider:

- `DATABASE_URL` — managed PostgreSQL connection string.
- `JWT_SECRET` — randomly generated secret with at least 32 characters.
- `NODE_ENV=production`.
- `PORT` — normally supplied by the cloud platform.

Deploy the Docker image and configure the provider's health check to `GET /health`. For a new empty database, create the first administrator with `npm run db:bootstrap-admin` using temporary `BOOTSTRAP_ADMIN_USERNAME` and `BOOTSTRAP_ADMIN_PASSWORD` secrets, then remove those bootstrap values.

Build the Windows installer with the public HTTPS API origin configured:

```powershell
$env:CLOUD_API_URL="https://your-cloud-api.example.com"
npm.cmd run build:win
```

If no API URL was embedded at build time, enter the cloud API URL under **Cloud server connection** on each installed computer. Local, private-network and non-HTTPS addresses are rejected.

## Migrate existing SQLite records

Back up the existing SQLite database while the old application is closed. Create and migrate a **new, empty** cloud PostgreSQL database, then import the selected SQLite database:

```powershell
npm.cmd run db:migrate
npm.cmd run db:import-sqlite -- --file "C:\path\to\kidsville-cbt.sqlite"
```

The importer preserves account IDs, password hashes, classes, subjects, assignments, academic sessions, student IDs, exams, questions, attempts, answers, results, and security events. It refuses to write into a non-empty PostgreSQL database and never modifies the SQLite source. Select the authoritative existing database before importing; separate SQLite databases from different computers are not automatically merged. Migrate once, then use the cloud database as the single source of truth.

The source-development database is `data/kidsville-cbt.sqlite`. An installed legacy Electron app normally stores its database under `%APPDATA%\kids-ville-cbt\kidsville-cbt.sqlite`.

Older student records may have generated password hashes that students never received. After importing, an administrator must set each affected student's password from the **Registered users** list before that student can sign in. Students sign in with their generated student ID and password; teachers and administrators use their username and password.
Imported staff password hashes are preserved. Change any default or previously shared administrator/teacher passwords immediately after cutover.

## Existing features

- Administrator, teacher, and student roles
- Classes, subjects, teacher assignments, and account management
- Generated student IDs and register export
- Examination creation and scheduling
- Question entry, bulk question preview/import, and answer keys
- Server-enforced exam deadlines, answer saving, submission, and grading
- Results, CSV export, and examination security-event reporting
- Electron update controls under the administrator's **Updates** navigation item

## Development

Requirements: Windows 10/11, Node.js 20 or newer, npm, and access to a PostgreSQL database.

```powershell
npm.cmd install
npm.cmd run db:migrate
npm.cmd run api
```

Set `DATABASE_URL` and `JWT_SECRET` in a local ignored `.env` file based on `.env.example`. The web UI is served by the API. To run the Electron client, configure its cloud API URL; it does not start the API itself.

Never commit `.env`, database connection strings, production JWT secrets, or cloud-provider credentials.
