# Railway template maintenance

Published template: https://railway.com/deploy/nanollm

Template ID: `13ec61fd-57bc-48cc-8950-a8b3d715b005`

On 2026-12-09 the template was reduced to a single service with a single volume,
so it fits Railway plans that allow only one volume. The `nanollm` service is
sourced from `dev`, deployed to `us-west2`, mounts `/data`, generates its access
token, sets the heap limit to `256`, and runs with `NANOLLM_STORAGE=sqlite`.
`NANOLLM_SQLITE_URL` and `NANOLLM_SQLITE_AUTH_TOKEN` are optional and empty by
default. Left empty, records go to `/data/.nanollm/nanollm.sqlite3`, because
`scripts/start-railway.sh` sets `HOME` to the volume path. Set the URL (and token)
to use a remote libSQL/quicSQL database such as Turso instead.

`deploy.sleepApplication` (Serverless) is enabled for nanollm because Railway's
free plan rejects deployments that are not serverless ("Free plan deployments
must be serverless"; the reason only appears in the deployment's
`meta.configErrors`, not in the build logs). While asleep the gateway runs no
scheduled jobs and no timer-based subscription token refresh, and the first
request after idle waits for a cold start. Paid users can turn Serverless off in
their service settings. The template editor has no Serverless switch: this value
was set by staging `{"config":{"services":{"<id>":{"deploy":{"sleepApplication":true}}}}}`
with the internal `templateChangeSetStage` mutation (the same call the editor
uses to stage edits), then applying it from the editor's change review.

The template no longer includes the private `sqld` (quicSQL) service. Its build
files remain in `/.railway/quicsql` for deployments that already run it or want
to add it by hand; see [`quicsql/README.md`](quicsql/README.md). These changes
apply to new template deployments, not to existing live projects.

`template.json` is a snapshot of Railway's serialized template configuration, not a file automatically applied during repository deployments. Edit the template in [Railway's template editor](https://railway.com/workspace/templates/13ec61fd-57bc-48cc-8950-a8b3d715b005) and apply the changes there. Keep this snapshot aligned with the saved template.

`template-readme.md` contains the marketplace overview. After authenticating with the Railway CLI, update the overview with:

```powershell
npx --yes @railway/cli templates update 13ec61fd-57bc-48cc-8950-a8b3d715b005 --category AI/ML --description 'Lightweight LLM gateway with web admin and persistent storage.' --readme-file .railway/template-readme.md
```

Keep gateway keys generated with `${{secret(32)}}`. Do not copy real API keys, subscription credentials, or Turso credentials into this template.
