# Deployment

`docker-compose.yml` starts a dedicated PostgreSQL 17 database with `pgvector` (`sapiens-db`) and the API service (`sapiens-api`) without modifying pre-existing clusters. The API is exposed only on the interface configured in `SAPIENS_PUBLISH_HOST` (default `127.0.0.1`), while the database publishes no host ports.

## First Startup with Docker Compose

1. Copy the repository to the target deploy directory (excluding `.git`, `node_modules`, `.env`, and `secrets`).
2. Set bootstrap environment variables before running the initialization script:
   - `INFERENCE_BASE_URL` (e.g. `http://127.0.0.1:11434`) or `INFERENCE_HOST` + `INFERENCE_PORT`
   - `SAPIENS_PUBLISH_HOST` (optional; defaults to detected private IP or `127.0.0.1`)
   - `INFERENCE_MODEL` (optional; default configured in `src/config.ts`)
3. Run `./deploy/init-secrets.sh` once. The script is idempotent, generates random passwords in `secrets/` (mode `600`), and creates `.env` (mode `600`).
4. Validate configuration and start containers:

   ```sh
   docker compose config -q
   docker compose up -d --build
   ```

5. Check container status and health probes:

   ```sh
   docker compose ps
   curl -fsS http://<SAPIENS_PUBLISH_HOST>:8787/live
   curl -fsS http://<SAPIENS_PUBLISH_HOST>:8787/ready
   curl -fsS http://<SAPIENS_PUBLISH_HOST>:8787/openapi.json | head -c 200
   ```

6. If inference is configured, test `/v1/memories/extract` with a synthetic sentence and a test client token.

> [!CAUTION]
> Do not run `docker compose down -v`: it would delete the persistent PostgreSQL volume. To update the service, run `docker compose up -d --build`; SQL migrations are additive, forward-only, and serialized with an advisory lock.

If initial database role bootstrap fails, run `./deploy/bootstrap-app-database.sh` before restarting the API container.

## Encrypted Backups and Restore

The private OpenPGP recovery key stays exclusively on the owner's administrative workstation; the Sapiens host keeps only the public recipient in an isolated keyring (`SAPIENS_BACKUP_GPG_HOME`).

- `deploy/backup.sh` runs `pg_dump -Fc`, encrypts the dump with GPG before transfer, and sends it over a dedicated restricted SSH key to the receiver (`deploy/backup-receiver.sh`).
- `deploy/backup-cron.sh` schedules daily execution at `03:30 UTC` with retention of 14 daily and 8 weekly dumps.
- Protected `.env` configures `SAPIENS_DB_CONTAINER`, `SAPIENS_BACKUP_RECIPIENT`, `SAPIENS_BACKUP_TARGET`, `SAPIENS_BACKUP_HOST_KEY_ALIAS`, `SAPIENS_BACKUP_GPG_HOME`, `SAPIENS_BACKUP_IDENTITY_FILE`, and `SAPIENS_BACKUP_KNOWN_HOSTS_FILE`.
- On the receiver host, `~/.config/sapiens/backup-receiver.env` defines `SAPIENS_BACKUP_DEST`.

Before importing real personal data, run a full **restore drill**: decrypt a dump on the administrative workstation and restore it into an isolated temporary PostgreSQL container, verifying integrity of memories, sources, and audit records.

## Client Access

After deployment, generate a dedicated credential per client in the administrative environment:

```sh
npm run connector:create -- <client> <scope1,scope2,...>
```

The Bearer token is displayed once and only its SHA-256 hash is stored in the database. Always assign the minimal scope set required and never reuse tokens across clients.
