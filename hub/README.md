English | [简体中文](README.zh-CN.md)

# Tacit Background service

The Bun service stores text records in an encrypted database, indexes them for full-text search, and schedules summary jobs. It also accepts [local media imports](../docs/importing-media.md) and encrypts originals separately. It also serves the web status page and MCP for AI tools. The Mac app handles capture and system permissions. See the [API contracts](../docs/contracts.md) (Chinese) for request formats and boundaries.

For an always-on server, use [Quick setup](../docs/server-deployment.md) or the [Docker Compose file](compose.yaml). It starts the encrypted device service. Pair an admin computer to manage it.

For local development, run these commands from the repository root.

```sh
bun hub/src/cli.ts serve
bun hub/src/cli.ts run-plugin browser -- bun plugins/browser/main.ts
```

These commands use your real data directory by default. For development and tests, point `RA_DATA_DIR` to an isolated directory and set a separate `RA_DB_KEY`. Keep experimental imports and deletions away from your real data.

- Management, the Web view and the local AI API listen on `127.0.0.1` in local mode. The port comes from `RA_PORT`, then `hub.json` in the data directory, then the default `47823`. If there is a valid Invite link or a paired device, Tacit opens a separate encrypted device port. It defaults to `47824`. See section 6.3 of the API contracts.
- The default Mac data directory is `~/Library/Application Support/tacit/`. The old `record-anything` directory is used for migration. The environment variables still use the `RA_*` prefix. Without `RA_DB_KEY`, the service reads the database key from macOS Keychain. A read failure leaves the existing key intact.
- All endpoints except the health check require authentication. The Web view and capture app use an admin token. The local stdio bridge uses a separate restricted AI tools token. It can read non-private records and, when explicitly authorized, append text or import selected local files. Settings and record deletion require admin access.
- [Streamable HTTP MCP](../docs/ai-tools-and-models.md#connect-by-url-on-this-computer-or-another-device) starts on a separate loopback port on the first grant. Only `/mcp` is served. Each key is read-only and individually revocable. Use private HTTPS sharing or an SSH tunnel for another device.
- Records go through schema validation, deduplication, and secret filtering. Before advancing a plugin cursor, check `accepted`, `duplicates`, and `rejected` in the response. HTTP 200 alone does not tell you whether a record was saved.
- Deleting a record removes its corrections, index entries, and affected summaries. Tacit writes a tombstone without the record contents and queues a rebuild. Affected summaries stay hidden until the rebuild finishes.
- Summary jobs run in a separate process from the HTTP service. Adapters call configured model services, including self-hosted compatible endpoints, or signed-in CLIs that use their own model service. The selected model determines whether text goes to a cloud service.
- Tacit uses plugin stderr to categorize errors within a size limit and discards the raw output. See [Source plugins](../docs/plugins.md) for third-party access and isolation rules.

```sh
bun test
bun x tsc --noEmit
```

Automated tests use synthetic data, temporary directories, and separate keys. Device permissions, Keychain access, and long-running performance require separate verification.
