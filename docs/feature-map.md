# Feature map

| Journey | What to check | Test data | Command |
| --- | --- | --- | --- |
| Set up Odin on Azure or AWS | Check the production settings, MySQL certificate checks, S3 configuration and job schedules. On the host, check readiness, register a workspace and download a scanned file. | The [Azure](cloud/azure.md) and [AWS](cloud/aws.md) examples use placeholders. The host checks need a controlled mailbox and a harmless 17 MiB file. | `node --test backend/test/cloud-setup.test.js` runs offline. Run section 6 of the chosen guide on the host. |
