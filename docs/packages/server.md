# `@u-net/server`

Provider-hosted sessions, manifests, retirement, official messaging, and metrics adapters.

```bash
npm install @u-net/server@next
```

[Open the generated API reference](/api/generated/@u-net/server/README)

## Confirming an official inbox

Use the same provider database for the active scoped account and official inbox.
Run `ensureOfficialMessagingInboxSchema(pool)` after `ensureDirectLoginSchema(pool)`
in your migration. Configure the existing login handler rather than writing a
second registration endpoint:

```ts
import { createDirectLoginWebHandlers, PostgresOfficialMessagingInboxStore } from '@u-net/server';

const handlers = createDirectLoginWebHandlers({
  ...loginOptions,
  inboxStore: new PostgresOfficialMessagingInboxStore(pool),
});

// POST /api/unet/official-inbox
export const POST = (request: Request) => handlers.officialInbox(request);
```

Forward the original `x-unet-inbox-binding: 1` header and return the handler's
uncached JSON response unchanged. On success, `recipientBinding.version` is
`1` and `recipientBinding.requestDigest` is the lowercase SHA-256 hex digest
of the UTF-8 bytes of `canonicalOfficialInboxRegistration` for this request.
It covers the signed timestamp, not the signature. A new signed retry gets its
own digest. No binding header means the legacy success body; unknown versions
fail. An HTTP 200 without the requested binding cannot confirm the channel.

Custom stores must atomically register only for an active account, reject
conflicting recipients and retired rows, and resolve the committed recipient
by scoped user ID from a consistent source. Registration is not a rotation API.
The mailbox, recipient reference, encryption public key and send capability must
all match. Never log the request or echo the capability. Existing matching
registrations recover on the next wallet reconciliation without reconnecting.
