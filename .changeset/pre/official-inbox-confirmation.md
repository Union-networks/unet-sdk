---
"@u-net/server": patch
---

Confirm the exact signed official inbox registration for wallets requesting
`x-unet-inbox-binding: 1`. Preserve the legacy response when the header is
absent. Refuse mismatched or retired recipients and make concurrent PostgreSQL
registration safe without overwriting an existing inbox. Custom stores must
support consistent read-back of committed recipients.
