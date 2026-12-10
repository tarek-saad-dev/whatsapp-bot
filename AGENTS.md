# Repository instructions

## DRVO central infrastructure reference

- Authorized operators consult the private `tarek-saad-dev/drvo-infrastructure` repository, its `AGENTS.md`, `DATABASE_ACCESS.md` and `projects/registry.json` for verified project mapping and approved operations. Stop if access or mapping is missing.
- This reference is not authorization or a deployment trigger. Preserve all stricter local control-plane, review, migration, production-access and owner-approval requirements. Never give untrusted agents or public workflows production credentials.
- Do not copy passwords, connection strings, host credentials, private registry contents or production data into this repository, issues or logs. Use approved private operations and bounded project-scoped diagnostics; prefer read-only database grants. Require explicit approval and verified recovery for destructive data actions and schema migrations.
