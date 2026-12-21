English | [简体中文](README.zh-CN.md)

# Tacit Relay mailbox

When the phone and Mac are on different networks or the Mac is asleep, the phone drops encrypted messages in the mailbox. The Mac retrieves them when it wakes. The mailbox can see when messages arrive and how large they are. The contents stay end-to-end encrypted. See section 6.8 of the [API contracts](../docs/contracts.md) (Chinese).

The same code runs on Cloudflare Workers or in Docker.

## Dedicated Tacit Sync instance

Use a separate data volume and domain for the hosted service. The official service is at `https://sync.tacit.jinso.top`. The client checks for `tacit_sync: 1` before changing an existing setup. The same code supports a custom HTTPS address. Official sync starts after the first pairing. Legacy groups move to the official service and the host checks the old mailbox for seven days before deleting it. Existing self-hosted Sync and disabled settings stay in place.

From the repository root, run these commands on the intended host.

```sh
docker compose -f relay/compose.sync.yaml up -d --build
curl -fsS http://127.0.0.1:8788/v1/hello
```

The container listens through the host’s loopback interface. Terminate TLS on that host, overwrite `X-Real-IP` with the client address, allow WebSockets and 20-second long polls, and forward JSON bodies on DELETE. Keep request bodies, authorization headers and mailbox URLs out of access logs. Check the HTTPS endpoint before advertising it. To stop the service while retaining undelivered envelopes, use `docker compose -f relay/compose.sync.yaml down` and keep the volume.

A phone can submit a sealed hub request and separate encrypted transcripts for each authorized admin computer in one transaction. Each computer acknowledges its own copy. Grants last up to seven days. Grant replacement or revocation discards pending copies. Ordinary hub messages retain their own delivery and expiry rules. The operator sees delivery metadata, including recipient relationships, revisions and withdrawals. Search runs on the receiving computer.

## Official Cloudflare deployment

From `relay/`, maintainers deploy the dedicated Worker with `npx wrangler@4 deploy -c wrangler.sync.jsonc`. This configuration assigns `sync.tacit.jinso.top` to `tacit-sync` with separate SQLite Durable Objects for mailboxes and creation limits. Check domain conflicts before deployment. The default `wrangler.jsonc` targets the existing relay. Keep these namespaces separate when rolling back a Worker version.

Compatible desktops use hibernating WebSockets to receive a change notification, then fetch and acknowledge encrypted messages over HTTPS. Clients recheck after five minutes of silence and can fall back to long polling. Monitor the account's request, duration and storage limits.

## Self-hosting on Cloudflare Workers

You'll need a Cloudflare account and a domain hosted on Cloudflare. The default `workers.dev` hostname is disabled because some networks cannot reach it. Run this from `relay/`:

```sh
npx wrangler@4 deploy --route 'relay.example.com/*' --var TACIT_RELAY_CREATE_CODE:<creation-code>
```

Without a creation code, anyone can create a mailbox space within the daily creation and usage limits.

## Docker

```sh
docker build -t tacit-relay relay
docker run -d --name tacit-relay -p 8787:8787 -v tacit-relay:/data \
  -e TACIT_RELAY_CREATE_CODE=<creation-code> tacit-relay
```

Mailbox connections require HTTPS. Use a reverse proxy such as Caddy or Nginx and set `TACIT_RELAY_IP_HEADER=X-Forwarded-For` so the creation rate limit can use the client's IP.

## Limits

| Environment variable | Public mailbox default |
| --- | --- |
| `TACIT_RELAY_MESSAGE_BYTES` | 1 MiB |
| `TACIT_RELAY_SPACE_BYTES` | 100 MiB |
| `TACIT_RELAY_RETENTION_DAYS` | 30 days |
| `TACIT_RELAY_IDLE_DAYS` | 90 days |
| `TACIT_RELAY_DAILY_REQUESTS` | 20,000 |
| `TACIT_RELAY_SPACES_PER_IP` | 3 |

## Development

```sh
bun test relay/
bun relay/src/bun.ts
```

The local server defaults to port 8787 and writes its database to `/data/relay.db`. Set `TACIT_RELAY_DB` to use a different path.
