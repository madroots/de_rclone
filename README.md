# de_rclone

A robust, retro-styled GUI manager for **Rclone**, styled with the nostalgic CS 1.6 aesthetic, distributed as AppImage.

<img width="600" height="453" alt="36ec6d25-e185-4239-abfd-f187bb955959_removalai_preview" src="https://github.com/user-attachments/assets/eeffd72b-265c-4de5-b404-163d40e59d85" />


---

## Key Features

- **Manage your existing remotes**  
  App automatically detects your existing remotes by reading from `rclone.conf`. You can specify the path to conf yourself.

- **Parallel Latency Check**  
  Automatically checks availability and connection latency of all your remotes in parallel upon launch.

- **Remote management**  
  Add/Remove your rclone remotes, mount and unmount as you please and test connectivity directly from UI.

- **Secure & Plugin-Based**  
  Supports various Rclone providers (S3, SFTP, Webdav etc.) via a flexible plugin system. Plugin collection is growing.

- **Mount remote on startup**  
  Easily enable or disable auto-mount on startup (Cron integration) directly from the context menu. *(Note: For true headless auto-mounts on systems without an active desktop session, you must enable lingering for your user with `loginctl enable-linger`)*

- **Retro Aesthetics**  
  Nostalgic, fully themed UI based on the classic Counter-Strike 1.6 look.

- **Linux Native**  
  Optimized for Linux with AppImage distribution.

### Managing remotes

- Right-click a remote to **Edit**, **Delete**, or toggle auto-mount.
- Use the settings gear to select a custom `rclone.conf`.
- Deleting a remote first unmounts its managed mount, removes its empty mount
  directory, and removes matching auto-mount jobs. Other remotes and cron jobs
  are left unchanged. Remote data is not deleted.
- If unmounting or cron cleanup fails, the remote configuration is kept for
  retry. A failed cron cleanup can leave the remote already unmounted.
- If `crontab` is unavailable (not installed, or your user is not allowed to use
  it), listing, mounting and deletion keep working: the Cron column shows
  **Unknown**, enabling auto-mount reports why it cannot, and deleting a remote
  warns that any existing auto-mount jobs must be removed manually. Crontab is
  only ever changed after it was read successfully, and the result is read back
  to confirm it.
- Auto-mount lines written by de_rclone carry a `# de_rclone:v2` marker. A cron
  entry you wrote yourself that mounts the same remote is shown as **Manual**:
  de_rclone never edits it, will not add a second entry next to it, and
  **Disable auto-mount** leaves it alone. When you delete the remote, such
  entries are listed with unticked boxes; they are removed only if you tick them,
  and the result always names the ones that were kept.
- Mount state is read from the kernel's mount table, so a crashed rclone does not
  break the app. A remote can be **Yes**, **No**, **Stale**, **Foreign** or
  **Unknown**:
  - **Stale**: the rclone process died and left a dead mount. Select the remote
    and click **Recover** to release it. Mount and Delete are refused until then.
  - **Foreign**: something other than rclone is mounted at the remote's managed
    path. de_rclone never mounts, unmounts or deletes over it.
  - **Unknown**: the state could not be determined (the reason is shown); only
    that remote is affected.
- rclone itself reads and writes `rclone.conf`: de_rclone talks to a private
  `rclone rcd` on a unix socket in a directory only you can open, and never parses
  or writes the file on its own. rclone obscures passwords, keeps encryption, and
  saves atomically, so a crash leaves either the old or the new file. Passwords
  you type travel to rclone inside the request, never on a command line.
- Editing a remote changes only the fields you changed; settings the form does
  not show (OAuth tokens, `shell_type`, ...) are left exactly as they are. An
  empty password field keeps the stored password.
- Renaming a remote is refused while it is mounted or has an auto-mount entry
  (unmount it and disable auto-mount first). If any step of a rename fails, the
  original remote is kept exactly as it was.
- Before every change, a copy of the current config is kept beside it as
  `rclone.conf.de_rclone.bak` (readable only by you). If rclone cannot read the
  file as it is on disk (for example after a bad manual edit), nothing is changed.
- An encrypted `rclone.conf` is unlocked with its password for the current
  session; the password is never stored, and reaches rclone only through the
  environment of its processes. Auto-mount is not offered for encrypted configs,
  because nothing could enter the password at boot.
- After a change, a config of yours that other users can read is restricted to
  `0600`, and the app tells you. A config owned by someone else, or on a
  filesystem without permissions, keeps working; you get a warning instead.
- Only one operation can change a given remote (or the config, or the crontab) at
  a time. A conflicting request is refused immediately with a message saying what
  is in progress. Mount and unmount cannot be cancelled once started, so their
  dialogs show no Cancel button; a connection test can be cancelled and its
  `rclone` process is stopped. Quitting waits (up to 8 seconds) for work in
  progress.
- On first start, leftovers of the old `~/mnt` setup are listed with unticked
  boxes: only rclone mounts directly under `~/mnt` and legacy cron lines are
  offered, and only the items you tick are removed. Other mounts (sshfs, NFS,
  ...) are never listed.

### Health check

The **Health** button (also run at startup and on Refresh) lists anything that
needs attention. All checks only read; a check that fails shows as *unknown* with
the reason and never hides the others. Fixes act only on the items you tick.

