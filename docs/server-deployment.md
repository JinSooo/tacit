English | [简体中文](zh/server-deployment.md)

# Self-host the Tacit server

An always-on server stores and organizes shared records while your main computer is off. To relay encrypted messages across networks without moving your library, [self-host Tacit Sync](../relay/README.md).

**Moving a shared library?** Follow the [handoff steps](#move-the-shared-hub-between-computers) first. The destination must be empty. Quick setup creates a new library.

## Start the server and connect a computer

Use [Docker Compose](https://docs.docker.com/compose/install/) on a Linux server or [Windows PC](#7-windows-with-docker-desktop) with `linux/amd64` or `linux/arm64` containers. Check that `docker compose up --help` lists `--wait` and `--wait-timeout`.

1. Enter the server’s private IPv4 address in [Quick setup](https://tacit.jinso.top/en/docs/server-deployment/#deploy). Check the time zone and shell, copy the command and run it **on the server**. Re-running the deployment command [recreates the containers](https://docs.docker.com/reference/cli/docker/compose/up/) and briefly interrupts service. It keeps the key and history volumes. For a NAS or panel with Compose support, download the Compose file, import it, start the project and run the invite command shown on the page.
2. Wait for an admin invite beginning with `tacit://pair?d=`. In Tacit on Mac or Windows, open **Settings › Devices › Use invite link**, paste it, check the server and confirm the switch. The link works once and expires in **5 minutes**. Keep it out of screenshots and messages. If it expires, [issue another invite](#4-pair-the-first-admin-device).
3. Add a test note, search for it and open it. Pair phones and other computers under **Settings › Devices**. If Sync is off or the invite lists only container addresses, [issue one on the server](#4-pair-the-first-admin-device) with the device’s role and a reachable address. For automatic summaries, configure an API model in **Settings › AI**. Recording, search and reading work without a model.

**What moves when you switch?** The computer imports its non-private original records, notes and related corrections into the server. The local database stays as a backup. Private history, other devices’ old records, original audio and previous summaries stay behind. See [connecting to a server](android-and-sync.md#connecting-a-computer-to-a-standalone-server).

Official Tacit Sync starts after the first successful pairing. To use your own sync service from the start, issue a replacement invite with `--relay` as in [section 4](#4-pair-the-first-admin-device) before pasting the link. You can change or turn off sync in device settings later.

## Start from the repository

With the source code available, use [hub/compose.yaml](../hub/compose.yaml) directly. In the repository root, replace the example address with an IP **assigned to the server** and use the time zone you want for your timeline.

```sh
ip=192.168.1.20
TACIT_BIND="$ip" TACIT_TZ=Asia/Shanghai docker compose -p tacit-server -f hub/compose.yaml up -d --force-recreate --wait --wait-timeout 120 &&
docker exec tacit-hub bun hub/src/cli.ts pair --role admin --address "http://$ip:47824"
```

Without `TACIT_BIND`, the port binds to `127.0.0.1` for a reverse proxy on the same host. Set `TACIT_PORT` to change the host port and update the invite address too. The repository example pins a release. Use `TACIT_VERSION` for a different published version. Set `TACIT_LANGUAGE` to `en` or `zh`. The website writes the page language, version, address, port and time zone directly into the generated file.

## Back up, restart and update

Compose runs `prepare` before starting `tacit-hub`. It creates the master key and initializes the encrypted key store only when both volumes are empty. If either volume is missing from an existing pair, setup stops. The `tacit-hub` container mounts the master key read-only and runs the device and summary services.

- **Back up the master key first.** Quick setup uses `tacit-server_key` and `tacit-server_history`. The prefix may differ if your panel changes the project name. Copy `/run/secrets/tacit/master.key` separately to an encrypted offline drive. Pick a new destination file readable only by you. Losing the key makes your records unrecoverable.
- **Back up the records.** Stop the service, back up the entire history volume including `secrets.enc` and `history.db`, then start it. Store this backup separately from the key. Keep both original volumes. Avoid `docker compose down -v` and volume cleanup.
- **Restart or upgrade.** Check status with `docker ps -a --filter name=tacit-hub`. Use `docker stop tacit-hub` and `docker start tacit-hub` to stop and start. Before upgrading, take a backup. Update the image version in the same project with the same address and volumes. If the hub has accepted no changes since the backup and has not been handed off, you can stop it and roll back using the previous image and its matching pre-upgrade volumes. Never open an upgraded database with older software.

**Keep older copies offline.** A matching key alone cannot tell you what was deleted after a snapshot. Replacing the live volumes can bring back deleted conversations and lose later changes. Use a [Tacit backup bundle](privacy-and-data.md#full-backup-bundles-and-command-line-restore) and check deletions against the original hub or the latest deletion record in the backup location. A raw Docker volume is not a backup bundle. If in doubt, keep the copy isolated and make a fresh backup on the original hub.

For example, on Linux copy the key to a mounted encrypted drive. Use your own destination path.

```sh
docker cp tacit-hub:/run/secrets/tacit/master.key /mnt/offline/tacit-master.key
```

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Image pull failed | Check Docker networking and DNS. If the registry is unreachable, [transfer the image](#transfer-the-image-offline) or [build from source](#2-get-the-image-and-start-the-container). |
| Port in use or address unavailable | Use an IP assigned to the host. Check port 47824 or enter `IP:another-port`. Identify any existing `tacit-hub` installation first. After freeing the port, re-run the deployment command. In a panel, recreate the containers and keep the volumes. |
| `prepare` failed or startup timed out | Check `docker logs tacit-server-prepare-1` and `docker logs tacit-hub`. For missing, unreadable or mismatched keys, restore the original key. Never generate a replacement. |
| Computer can’t connect | Check connectivity, firewall and invite address. From the computer visit `http://server-IP:port/v1/device/hello`. A 401 is expected before the first invite. Afterward look for JSON with a `hub_id`. The root path returns 404 by design. |
| `config_error` | The server supports API models only. Configure a model and key in **Settings › AI** to resume summaries. |

### Transfer the image offline

On a trusted computer with the same CPU architecture as the server and access to the registry, substitute the image version shown in Quick setup. Choose a new output file.

```sh
docker pull ghcr.io/jinsooo/tacit-hub:1.4.0
docker image save -o tacit-hub.tar ghcr.io/jinsooo/tacit-hub:1.4.0
```

Copy `tacit-hub.tar` to the server, run `docker image load -i tacit-hub.tar`, then use the same setup command. This transfers only the application image. Keep your data and master key in their original volumes.

## Manual Linux setup

Use these steps if you manage the host directories, key and network yourself. Skip them if you used Quick setup.

### 1. Create and back up the master key

For a **new installation only**, run this block as root to create both directories and a random 32-byte key. The container runs as `bun` with UID and GID 1000.

```bash
(
  set -euC
  umask 077
  mkdir /etc/tacit /srv/tacit-data
  chown root:1000 /etc/tacit
  chmod 0710 /etc/tacit
  openssl rand -hex 32 > /etc/tacit/master.key
  chown 1000:1000 /etc/tacit/master.key /srv/tacit-data
  chmod 0400 /etc/tacit/master.key
)
```

Keep the master key outside the data directory. The service never creates or replaces it. Back up `/etc/tacit/master.key` separately from `/srv/tacit-data`. Use the original key when restoring.

### 2. Get the image and start the container

Server images ship with Mac releases. This example pins 1.4.0. Check release notes before using another version.

```bash
image=ghcr.io/jinsooo/tacit-hub:1.4.0
docker pull "$image" && docker tag "$image" tacit-hub:local
```

Alternatively, run `docker build -f hub/Dockerfile -t tacit-hub:local .` in the repository root. Substitute your private IP and time zone below.

```bash
docker run -d --name tacit-hub --hostname tacit-hub --restart unless-stopped \
  -e TZ=Asia/Shanghai -p 192.168.1.20:47824:47824 \
  --mount type=bind,src=/srv/tacit-data,dst=/data \
  --mount type=bind,src=/etc/tacit/master.key,dst=/run/secrets/tacit_master_key,readonly \
  tacit-hub:local
```

### 3. Set the time zone

The timeline, daily limits and summaries use the selected time zone. Set `TZ` in the environment or use the `timezone` field of `/data/hub.json`, such as `{"timezone":"Asia/Shanghai"}`. The environment takes precedence. Tacit warns if both are unset and the process runs in UTC.

### 4. Pair the first Admin device

Use a reachable origin including scheme and port for `--address`. Without it the invite may contain only internal container addresses. A new invite replaces the previous unused one. Paired devices keep their access.

```sh
docker exec tacit-hub bun hub/src/cli.ts pair --role admin --address http://192.168.1.20:47824
```

For [self-hosted Tacit Sync](../relay/README.md), append `--relay https://sync.example.com` using your own HTTPS address. This configures sync for the whole device group. Viewer and collector invites use `--role view` and `--role collect` and expire in 10 minutes.

Run these maintenance commands on the server, replacing the placeholders in angle brackets.

```sh
docker exec tacit-hub bun hub/src/cli.ts devices list
docker exec tacit-hub bun hub/src/cli.ts devices set-role <device_id> <collect|view|admin> [--force]
docker exec tacit-hub bun hub/src/cli.ts devices remove <device_id> [--force]
```

### 5. Network access

Prefer LAN, Tailscale or WireGuard. Restrict the firewall to trusted devices. For an HTTPS reverse proxy on the same host, replace the port mapping in section 2 with `-p 127.0.0.1:47824:47824` before starting the container. Forward to `127.0.0.1:47824`, enable WebSockets and use the proxy’s HTTPS address in the invite. Keep the raw device port off the public internet.

In `RA_HUB_MODE=server`, only the encrypted device protocol is available at `/v1/device/hello`, `/v1/device` and `/v1/device/events`. Web and management endpoints are off by default. Reserve `--local-status-port` for temporary diagnostics on the container’s loopback interface. Never publish it.

## 6. Move an existing Mac database to the server

### Move the shared hub between computers

For a shared Mac, Windows or server hub, use the same version of Tacit with `hub-move` on both computers. Stop both apps, background services, automatic restarts and summarization jobs. Finish or cancel any pending partial deletion. Keep the old installation and its keys. The receiving computer needs an **empty** data directory and its own working secret storage. A Mac keychain containing a different database key will block this move. Never clear it to make room.

Run one command at a time from the repository root on the indicated computer. Replace `OLD` and `NEW` with the respective data directories. Use fresh paths for `BUNDLE` and `KEY` in separate private locations outside both data directories. The bundle contains the encrypted library **including private records**. Anyone with both files can access it. Transfer the key separately and restrict access to the current user. For a server, also provide its own permanent `RA_MASTER_KEY_FILE`.

On a new Linux receiver, follow section 1 only. Keep the service stopped. Run `stage` and `activate` as the same user as the container (UID and GID 1000), with `RA_MASTER_KEY_FILE=/etc/tacit/master.key` and `NEW` set to `/srv/tacit-data`. Verify this user can read the key and bundle and write to the destination before releasing the original hub.

```sh
bun hub/src/cli.ts hub-move prepare  --data-dir OLD --bundle BUNDLE --key-file KEY
bun hub/src/cli.ts hub-move stage    --data-dir NEW --bundle BUNDLE --key-file KEY
bun hub/src/cli.ts hub-move release  --data-dir OLD --bundle BUNDLE --key-file KEY
bun hub/src/cli.ts hub-move activate --data-dir NEW --bundle BUNDLE --key-file KEY
```

1. On the old computer, `prepare` creates and verifies a backup, generates the transfer key and locks the old writer. Copy the complete bundle to the receiver and transfer the key separately.
2. On the receiver, `stage` verifies the backup and prepares a closed database. Compare the record count. Copy only `ready.json` from the receiver’s bundle back into the original bundle.
3. On the old computer, `release` permanently retires the old writer. Copy `released.json` back to the receiver’s bundle. Keep the staged directory intact.
4. On the receiver, `activate` installs the verified database. Start this hub only. Check the time zone, update device addresses if needed, verify search, deletions and permissions, and configure models again. Remote device registrations carry over. Local tool credentials, unused invitations, model keys and recordings stay behind.

Use `bun hub/src/cli.ts hub-move status --data-dir OLD` or substitute `NEW`. While the old phase is `prepared`, `bun hub/src/cli.ts hub-move cancel --data-dir OLD --bundle BUNDLE` unlocks the original hub and invalidates the pending handoff. After `released`, retry the interrupted step with the same bundle, key and staged receiver. Never delete a lock, start an older build on the retired data or clone the staged directory. The protocol relies on both installations respecting the lock.

### Restore a database separately

Use this procedure only for the **current standalone database** on the old Mac. It transfers neither the shared hub identity nor the keys used to verify deleted conversation segments. If you ever deleted a segment or are unsure, [hand off the hub](#move-the-shared-hub-between-computers) from the original computer. [Keep older backups offline](#back-up-restart-and-update). Stop if any command fails.

To keep all existing records and summaries, perform these steps in order.

1. Export the database key on the old Mac. Keep the 64-character hexadecimal `db-key` value from the output private.

   ```bash
   bun hub/src/cli.ts keys export
   ```

2. Quit Tacit on the old Mac or stop the Background service. Check that no `hub` or `distill` process is using `history.db` before copying it.
3. Copy `~/Library/Application Support/tacit/history.db` from the old Mac to `/srv/tacit-data/history.db` on the server. Set permissions to `0600` and ownership to `1000:1000`. If you use API models on the Mac, you can also copy `models.json` as long as all providers are `anthropic` or `openai-compatible`.

   Alternatively, create a fresh bundle in **Settings › Data & Maintenance › Database backup and verification › Database backup** just before stopping the old Mac service. Use it only if nothing changed afterward. Copy the bundle and the latest `tacit-cut-ledger.json`, if present beside it, into a dedicated directory on the server. Mount this **parent directory** read-only. Replace both the directory and bundle names below. UID 1000 needs read access to the backup and write access to the empty destination. At the prompt, enter the key from step 1.

   ```bash
   (
     set -eo pipefail
     read -rs -p 'Old Mac database key: ' tacit_db_key
     printf '\n'
     printf '%s' "$tacit_db_key" | docker run --rm -i \
       -v "/absolute/path/to/backup-parent:/backups:ro" -v /srv/tacit-data:/data \
       tacit-hub:local bun hub/src/cli.ts backup restore \
       --bundle "/backups/tacit-backup-example" --data-dir /data --format database --key-stdin
   )
   ```

   Restore checks the encrypted database before writing. If you see a warning about unverified deletions, keep the copy offline and use the original hub for handoff. Otherwise continue with step 4. Original audio stays on the recording device.

4. Import the original database key into the server's `secrets.enc`. In Bash, paste the exported key at the hidden prompt. The import reads it from stdin.

   ```bash
   (
     set -eo pipefail
     read -rs -p 'Database key: ' tacit_db_key
     printf '\n'
     printf '%s' "$tacit_db_key" | \
       docker run --rm -i \
         -v /srv/tacit-data:/data \
         -v /etc/tacit/master.key:/run/secrets/tacit_master_key:ro \
         tacit-hub:local \
         bun hub/src/cli.ts keys import-db-key
   )
   ```

   The command opens `/data/history.db` read-only to verify the key before writing `/data/secrets.enc`.
5. Start the container as in [section 2](#2-get-the-image-and-start-the-container), then pair an Admin Mac as in [section 4](#4-pair-the-first-admin-device).
6. Configure `anthropic` or `openai-compatible` in `/data/models.json` and set the corresponding model API key. The server resumes summaries once the configuration is ready.
7. Check that the migrated data is intact, then disable launch at login for the old local Background service.

## 7. Windows with Docker Desktop

On Windows 10 or 11 use Linux containers with Docker Desktop’s WSL 2 backend. Select **PowerShell** in Quick setup and run the command. Alternatively, open PowerShell in the download folder. Substitute the actual name of the most recent download, including any number added by the browser. After startup, [generate an invite](#4-pair-the-first-admin-device).

```powershell
docker compose -p tacit-server -f '.\tacit-server.yaml' up -d --force-recreate --wait --wait-timeout 120
```

- Keep both Docker volumes. Windows directory mounts can expose overly broad key permissions and cause problems with SQLite. Older manual installs use `tacit-key` and `tacit-data`, which are separate from the new project. Keep the original container and volumes. Never regenerate that key.
- Start Docker Desktop after Windows sign-in and enable startup at sign-in. Signing out or relying on an SSH session alone can interrupt the service.
- Restrict Windows Firewall access to trusted networks. If Tacit desktop runs on the same computer, choose another host port for the container. To connect a Windows desktop app, see the [Windows pairing guide](windows.md).
