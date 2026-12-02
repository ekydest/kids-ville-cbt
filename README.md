# Kids-Ville Academy CBT

A Windows desktop CBT starter application with a local Express API and SQLite database. It includes role-based login, basic school administration, exam creation, multiple-choice questions, student attempts, timed exams, automatic objective marking, result viewing and CSV export.

## Important scope note

This is a functional starter/MVP, not yet a fully production-hardened school CBT platform. It uses a local SQLite database and API on a designated host computer, with Electron clients able to connect to that shared API over HTTPS. It does **not** include cloud Supabase synchronization, signed offline exam packages, encrypted SQLite/SQLCipher, complete device enrollment, Windows Assigned Access provisioning, Excel `.xlsx` exports, essay marking, term enrollment workflows or a tested production kiosk lockdown.

Browser/Electron event restrictions are not a substitute for Windows kiosk policy. A managed Windows deployment is required for stronger OS-level lockdown. The app cannot prevent every system shortcut or guarantee that power loss will submit an exam.

## Requirements

- Windows 10 or Windows 11
- Node.js LTS (20 or newer recommended)
- npm
- Visual Studio Build Tools may be required to compile `better-sqlite3` if a prebuilt binary is unavailable.

## Setup in VS Code

1. Extract the ZIP file.
2. Open the extracted `kids-ville-cbt` folder in VS Code.
3. Open Terminal > New Terminal.
4. Run:

```powershell
npm install
```

5. Start the desktop application:

```powershell
npm start
```

The application opens in an Electron window and starts the local API at `http://localhost:4173`.

By default, the computer is configured as the data host. To use the same users and school records on other computers, set up the host and TLS proxy described in [DEVELOPMENT_AND_UPDATE_GUIDE.md](./DEVELOPMENT_AND_UPDATE_GUIDE.md). On each client, choose **School server connection** > **Connect to the school's host computer** and use `https://cbt.school.local`.

To run the API as a browser-based portal:

```powershell
npm run web
```

Then open `http://localhost:4173`.

## Initial Super Admin

On first run, the database is created automatically.

Default login:

- Username: `admin`
- Password: `ChangeMe123!`

Change this immediately before using real student data. Set `ADMIN_USERNAME`, `ADMIN_PASSWORD` and `JWT_SECRET` in your environment before the first database initialization. The default credentials are for local development only.

## Build Windows installer

Run:

```powershell
npm run dist
```

The installer will be created in the `release` folder, typically as:

`KidsVille_CBT_Setup.exe`

Test the installer on a separate Windows 10/11 computer before school deployment.

## Kiosk mode

The Electron app can be launched with `KIOSK_MODE=true` to use Electron's kiosk window mode. This is not equivalent to Windows Assigned Access and does not by itself lock down Windows. Configure Windows Assigned Access or an equivalent managed kiosk policy separately, using an IT administrator account and a dedicated standard student account.

## Database

SQLite database path in development:

`data/kidsville-cbt.sqlite`

In the installed desktop application, the database is stored under `%APPDATA%\kids-ville-cbt\kidsville-cbt.sqlite`.
Back up this file only when the application is closed, or use SQLite's backup mechanism. Do not manually edit production records.

For multi-computer use, only the host computer's database is authoritative. Client-mode applications use the host API and do not create or synchronize a second school database. Never share the SQLite file over a network drive.

## Current functionality

- Admin login
- Teacher and student account creation
- Class and subject creation
- Teacher-class-subject assignment
- Examination creation and scheduling
- Multiple-choice question entry
- Student exam start validation
- Server-side exam deadline enforcement
- Answer autosaving
- Objective grading
- Result listing
- CSV export
- Basic focus and restricted-shortcut event logging
- Bulk question preview and import with explicit answer-key selection
- Transaction-safe sequential student ID generation and CSV register export
- GitHub Releases updater for NSIS-installed Electron builds

## Automatic updates

Each distributed Windows installer is configured to check the public GitHub repository `ekydest/kids-ville-cbt`. Create that repository before publishing. To use a different repository, set `GH_OWNER` and `GH_REPO` in a local `.env` from `.env.example` or in PowerShell before building:

```powershell
$env:GH_OWNER="your-github-owner"
$env:GH_REPO="your-github-repository"
npm.cmd run build:win
```

For publishing, also set `GH_TOKEN` in the publishing environment and run:

```powershell
$env:GH_TOKEN="your-release-token"
npm.cmd run publish:update
```

Use a public GitHub repository so installed computers can download releases without embedding a secret token. Every release must contain the installer, `latest.yml`, and blockmap assets. Computers with older installers that were built without the updater need a one-time manual installation of a current NSIS installer; subsequent releases are checked automatically. See [DEVELOPMENT_AND_UPDATE_GUIDE.md](./DEVELOPMENT_AND_UPDATE_GUIDE.md) for client upgrade and troubleshooting instructions.

## Recommended next implementation milestones

1. Add password change and account recovery.
2. Add term-based student enrollment and bulk Excel import.
3. Add question-bank records independent of exams and immutable published exam snapshots.
4. Add `.xlsx` export using ExcelJS.
5. Add teacher-specific assignment filtering in all APIs.
6. Add essay and short-answer marking.
7. Add robust crash/power-loss attempt recovery and review workflows.
8. Add encrypted local storage and device enrollment.
9. Add signed offline exam packages and conflict-safe synchronization.
10. Add Supabase cloud authentication/API and Row Level Security.
11. Add Windows Assigned Access deployment documentation and real-device security testing.
12. Add automated tests, installer signing and update infrastructure.

## Security notice

Do not deploy this starter with default credentials, the development JWT secret, or real student data until security hardening and testing are completed. The local API is intended for a single computer / development pilot. For a school computer laboratory, design a proper central server or cloud API with TLS, per-user authorization, managed devices and an audited offline workflow.
