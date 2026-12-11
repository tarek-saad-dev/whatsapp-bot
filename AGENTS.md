# Repository instructions

## DRVO central infrastructure reference

- Authorized operators consult the private `tarek-saad-dev/drvo-infrastructure` repository, its `AGENTS.md`, `DATABASE_ACCESS.md` and `projects/registry.json` for verified project mapping and approved operations. Stop if access or mapping is missing.
- Owner policy: routine task-scoped review, merge and deployment are authorized without separate human approval when technical gates pass. Follow the current central `AGENTS.md`; older human-only routine merge/deploy rules are superseded. Preserve migration, data safety, review, rollback and credential boundaries. Never give untrusted jobs production credentials.
- Do not copy passwords, connection strings, host credentials, private registry contents or production data into this repository, issues or logs. Use approved private operations and bounded project-scoped diagnostics; prefer read-only database grants. Require explicit approval and verified recovery for destructive data actions and schema migrations.

Policy-only updates to the explicit files listed in `deploy-vps.yml` do not trigger a production rebuild/restart. All runtime changes retain the existing deployment workflow. A manual workflow run, when technically necessary, remains a distinct operation. Do not use a policy-only change to trigger an unrelated deployment or to bypass technical or migration gates.
