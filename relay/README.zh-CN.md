<!-- source: relay/README.md @ b9ed56df4417d085c58ce1f5de5f055cd7e087c3 -->

[English](README.md) | 简体中文

# Tacit 中转信箱

手机和 Mac 不在同一网络、或 Mac 合盖时，手机把加密信封投进信箱，Mac 醒来再取。信箱只经手端到端加密的密文，看得到消息的时间和大小，看不到内容。协议见 `docs/contracts.md` 6.8。

一套代码，两种部署：

## 独立部署 Tacit Sync

为官方服务单独准备域名和数据卷。官方地址是 `https://sync.tacit.jinso.top`，切换前会验证 `tacit_sync: 1`。自部署可以用自己的 HTTPS 地址。首次配对后默认启用官方服务。原普通信箱自动迁到官方，旧空间过渡收件 7 天后删除。已选择自建 Tacit Sync 或已关闭的设备组保留原选择。

在目标服务器的仓库根目录运行以下命令。

```sh
docker compose -f relay/compose.sync.yaml up -d --build
curl -fsS http://127.0.0.1:8788/v1/hello
```

端口只绑定本机回环地址。在同一台机器上通过反向代理提供 HTTPS，用实际访问地址覆盖 `X-Real-IP`，支持 WebSocket、20 秒长轮询和带 JSON 正文的 DELETE。访问日志不要记录正文、授权头或信箱路径。确认公网 HTTPS 探测成功后再开放使用。暂停服务可运行 `docker compose -f relay/compose.sync.yaml down`，保留数据卷以便恢复尚未送达的信封。

手机一次交齐给中枢的请求和分别给各台管理电脑加密的转写。每台电脑独立签收。授权最长七天，授权更换或撤销会清掉待收的临时副本。交给中枢的普通消息仍按原规则投递和过期。服务端能看到收件关系、版本、撤回等投递信息。搜索在接收电脑上完成。

## 官方 Cloudflare 部署

维护者在 `relay/` 下运行 `npx wrangler@4 deploy -c wrangler.sync.jsonc`。这份配置把 `sync.tacit.jinso.top` 绑定到独立的 `tacit-sync`，使用各自的 SQLite Durable Objects 保存信箱和开通限额。部署前核对域名冲突。默认的 `wrangler.jsonc` 指向原有信箱，回滚服务版本时也要保持两边的存储独立。

支持通知的电脑通过可休眠的 WebSocket 得知有变化，再通过 HTTPS 读取加密消息并签收。静默 5 分钟后电脑主动复查，连接失败可退回长轮询。运行期间关注账号的请求次数、运行时长和存储限额。

## 在 Cloudflare Workers 上自部署

需要一个 Cloudflare 账号和一个托管在 Cloudflare 的域名（`workers.dev` 默认地址在一些网络里连不上，配置里已关闭）。在 `relay/` 目录里：

```sh
npx wrangler@4 deploy --route 'relay.example.com/*' --var TACIT_RELAY_CREATE_CODE:<自己定的开通码>
```

不设开通码就是公共信箱：任何人都能开通空间，只受每天开通次数和限额约束。

## Docker

```sh
docker build -t tacit-relay relay
docker run -d --name tacit-relay -p 8787:8787 -v tacit-relay:/data \
  -e TACIT_RELAY_CREATE_CODE=<自己定的开通码> tacit-relay
```

信箱只认 HTTPS，放在 Caddy、Nginx 之类的反向代理后面，并设 `TACIT_RELAY_IP_HEADER=X-Forwarded-For` 让开通限流拿到真实 IP。

## 限额

环境变量（括号里是公共信箱的默认值）：`TACIT_RELAY_MESSAGE_BYTES`（1 MiB）、`TACIT_RELAY_SPACE_BYTES`（100 MiB）、`TACIT_RELAY_RETENTION_DAYS`（30）、`TACIT_RELAY_IDLE_DAYS`（90）、`TACIT_RELAY_DAILY_REQUESTS`（20000）、`TACIT_RELAY_SPACES_PER_IP`（3）。

## 开发

```sh
bun test relay/
bun relay/src/bun.ts   # 本机起一个，默认 :8787，库在 /data/relay.db，可用 TACIT_RELAY_DB 改
```
