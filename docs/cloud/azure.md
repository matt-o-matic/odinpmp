# Run OdinPMP on Azure

Use an Ubuntu VM for Odin and Caddy, Azure Database for MySQL Flexible Server for data and Key Vault for secrets.
Caddy serves the marketing site at `/` and the app at `/app/`. It forwards API requests to Node.

**Choose file storage before you provision the VM.** Odin's [production configuration](../../backend/src/config/env.js) requires `s3`.
Its [storage client](../../backend/src/lib/files/file-storage.js) uses the S3 API and checks bucket versioning on startup.
An Azure Blob connection string or a Blob endpoint cannot satisfy that interface.

The example keeps files on Azure with a separate S3-compatible service. You can also use an existing compatible service.
Check where that service stores files and what it charges for transfers.
This setup has one application VM. A restart interrupts service. For EC2 and native S3, see the [AWS guide](aws.md).

## 1. Create the network and MySQL server

1. Create a resource group and virtual network in one region. Use separate subnets for the app, MySQL and storage.
2. Deploy Ubuntu 24.04 LTS on the app subnet. Assign a static public IP and point `odin.example.com` at it.
   Replace this name in DNS, Caddy, reCAPTCHA, storage rules and the application settings.
3. Allow inbound TCP 80 and 443 to the VM. Use Azure Bastion or a restricted management path.
   Restrict 3001, 3002 and 3310 at the host and network boundary. Node can listen on all interfaces.
