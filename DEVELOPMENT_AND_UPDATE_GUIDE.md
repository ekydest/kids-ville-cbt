# Kids-Ville Academy CBT - Development and Update Guide

## 1. Development setup

Requirements:
- Windows 10 or 11
- Node.js 20 or newer
- npm
- Visual Studio Build Tools for native modules

From the project folder:

```powershell
npm.cmd install
npm.cmd run web
```

Open `http://localhost:4173`.

For the desktop application:

```powershell
npm.cmd start
```

## 2. Sharing accounts across computers

The old standalone setup kept a separate SQLite database on every PC. Creating a teacher or changing an administrator password on one PC could not change another PC's local database. Use one host computer and connect all other installs to that host; do not copy or open the SQLite database from a network share.

### Host computer

Use the existing computer that contains the correct users, classes and school records as the host. Its database remains under that Windows user's Electron `userData` folder. Choose **Host this computer** in **School server connection** and keep the CBT app running while clients are in use. The API listens only on `127.0.0.1:4173`; client traffic must pass through the HTTPS proxy below.

Configure local DNS or the `hosts` file on every PC so `cbt.school.local` resolves to the host computer's stable LAN IP.

Install Caddy on the host. The installer places `Caddyfile` under `resources` in the app installation folder. Run it using the actual installation path (the default is shown):

```powershell
caddy run --config "$env:ProgramFiles\Kids-Ville CBT\resources\Caddyfile"
```

The Caddy config terminates HTTPS using its internal CA and proxies to the host API on loopback. Allow TCP 443 through the host firewall for the school LAN; do not open port 4173 to the LAN.

Because `.school.local` is not a public DNS name, each client must trust the Caddy internal root certificate. On the host, locate Caddy's public root certificate (typically `%APPDATA%\Caddy\pki\authorities\local\root.crt`), copy **only `root.crt`** to each client, and install it into the Windows Trusted Root Certification Authorities store from an elevated terminal:

```powershell
certutil -addstore -f Root C:\path\to\root.crt
```

Do not copy or distribute Caddy's private CA key. Keep the host running and ensure `https://cbt.school.local` opens without certificate warnings before configuring clients.

### Client computers

Install the same current Kids-Ville CBT installer. At the login screen, open **School server connection**, select **Connect to the school's host computer**, keep the URL `https://cbt.school.local`, and save/restart. Repeat on each client. Those installs will authenticate against the host's users and access the same school database; their local databases are not used in client mode.

The connection mode is saved in each install's user-data folder and survives app updates. The original host database is not moved or overwritten. A computer with a separate set of records should not be made the host until its data has been deliberately backed up and migrated.

If a client cannot log in, first verify DNS resolution, host availability, Caddy, TCP 443 and certificate trust. Do not resolve TLS errors by disabling certificate verification.

## 3. Installed features

### Bulk question import

Teachers and administrators can open `BULK QUESTION IMPORT` on their dashboard, paste or load a `.txt`/`.csv` file, preview parsed questions, edit every prompt and option, select a correct answer, and import the set into an examination. Import is transaction-safe. Replacing existing questions requires confirmation.

Supported numbering and option styles include `1.`, `1)`, `1-`, `A.`, `A)`, `(a)`, and lower-case parenthesized options.

### Bulk student ID generator

Administrators can open `BULK STUDENT ID GENERATOR`, select an academic session and class, view totals and missing IDs, generate IDs, copy or export the register, and print it.

The format is:

`KVA-[CLASS-CODE]-[YEAR]-[SERIAL]`

Examples:

- `KVA-JSS1-2026-0001`
- `KVA-PRI2-2026-0001`

IDs are stored in both the student login username and `admission_no`. Existing IDs are never overwritten. Each class/year has a database-backed sequence.

New student registrations automatically receive the next ID. The database remains in SQLite and existing records are preserved.

### Automatic updates

The Electron main process uses `electron-updater`, NSIS, and GitHub Releases. Administrators can open the `Updates` item in the top navigation to see the current/latest version, progress, automatic-update controls, download, and install actions.

Updates only install after no examination is active.

## 4. GitHub Releases configuration

