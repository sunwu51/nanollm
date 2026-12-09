# Deploy and Host nanollm on Railway

A lightweight LLM gateway with OpenAI Chat Completions, Responses, Anthropic Messages, and OpenAI image API support. Manage providers, models, and fallback groups in a browser.

## About Hosting nanollm

This template runs one Docker service in US West with one persistent volume mounted at `/data`. Node.js and the Rust OAuth transport helper are built into the gateway image.

## Why Deploy nanollm on Railway?

- Builds directly from the public nanollm repository using its Dockerfile.
- Generates a unique `NANOLLM_AUTH_TOKEN` for each deployment.
- Needs a single volume: `/data` holds the gateway configuration, subscription credentials, and the SQLite file for request records and statistics (`/data/.nanollm/nanollm.sqlite3`).
- Optionally stores records in a remote libSQL/quicSQL database (for example Turso) instead: set `NANOLLM_SQLITE_URL` and, if required, `NANOLLM_SQLITE_AUTH_TOKEN`.
- Enables Serverless, which Railway's free plan requires. The service sleeps after about 10 minutes without outbound traffic and wakes on the next request; scheduled jobs and timer-based subscription token refresh do not run while it sleeps. Paid users can turn Serverless off in the service settings.
- Sets the Node.js old-generation heap limit to 256 MiB by default.
- Enables a public Railway domain and checks `/health` before activating the deployment.
- Starts with an empty model list, ready to configure through `/admin`.

## Common Use Cases

- Aggregate multiple model providers behind one API endpoint.
- Configure model fallback groups and inspect request records in a browser.
- Use supported subscription providers through the gateway's admin login flow.

## Dependencies for nanollm

### Deployment Dependencies

A Railway account is needed to deploy this template. The template provisions one service, a public domain, and one persistent volume automatically, and generates a gateway access key without requiring user input. No database service or external API key is required. The service incurs Railway resource charges; the template does not guarantee a free deployment.

### After deploying

1. Copy `NANOLLM_AUTH_TOKEN` from the service's Variables tab.
2. Open `https://YOUR_DOMAIN/admin`, replacing `YOUR_DOMAIN` with your service domain, then enter the generated token on the login page.
3. Add your providers and models, then save.
4. Set your API client's base URL to `https://YOUR_DOMAIN/v1` and its API key to the generated token.

Configure upstream credentials or subscription login in the admin page when adding models.

Configuration, credentials, and the local SQLite records persist across redeploys on the `/data` volume. Setting `NANOLLM_SQLITE_URL` later switches records to the remote database; existing local records are not copied automatically (see the migration section of the project README). To rotate the gateway key, change `NANOLLM_AUTH_TOKEN` in the Variables tab and redeploy; the variable always overrides `server.auth.token` in the configuration file.

[Project documentation](https://github.com/sunwu51/nanollm)
