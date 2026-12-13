# @u-net/server

Node-only provider SDK for Direct Login V2, provider-owned sessions, service manifests, official inboxes, messaging automations, and aggregate metrics.

```bash
npm install @u-net/server@next
```

```ts
import { createDirectLoginService, createDirectLoginWebHandlers } from '@u-net/server';
```

SDK 2 requires `serviceId`, `origin`, `service`, `accountStore`, and an `exchange` callback in `createDirectLoginWebHandlers`. The callback creates your provider session after atomic consumption and returns its HTTP-only cookie; callback failure requires a fresh attempt. Preserve the per-attempt Secure HTTP-only browser cookie through your routes. Status returns only lifecycle state and exchange accepts `{ requestRef }`, never a session ID.

PostgreSQL stores require a pool with `connect()`. Run `ensureDirectLoginSchema` and schedule `retryRetirementCleanup()` on a durable worker. Custom stores must implement exclusive `claimRetirements(limit)` and lease-token-fenced completion/failure. Retirement tombstones remain permanent; cleanup callbacks must be idempotent.

## Official channels

Run `ensureOfficialMessagingInboxSchema(pool)` after the login migration. Pass
`inboxStore: new PostgresOfficialMessagingInboxStore(pool)` to
`createDirectLoginWebHandlers`. Route `POST /api/unet/official-inbox` to
`handlers.officialInbox(request)` and forward the original headers and response
body unchanged. In particular, do not replace the response with a generic success.

Wallets sending `x-unet-inbox-binding: 1` require a receipt for the exact signed
registration. Older clients still get `{ success: true }`. A matching registration
can be confirmed again without changing the mailbox. Changing the recipient key
or send capability is not an ordinary retry. See the [provider integration guide](https://next.docs.egress.live/packages/server).

`createUnetServiceManifest` and `createUnetServiceManifestHandler` advertise `miniapp: { launchReadinessVersion: 1 }` only with the explicit option `miniappLaunchReadiness: true`. Enable it only for providers using the shared `runMiniappLogin` flow and compatible host approval/completion contracts; omission or false leaves existing manifests unchanged. See the [miniapp readiness guide](https://next.docs.egress.live/guides/miniapp-ready). Do not deploy or publish solely on the basis of this SDK change.

See the [server quickstart](https://next.docs.egress.live/quickstarts/sign-in-with-unet) and [SDK 2 migration](https://next.docs.egress.live/migration/security-2). The `2.0.0-rc.1` candidate is prepared but unpublished, including its documentation; upgrade providers, dashboard proxies, and mobile bridges together, without a v1 compatibility fallback.

See [docs.egress.live](https://docs.egress.live) for guides and the versioned API reference.