1. Create the public repository `https://github.com/ekydest/kids-ville-cbt`. Installed clients cannot safely contain credentials for private release downloads.
2. The build defaults to `ekydest/kids-ville-cbt`. If you choose a different repository, set `GH_OWNER` and `GH_REPO` in the ignored local `.env` file (copy `.env.example`) or set environment variables:

```powershell
$env:GH_OWNER="your-github-owner"
$env:GH_REPO="your-github-repository"
```

The configured repository is embedded into each installer by electron-builder. The release preflight rejects a missing, private, or inaccessible publishing repository.
3. Copy `.env.example` to `.env` and set `GH_TOKEN` locally, or set it in the publishing terminal. `.env` is ignored by Git and is not included in the installer:

```powershell
$env:GH_TOKEN="github_personal_access_token"
```

The token needs permission to create releases and upload assets for the repository.
4. For GitHub Actions, create a repository secret `GH_TOKEN`. The workflow targets `ekydest/kids-ville-cbt`.

Never commit `GH_TOKEN`, signing certificates, or private keys.

## 5. Build and publish commands

Build only:

```powershell
npm.cmd run build
npm.cmd run build:win
```

Build and publish to GitHub Releases:

```powershell
npm.cmd run publish:update
```

The output installer and update metadata are written to `release/`. electron-builder produces `latest.yml` and the NSIS blockmap for Windows updates.

Before publishing:

1. Test the application locally.
2. Increase `version` in `package.json` using semantic versioning.
3. Run `npm.cmd run build:win`.
4. Install and test the generated NSIS installer on a separate Windows computer.
5. Set `GH_TOKEN`.
6. Run `npm.cmd run publish:update`.

The publishing preflight rejects a release whose version is not greater than the latest GitHub release. The generated NSIS installer and `latest.yml`/blockmap assets are uploaded to the configured Releases repository.

The Windows build command disables executable resource editing to avoid a Windows symlink-privilege error from the electron-builder helper. No code-signing certificate is configured, so the installer remains unsigned; update package SHA-512 integrity metadata is still generated and verified.

### Existing client computers

Clients can update only if their installed build already contains `electron-updater` and the correct repository feed metadata. An older installer built before updater support cannot discover a new feed by itself. Distribute and install this corrected NSIS installer **once** on those computers; after that, they check the configured public GitHub Releases feed on startup and every 30 minutes. Updates download in the background and install on application exit, but installation is deferred while an examination is active.

Check `release/latest.yml` and the GitHub Release assets after publishing. Each release must contain the `.exe` installer, `latest.yml`, and the blockmap asset. Confirm one installed client can reach `https://github.com/<GH_OWNER>/<GH_REPO>/releases/latest`.

Never publish the same version twice.

## 6. Database backups and migration recovery

The application stores production data at:

`%APPDATA%\kids-ville-cbt\kidsville-cbt.sqlite`

The Electron main process also sets the data directory to Electron's `userData` directory. Existing databases are not replaced during application updates.

Before each migration, the database module creates a timestamped copy under `backups/` in the data directory. Stop the application before copying or restoring a backup manually.

Recovery:

1. Exit all application instances.
2. Copy the database back to `kidsville-cbt.sqlite`.
3. Start the application.
4. Verify users, classes, questions, attempts, and student IDs.

## 7. Update testing checklist

- Fresh NSIS installation
- Upgrade from `1.0.1` to `1.0.2`
- Upgrade with an active examination
- Offline startup and update check
- Internet reconnection update check
- Interrupted or invalid download
- Database preservation after update
- Multiple installed computers
- Automatic update enable/disable
- Manual check/download/install

Real Electron update testing requires two separately installed signed or unsigned Windows test builds. electron-updater may reject an invalid or incompletely published latest.yml package.

## 8. Modified source files

- `server/db.js` - schema migrations, sessions, ID sequences, backup support
- `server/index.js` - bulk parsing/import, session and student ID APIs
- `public/app.js` - bulk import, student ID, update dashboards
- `public/styles.css` - validation highlighting
- `electron/main.js` - secure electron-updater IPC and update events
- `electron/preload.js` - renderer update/examination bridge
- `package.json` - electron-updater and build/publish scripts
- `.env.example` - publishing environment names
- `DEVELOPMENT_AND_UPDATE_GUIDE.md` - operations guide
