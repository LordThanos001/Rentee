# Rentee Mattress & Sleep Discovery — source bundle

This is an independent Agent Games concept for the Mattress & Sleep Stores track, referencing public Saatva catalogue information. It is not affiliated with or endorsed by Saatva.

## Contents
- `frontend/`: React client source, static assets, vendor assets, package manifest, Bun lockfile and build configuration.
- `backend/`: agent server source, tools, surface contracts, package manifest, Bun lockfile and build configuration.
- `shared/`: shared protocol, localization and context modules.
- `agent-config/`: agent instructions, skills, locale and MCP configuration.
- `agentplace-docs/`: product specification, architecture and design documentation.

Installed dependencies, generated build output, caches, Git metadata and local environment files are excluded. Install dependencies from each workspace's package manifest and lockfile.

## Local development

Use Node.js 24 or a compatible current LTS release and Bun.

In separate terminals:

```sh
cd frontend
bun install --frozen-lockfile
bun run dev
```

```sh
cd backend
bun install --frozen-lockfile
bun run dev
```

The frontend development server defaults to port 9000. The backend development server defaults to port 8090; override with `DEV_SERVER_PORT`.

For validation:
```sh
cd frontend && bun run test && bun run typecheck
cd backend && bun run test && bun run typecheck
```

## Runtime configuration
Configure deployment environment variables as applicable:
- `AGENT_ID`, `ADMIN_USER_ID`, `AGENT_OWNER_EMAIL`
- `AWS_REGION`, `AWS_BEDROCK_API_KEY` (only if using the Bedrock provider)
- `MODEL_BASE_URL` (only if using a custom model endpoint)
- `AGENT_LOG_LEVEL`, `AGENT_RENDER_CATALOG`, `ENV`
- `DEV_SERVER_PORT` for local development

Never commit real credentials. Agentplace runtime services and provider credentials may be required for a fully functioning deployed agent.

## Shopping and customer handoff
The agent provides preference-based product discovery, product details, comparison, accessory category guidance and a customer handoff draft. The built-in Form surface stages shopper-provided details into the conversation. The `prepareCustomerHandoff` tool formats an enquiry draft and supplies an official product, showroom or help URL. It does not submit or persist customer information. Contact details are included only after explicit consent.

## Retailer integration limits
The current concept uses a curated, dated product catalogue and official retailer links. It has no live inventory, cart, checkout, payment, CRM, customer-account, email handoff or showroom booking integration. Rentee does not claim a lead, purchase or appointment has been submitted. Visitors complete any purchase or enquiry directly with the retailer.

The archive does not contain hosted secrets, connected-account credentials, database contents or Agentplace platform services. Platform-specific service bindings may need adaptation for deployment outside Agentplace.