| Finding | Offered fix |
| :--- | :--- |
| rclone missing or older than 1.61 (blocking) | Install instructions |
| `fusermount3`/`fusermount` missing (Mount is disabled) | Install fuse3 |
| Stale mount | Recover |
| Something else mounted at a managed path | None; it is never touched |
| Empty mount directory of a deleted remote | Remove (only empty ones) |
| Auto-mount entry of a deleted remote | Remove selected entries |
| Hand-written rclone mount entry for an unknown remote | None; shown only |
| crontab unavailable | Explanation |
| Config readable by other users | Restrict to `0600` (if it is yours) |
| Encrypted config (blocking) | Unlock |
| Leftovers of the old `~/mnt` setup | Per-item cleanup |
| An operation cut short by a crash or kill | Shown with the current state; an interrupted rename lets you keep either name |

A helper `rclone rcd` left behind by a crashed run is stopped at the next start.

---

## Quick Start

### Recommended: Gear Lever

**[Gear Lever](https://github.com/mijorus/gearlever)** is the recommended way to manage your AppImages.  
It seamlessly integrates them into your system menu and handles updates.

1. Download the latest `.AppImage` from the [Releases](https://github.com/madroots/de_rclone/releases) page.  
2. Drag & Drop `de_rclone` into Gear Lever and click **Install/run**.

#### Automatic Updates

To take advantage of an update mechanism of Gear Lever and update de_rclone automatically when a new version is released, fill in these details in Gear Lever:

| Field | Value |
| :--- | :--- |
| **Repo URL** | `https://github.com/madroots/de_rclone` |
| **Release File Name** | `de_rclone-*.AppImage` |

---
  
### Manual Execution without launcher
1.  Download the `.AppImage`.
2.  Make it executable:
    ```bash
    chmod +x de_rclone-*.AppImage
    ```
3.  Run it:
    ```bash
    ./de_rclone-*.AppImage
    ```
## Prerequisites
*   **Rclone 1.61 or newer**: de_rclone needs `rclone rcd` on a unix socket, which
    older versions lack. Some distributions ship older packages (Ubuntu 24.04 and
    Debian 12 have 1.60); install a current rclone from
    [rclone.org/install](https://rclone.org/install/) in that case.
*   **FUSE**: Required for mounting drives (usually pre-installed on most distros).
*   **crontab**: Optional. Needed only for auto-mount; everything else works without it.

## Development

Use Node.js 24 LTS, plus the runtime prerequisites above:

```bash
npm ci
npm run check
npm test
npm start
```

`npm test` runs the config tests against a real `rclone rcd` (rclone 1.61 or
newer must be on `PATH`; without it those tests are skipped). Every test runs in
its own temporary directory and refuses to write anywhere else. Further checks:

- `npm run test:fuse`: real FUSE mounts (needs `/dev/fuse`, `fuse3`, rclone).
- `npm run test:remotes`: starts a real server for every remote type in Docker
  (OpenSSH SFTP, vsftpd FTP, Apache WebDAV, Versity S3 gateway, Samba, Azurite;
  see `test/remotes/compose.yml`) and, for each, adds the remote with the same
  values the Add Remote form sends, runs the connection test and latency check,
  transfers a file, checks that a wrong password fails, renames and deletes it.
  With `DE_RCLONE_REAL_FUSE=1` it also mounts each remote and reads the file.
- `npm run mutation`: applies known-bad changes to the safety guards and fails if
  any of them goes unnoticed by the tests.

CI runs on every pull request: tests on the oldest supported (1.61.0) and a
current rclone, the mutation check, real FUSE mounts, every remote type against
a real server, the AppImage build,
CodeQL and dependency review (plus actionlint when workflows change).

Build an AppImage without publishing a release:

```bash
npm run dist -- --linux AppImage --publish never
```

The package includes runtime code, provider plugins, UI assets, and the license.
Tests, CSS backups, and previous build output are not bundled.

### Releases

Commit matching versions in `package.json` and `package-lock.json` before pushing
a `v<version>` tag. CI runs `scripts/release-gate.cjs` (`npm run release:gate`)
and fails before building when the tag is not `v<version>`, the two versions
differ, or a *published* release already exists for the tag (electron-builder
would skip the AppImage upload). A draft release for the tag, for example one
holding hand-written notes, is fine.

Tagged builds run in two jobs. The read-only `build` job checks syntax and runs
regression tests. The `publish` job, the only one with `contents: write`, uploads
the AppImage and `latest-linux.yml` to a draft release, verifies the draft holds
both assets, and only then publishes it, keeping non-empty draft notes or
generating notes from GitHub otherwise. To re-run a failed release, delete or
reset the release to a draft first, or use a new tag. Pull requests and ordinary
branch builds only build and upload an artifact; they never publish releases and
run without a write token.

Electron and electron-builder are pinned in the lockfile. Run `npm audit` when
updating them; the current toolchain still reports moderate transitive minimatch
advisories. Do not use `npm audit fix --force` to downgrade the builder.

---
## Credits
*   **Development**: [madroots](https://github.com/madroots)
*   **UI Framework**: [CS 1.6 CSS](https://github.com/ekmas/cs16.css) by ekmas
---
*Counter-Terrorists Win.*