4. Create Azure Database for MySQL Flexible Server with MySQL 8 and [private access through VNet integration](https://learn.microsoft.com/en-us/azure/mysql/flexible-server/concepts-networking-vnet).
   Delegate the database subnet to `Microsoft.DBforMySQL/flexibleServers`. Link the private DNS zone to the VM's VNet.
   From the VM, confirm the server's full `*.mysql.database.azure.com` name resolves to a private IP.
5. Allow the VM to reach MySQL on TCP 3306. Enable backups and keep `require_secure_transport=ON`.
   Odin creates compliance triggers. With binary logging, check [server parameters](https://learn.microsoft.com/en-us/azure/mysql/flexible-server/concepts-server-parameters) for `log_bin_trust_function_creators=ON` before migration.
6. Provide outbound access to DNS, HTTPS and SMTP submission. Include Key Vault, package registries, reCAPTCHA, virus definitions and the storage endpoint.

## 2. Provide the S3 API on Azure

One option is [MinIO AIStor on Linux](https://docs.min.io/aistor/installation/linux/install/).
Production use requires an active license. If you already operate compatible storage, start at the bucket step.

1. Follow the vendor's production installation procedure on dedicated storage nodes with persistent data disks.
   Configure [server-side encryption](https://docs.min.io/aistor/installation/linux/server-side-encryption/) with a supported key manager. Odin requests SSE-S3 (`AES256`).
2. Publish the **S3 API** at `https://files.example.com` with a trusted certificate. Keep the admin console private.
   Route HTTPS to the API port. Preserve the signed host, query string and path. Both the VM and browsers need access.
3. Create a private bucket. For AIStor, configure an authenticated `mc` alias called `store`, then [enable versioning](https://docs.min.io/aistor/reference/cli/mc-version/mc-version-enable/).

```bash
mc mb store/odin-files
mc version enable store/odin-files
mc version info store/odin-files
```

4. Create a dedicated application identity. Grant `s3:GetBucketVersioning`, `s3:ListBucket` and `s3:ListBucketVersions` on that bucket.
   On `odin/*`, grant `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:DeleteObjectVersion`, `s3:AbortMultipartUpload` and `s3:ListMultipartUploadParts`.
   Odin purges rejected files across versions. Avoid blanket retention that blocks that operation.
5. Configure CORS on the storage service for `https://odin.example.com` without `/app`.
   Allow `GET`, `HEAD`, `PUT` and request headers. Expose `ETag`. Check the browser's preflight response.
   Keep anonymous access off. Allow incomplete uploads to resume for at least 24 hours.
6. Save the application access key and secret in Key Vault. Use the service's signing region, such as `us-east-1`.
   This is a signing parameter. It does not select the Azure region where you placed the disks.

If clients and the server use different DNS names, set `OBJECT_STORAGE_ENDPOINT` to the internal HTTPS endpoint.
Set `OBJECT_STORAGE_PUBLIC_ENDPOINT` to the browser's HTTPS endpoint. For a single name, omit the public override.
The sample uses path-style URLs such as `https://files.example.com/odin-files/…`.

## 3. Prepare the VM and outbound mail

Install a current Node.js 22 patch with npm and [Caddy 2](https://caddyserver.com/docs/install) as a system service.
Use a system-wide Node installation at `/usr/bin/node`. Use LF line endings for the release.

Use Bash for the commands below. Run these commands once on a new host. The `odin` account runs the service. Use a separate release account to build Odin.

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git mysql-client cron clamav-daemon clamav-freshclam
sudo useradd --system --user-group --create-home --home-dir /var/lib/odin --shell /usr/sbin/nologin odin
sudo usermod -aG clamav odin
sudo install -d -m 0755 -o root -g root /etc/odin
sudo install -d -m 0750 -o odin -g odin /var/log/odin
sudo install -d -m 0755 -o "$USER" /srv/odin/releases
```

Wait for FreshClam to download definitions. In `/etc/clamav/clamd.conf`, use `LocalSocket /run/clamav/clamd.ctl`.
Match [the stream limit](https://docs.clamav.net/manual/Usage/ClamdProtocol.html) (`StreamMaxLength`) and `MaxFileSize` to the upload limit. Allow extra space in `MaxScanSize` for expanded archives.
For example, use `1024M`, `1024M` and `2048M` respectively for Odin's default 1 GiB limit.
Size memory for concurrent scans or reduce `FILE_UPLOAD_MAX_BYTES` and the scanner limits together.

```bash
sudo systemctl enable --now clamav-freshclam clamav-daemon cron
sudo systemctl restart clamav-daemon
sudo -u odin test -w /run/clamav/clamd.ctl
```

Install LibreOffice with `soffice` on the service's PATH for Office previews. Leave it out if you only need original files.

Download the current [Azure MySQL root certificates](https://learn.microsoft.com/en-us/azure/mysql/flexible-server/security-tls-root-certificate-rotation).
Combine the required roots in `/etc/odin/mysql-ca.pem`. Give `odin` and the installer read access.

For Azure Communication Services Email, verify a sender domain and connect it to the Communication Services resource.
Create [SMTP credentials](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/send-email-smtp/smtp-authentication).
Configure a local mail relay such as Postfix to authenticate to `smtp.azurecomm.net` on port 587.
Require STARTTLS and verify the upstream certificate. Bind the relay to loopback only on port 25.
Keep the upstream credentials in the relay.

Register `odin.example.com` for reCAPTCHA v3. Password registration needs both keys and a working mail queue.

As the release account, put a clean copy of the chosen commit in a new directory under `/srv/odin/releases/`.
Run the build and service commands from that release root. Keep secrets out of the build.
Leave `VITE_API_BASE_URL` and `PUBLIC_API_BASE_URL` unset so browsers use the same origin.
Review the marketing site's contact details and terms before you publish it.

```bash
npm run bootstrap
npm run build
test -s frontend/dist/index.html && test -s marketing/dist/index.html
node --test backend/test/cloud-setup.test.js
```

## 4. Configure the backend

Enable the VM's [managed identity](https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/tutorial-linux-managed-identities-vm-access) for Key Vault.
Grant read access only to the deployment secrets it needs. The S3 client uses separate credentials.
Render the following [backend settings](../../backend/src/config/env.js) to `/etc/odin/backend.env` during installation.
Odin reads a dotenv file. It does not fetch the values itself.
Set ownership to `root:odin` and mode `0640`. Replace every placeholder and example name.
Generate separate random values for the JWT, webhook and connector keys. Use at least 32 characters per key. Preserve them across releases.
Percent-encode the database password for the URL. Use an approved sender address.

```dotenv
NODE_ENV=production
PORT=3001
FRONTEND_APP_URL=https://odin.example.com/app
BACKEND_PUBLIC_URL=https://odin.example.com
DATABASE_URL=mysql://odin_app:<encoded-password>@odin-db.mysql.database.azure.com:3306/odin?ssl=%7B%22rejectUnauthorized%22%3Atrue%2C%22verifyIdentity%22%3Atrue%7D
JWT_SECRET=<session-secret>
WEBHOOK_SIGNING_MASTER_SECRET=<webhook-secret>
CONNECTOR_CREDENTIAL_ENCRYPTION_KEY=<connector-key>
SEED_DEMO_USER=false
OBJECT_STORAGE_PROVIDER=s3
OBJECT_STORAGE_REGION=us-east-1
OBJECT_STORAGE_BUCKET=odin-files
OBJECT_STORAGE_PREFIX=odin
OBJECT_STORAGE_ENDPOINT=https://files.example.com
OBJECT_STORAGE_FORCE_PATH_STYLE=true
AWS_ACCESS_KEY_ID=<storage-access-key>
AWS_SECRET_ACCESS_KEY=<storage-secret-key>
CLAMAV_ENABLED=true
CLAMAV_SOCKET_PATH=/run/clamav/clamd.ctl
RECAPTCHA_SITE_KEY=<site-key>
RECAPTCHA_SECRET_KEY=<captcha-secret>
SMTP_HOST=127.0.0.1
SMTP_PORT=25
SMTP_STARTTLS=false
MAIL_FROM_ADDRESS=odin@example.com
```

Use the Azure MySQL server's full DNS name. The encoded `ssl` value enables certificate and hostname checks in mysql2.
The SMTP settings assume a relay on this VM. Use a relay that verifies its upstream connection.
The [mail worker](../../backend/src/jobs/process-mail-queue.js) sets `rejectUnauthorized: false` when `SMTP_STARTTLS=true`.

Create a second protected file, `/etc/odin/migrate.env`, owned by the installer with mode `0600`.
Use `odin_migrate` and its password in `DATABASE_URL`. Copy the other settings from the example.
The service account must have no access to this file.

## 5. Initialize the empty Flexible Server database

Create two database users with distinct passwords. Limit both to the application network.
Use the database administrator to create the schema and grant privileges to those accounts.
The example assumes the users already exist with the host part `%`. Match the actual account names.

```sql
CREATE DATABASE odin CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON odin.* TO 'odin_migrate'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON odin.* TO 'odin_app'@'%';
```

Keep the migration account as the trigger definer. In Bash, set `DB_HOST` to the full hostname from `DATABASE_URL`.
Run the two MySQL commands in the same shell.

```bash
db=(mysql --host="${DB_HOST:?Set DB_HOST to your MySQL hostname}" --user=odin_migrate --password --ssl-mode=VERIFY_IDENTITY --ssl-ca=/etc/odin/mysql-ca.pem odin)
"${db[@]}" -e "SELECT DATABASE(), @@hostname, @@log_bin_trust_function_creators; SHOW TABLES;"
```

**Stop if you see any tables or the wrong target.** The [base schema](../../backend/db/base-schema.sql) contains `DROP TABLE` statements.
Import it once on a new database. Never use `db-reset` in production.

```bash
"${db[@]}" < backend/db/base-schema.sql
```

Apply the registered migrations as the installer. Use the same command on upgrades, without importing the base schema again.

```bash
NODE_EXTRA_CA_CERTS=/etc/odin/mysql-ca.pem DOTENV_CONFIG_PATH=/etc/odin/migrate.env \
  npm --prefix backend run job:bootstrap-schema
```

Expect `Schema bootstrap completed.` Run the migration again and confirm no new migrations apply.
Stop on a checksum mismatch. Compare the release with the source that initialized the database before proceeding.

## 6. Start Odin and verify the installation

These [service](odin.service), [cron](odin.cron) and [proxy](Caddyfile) examples assume a dedicated host.
Make the two `dist` trees readable by `caddy`. Let `odin` read the release without write access.
Check that `/srv/odin/current` does not exist on this first install.

```bash
sudo ln -sT "$PWD" /srv/odin/current
sudo install -m 0644 docs/cloud/odin.service /etc/systemd/system/odin.service
sudo systemctl daemon-reload
sudo systemctl enable --now odin
curl -fsS --retry 12 --retry-connrefused --retry-delay 2 http://127.0.0.1:3001/health/ready
```

Wait for HTTP 200 and `"ok":true`. A 503 means a dependency or worker is unavailable.
Inspect `sudo journalctl -u odin -n 80`. Check database access, migrations, the CA file and bucket versioning first.

Install the jobs on **one** host after the readiness check passes. The destination name under `/etc/cron.d` must omit the extension.
The mail queue runs every minute, review reminders every 15 minutes and session cleanup hourly.
Rotate the three logs under `/var/log/odin`. Check their last successful runs after installation.

Back up any existing Caddy configuration. In `sudoedit`, replace `odin.example.com` with your DNS name.
Reload Caddy only if validation succeeds.

```bash
sudo install -m 0644 docs/cloud/odin.cron /etc/cron.d/odin
sudo install -m 0644 docs/cloud/Caddyfile /etc/caddy/Caddyfile
sudoedit /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

[Caddy obtains a certificate](https://caddyserver.com/docs/automatic-https) after DNS and ports 80 and 443 work.
Keep private links and query strings out of access logs.

```bash
curl -fsS https://odin.example.com/api/health
curl -fsS https://odin.example.com/app/version.json
curl -fsS https://odin.example.com/api/auth/register/config
```

- Expect `odinpmp-backend`, a build ID and a nonempty `recaptchaSiteKey` respectively. The public health check only confirms reachability.
- Open `/app/register`. Use a monitored admin mailbox on a domain you control. Follow the emailed link and confirm workspace admin access.
- Create a project. Upload a harmless 17 MiB file to the File Vault. Wait for scanning to finish.
  Download the file and compare its SHA-256 with the original. A stuck scan warrants a socket and size-limit check.
- Refresh `/app/chat` directly. Check for the app, then confirm that `/health/ready` and `/metrics` return 404 through Caddy.

Use Azure Monitor to alert on VM availability, disk space, database capacity, storage health and job failures.
If MySQL times out, check private DNS and the subnet rules from the VM.
If uploads return `SignatureDoesNotMatch`, compare the signed hostname, path style and signing region with the storage service.

## Optional features and upgrades

- Configure [MCP](../mcp.md) with `MCP_PUBLIC_URL=https://odin.example.com/mcp` when needed.
  The proxy preserves `/mcp`, OAuth discovery, `/images/` and `/api/`, including live event streams.
- For review packages, use a separate HTTPS hostname and `REVIEW_PORT=3002`.
  Set `REVIEW_PUBLIC_URL` to that origin and `REVIEW_GRANT_SECRET` to another random secret of at least 32 characters.
  Proxy only that hostname to port 3002. Strip `Cookie` upstream and `Set-Cookie` downstream.
  Add the review origin to the app's `frame-src`. Never serve a package under `/app/`.
- Configure `SIGNING_SEAL_KEY` and `SIGNING_SEAL_KEY_ID` before accepting signature requests. Keep old keys for verification.
  See the [root README](../../README.md) for optional AI, OAuth and inbound mail settings.

Before upgrading, record the current release path. Back up MySQL, object versions and the matching secrets.
Test a restore in isolation with outbound mail disabled. Build in a new release directory.
Run the migration step before you switch the symlink. For an incompatible migration, pause traffic, jobs and workers first.

From the new release directory, switch the symlink and restart the service. Then repeat the health and file checks.

```bash
sudo ln -sT "$PWD" /srv/odin/next &&
  sudo mv -Tf /srv/odin/next /srv/odin/current &&
  sudo systemctl restart odin
```

If the schema remains compatible, roll back by restoring the previous symlink and restarting `odin`.
For a rollback across `0093_file_versions_and_links`, stop writes and follow [the file rollback procedure](../../tools/README.md) first.
For incompatible changes, restore a matched recovery point before reopening traffic.
