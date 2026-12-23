# Appwrite setup

Exa Ranking Lab needs an Appwrite project for authentication and persisted
data. Type checking, lint, tests, and production builds do not need live
credentials; runtime workflows do.

## Create the project

1. Create an Appwrite project and a database in the Appwrite console
   (cloud: https://cloud.appwrite.io).
2. Copy the project ID, database ID, and endpoint into `.env.local`
   (see `.env.example`).
3. Create a server API key with database access and set it as
   `APPWRITE_API_KEY`. Never expose it with a `NEXT_PUBLIC_` prefix.

## Collections

Evaluation collections are created by the additive provisioner:

```bash
npm run provision:evaluation-schema -- --dry-run
npm run provision:evaluation-schema
npm run provision:algorithm-events-v2
```

Core collections have **no provisioning script yet**. They must already exist
in the database with these IDs (or set the matching variables in
`.env.local` to your IDs): `users`, `queries`, `snapshots`, `feedback`,
`analytics`, `notifications`, `api_usage`, `access_logs`, `settings`.

Because core collection attributes/permissions are not yet scripted, a fresh
empty Appwrite project cannot fully run the app today. Contributions that add
an additive core-collection provisioner (following
`scripts/provision-evaluation-schema.mjs`) are welcome; see
[CONTRIBUTING.md](../CONTRIBUTING.md).

## Exa key

There is no server Exa key. Each user adds their own Exa API key in Settings
after signing in.
