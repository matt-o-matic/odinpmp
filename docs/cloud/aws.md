# Run OdinPMP on AWS

Use one Ubuntu EC2 instance for Odin and Caddy, a private RDS for MySQL instance and a private S3 bucket.
Caddy serves the marketing site at `/` and the app at `/app/`. It forwards API requests to Node.
The browser transfers large files directly to S3 with signed URLs.

This is a single-server setup. An EC2 restart interrupts service. Keep the database and bucket independent of the instance.
For Azure, use the [Azure guide](azure.md).

## 1. Connect EC2 to RDS

1. Create a VPC with a public subnet and two private subnets in different Availability Zones.
   Route the public subnet through an internet gateway. Use the private subnets for the [RDS subnet group](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_VPC.WorkingWithRDSInstanceinaVPC.html).
2. Launch Ubuntu 24.04 LTS in the public subnet. Assign an Elastic IP and point `odin.example.com` at it.
   Replace this example name in DNS, Caddy, reCAPTCHA, the bucket rules and the application settings.
3. Allow inbound TCP 80 and 443 on the EC2 security group. Use Session Manager or a restricted management path.
   Keep 3001, 3002 and 3310 private. Node can listen on all interfaces.
4. Create RDS for MySQL 8 with public access disabled. Allow TCP 3306 only from the application security group.
   Enable backups and deletion protection. Keep the RDS endpoint name for certificate verification.
5. Set [`require_secure_transport=ON`](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/mysql-ssl-connections.require-ssl.html).
   Odin creates compliance triggers. With binary logging, set `log_bin_trust_function_creators=1` in a custom [DB parameter group](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Troubleshooting.html) for the migration.
   Check the effective values after applying the group.
6. Allow outbound DNS, HTTPS, database traffic and SMTP submission. Include the package registries, S3, reCAPTCHA and virus definition updates.

## 2. Give Odin access to a versioned bucket

Create a dedicated general purpose S3 bucket in the app Region. Keep Block Public Access on.
Enable versioning before startup. Odin checks it and writes objects with SSE-S3 (`AES256`).
Use a lifecycle rule to abort incomplete multipart uploads after two days. Uploads can resume for 24 hours.

Attach an [EC2 instance role](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/iam-roles-for-amazon-ec2.html).
Replace `example-odin-files` with the bucket name in both resources. The object path assumes `OBJECT_STORAGE_PREFIX=odin`.
Odin needs version deletion to purge rejected uploads. Restrict the [S3 permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html) to this bucket.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Resource": "arn:aws:s3:::example-odin-files",
      "Action": ["s3:GetBucketVersioning", "s3:ListBucket", "s3:ListBucketVersions"]
    },
    {
      "Effect": "Allow",
      "Resource": "arn:aws:s3:::example-odin-files/odin/*",
      "Action": [
        "s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion",
        "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"
      ]
    }
  ]
}
```

Leave AWS access keys and custom endpoints unset. The SDK uses the role.
If an operator needs immutable compliance exports, plan Object Lock, retention and regional policy separately.
A bucket-wide retention period can prevent Odin from purging infected versions.

Set the bucket's [CORS configuration](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ManageCorsUsing.html).
Use the exact HTTPS origin without `/app`. A bucket policy that requires a VPC endpoint for every request also blocks remote browsers.

```json
[
  {
    "AllowedOrigins": ["https://odin.example.com"],
    "AllowedMethods": ["GET", "HEAD", "PUT"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 600
  }
]
```

## 3. Prepare the host and outbound mail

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

Download the [RDS CA bundle for the Region](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html).
Install it as `/etc/odin/mysql-ca.pem`, readable by `odin` and the installer.

Verify the sender domain in [Amazon SES](https://docs.aws.amazon.com/ses/latest/dg/getting-started-sending.html).
In the sandbox, verify the first recipient too. Request production access before inviting other users.
Configure a [local Postfix relay](https://docs.aws.amazon.com/ses/latest/dg/postfix.html) with the Region's SES SMTP credentials.
Use port 587 with STARTTLS and certificate verification upstream. Bind the local listener to loopback only on port 25.
Keep SES credentials in the relay. The EC2 role handles file access separately.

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

Store the values in AWS Secrets Manager. Grant the release process read access to the required secrets.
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
DATABASE_URL=mysql://odin_app:<encoded-password>@odin.abcdefghij.us-east-1.rds.amazonaws.com:3306/odin?ssl=%7B%22rejectUnauthorized%22%3Atrue%2C%22verifyIdentity%22%3Atrue%7D
JWT_SECRET=<session-secret>
WEBHOOK_SIGNING_MASTER_SECRET=<webhook-secret>
CONNECTOR_CREDENTIAL_ENCRYPTION_KEY=<connector-key>
SEED_DEMO_USER=false
OBJECT_STORAGE_PROVIDER=s3
OBJECT_STORAGE_REGION=us-east-1
OBJECT_STORAGE_BUCKET=example-odin-files
OBJECT_STORAGE_PREFIX=odin
CLAMAV_ENABLED=true
CLAMAV_SOCKET_PATH=/run/clamav/clamd.ctl
RECAPTCHA_SITE_KEY=<site-key>
RECAPTCHA_SECRET_KEY=<captcha-secret>
SMTP_HOST=127.0.0.1
SMTP_PORT=25
SMTP_STARTTLS=false
MAIL_FROM_ADDRESS=odin@example.com
```

Use the RDS hostname and the bucket's actual Region. The encoded `ssl` value enables both certificate and hostname checks in mysql2.
The SMTP settings assume a relay on this VM. Use a relay that verifies its upstream connection.
The [mail worker](../../backend/src/jobs/process-mail-queue.js) sets `rejectUnauthorized: false` when `SMTP_STARTTLS=true`.

Create a second protected file, `/etc/odin/migrate.env`, owned by the installer with mode `0600`.
Use `odin_migrate` and its password in `DATABASE_URL`. Copy the other settings from the example.
The service account must have no access to this file.

## 5. Initialize the empty RDS database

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

Use CloudWatch to alert on instance failure, low disk space, database capacity and repeated job errors.
For an S3 `AccessDenied` at startup, check the attached role and `s3:GetBucketVersioning`.
If only the browser fails, check the bucket origin, the signed request's Region and any VPC-only policy.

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
