<!-- source: docs/server-deployment.md @ 8b571072e7cc58a927abd33cef6891862952cad0 -->

[English](../server-deployment.md) | 简体中文

# Tacit 后台服务独立部署指南

本文档说明如何把 Tacit 后台服务单独部署在自己的 Linux 服务器或装了 Docker 的电脑上（24 小时在线），再由 Mac、Windows 和 Android 设备经加密协议连接。在 Windows 电脑上用 Docker 运行服务端见[第 7 节](#7-windows-电脑docker-desktop)。要把 Windows 版 Tacit 连到这台服务器，见 [Windows 配对指南](windows.md)。

独立部署模式下（`RA_HUB_MODE=server`，非 macOS 系统默认启用）：

- 仅常开加密设备端口（默认 `0.0.0.0:47824`，可通过 `RA_LAN_PORT` 修改），只提供 `/v1/device/hello`、`/v1/device`、`/v1/device/events`。
- 默认关闭 `127.0.0.1` 的明文管理端口与网页端，绝不在 `0.0.0.0` 上暴露任何 Bearer token 管理接口。
- 仅支持 API 模型（`anthropic` 与 `openai-compatible`），不支持 `claude-cli` / `codex-cli`；未配置 `models.json` 时整理会保持暂停并在状态中注明原因。
- 所有密钥（数据库密钥、设备密钥、模型 API Key、中转信箱令牌）统一用外部只读根密钥加密后存放在数据目录的 `secrets.enc` 中。

---

## 1. 生成根密钥文件（务必与数据目录分开备份）

根密钥是 32 字节（64 位十六进制）随机数，**永远由你创建并提供，后台绝不会自动生成**。

在数据目录**之外**的位置生成根密钥文件，并限制权限为 `0400`（容器内运行用户为 `bun`，UID/GID 为 `1000`）：

```bash
mkdir -p /etc/tacit /srv/tacit-data
openssl rand -hex 32 > /etc/tacit/master.key
chown 1000:1000 /etc/tacit/master.key /srv/tacit-data
chmod 0400 /etc/tacit/master.key
chmod 0700 /srv/tacit-data
```

> **重要备份原则**
> - **根密钥文件和数据目录必须分开备份、存放在不同地方**（例如根密钥存进密码管理器或离线介质，数据目录按常规备份）。
> - **不要把根密钥文件放进 `/srv/tacit-data`（`RA_DATA_DIR`）内**。后台启动时会检查文件位置，发现放在数据目录内就会停止。
> - **根密钥一旦丢失，加密的 `secrets.enc` 和 `history.db` 无法恢复**。
> - 根密钥缺失、权限过宽或与现有 `secrets.enc` 不匹配时，后台会直接拒绝启动，绝不会新建密钥覆盖数据。

---

## 2. 获取镜像并启动容器

每个 Mac 版本发布时，同一份后台代码的镜像也会推到 GitHub Container Registry（`linux/amd64`、`linux/arm64`），版本号和 Mac 版一致：

以下示例固定使用与 Mac 0.22.1 对应的镜像。部署其他版本时，两行使用同一个已发布的版本号。

```bash
docker pull ghcr.io/jinsooo/tacit-hub:0.22.1
docker tag ghcr.io/jinsooo/tacit-hub:0.22.1 tacit-hub:local
```

也可以在仓库根目录自己构建：

```bash
docker build -f hub/Dockerfile -t tacit-hub:local .
```

服务器和 Mac 上的 Tacit 最好用同一个版本；两边靠设备协议兼容，版本不同时以 Release 说明为准。

### 方式一：`docker run`

```bash
docker run -d \
  --name tacit-hub \
  --hostname tacit-hub \
  --restart unless-stopped \
  -e TZ=Asia/Shanghai \
  -p 47824:47824 \
  -v /srv/tacit-data:/data \
  -v /etc/tacit/master.key:/run/secrets/tacit_master_key:ro \
  tacit-hub:local
```

`--hostname` 是设备上显示的后台名字，不设就是一串容器编号。

单容器入口为 `bun hub/src/cli.ts run`，会同时托管 `serve`（网络服务）与 `distill`（后台整理）两个子进程，转发 `SIGTERM`/`SIGINT` 并在异常退出时按退避自动重启。

### 方式二：Docker Compose 示例

```yaml
services:
  tacit-hub:
    image: tacit-hub:local
    hostname: tacit-hub
    build:
      context: .
      dockerfile: hub/Dockerfile
    restart: unless-stopped
    environment:
      TZ: Asia/Shanghai
      RA_LAN_PORT: "47824"
    ports:
      # 建议仅绑定 Tailscale 或内网网卡 IP，不建议直接暴露在公网
      - "100.64.0.10:47824:47824"
    volumes:
      - /srv/tacit-data:/data
    secrets:
      - source: tacit_master_key
        target: /run/secrets/tacit_master_key
        uid: "1000"
        gid: "1000"
        mode: 0400

secrets:
  tacit_master_key:
    file: /etc/tacit/master.key
```

---

## 3. 时区设置

后台按本地自然日切分时间线、统计当日模型用量和触发每日整理，服务端**必须显式设置时区**，支持以下任一方式（优先级从高到低）：

1. **环境变量 `TZ`**（推荐）：例如 `-e TZ=Asia/Shanghai`。
2. **`/data/hub.json` 的 `timezone` 字段**：写入合法的 IANA 时区名，例如：
   ```json
   {
     "timezone": "Asia/Shanghai"
   }
   ```

如果两处都没有配置，且容器进程时区为 UTC，后台启动时会向标准错误输出一条告警，并在状态接口的 `timezone.warning` 字段给出提示。

---

## 4. 配对首台管理设备（`admin`）

在正在运行的容器里执行 `pair --role admin`，`--address` 填设备能访问到的服务器地址和端口（内网 IP、Tailscale IP 或反向代理后的 https 地址）：

```bash
docker exec -it tacit-hub bun hub/src/cli.ts pair --role admin --address http://192.168.1.20:47824
```

不加 `--address` 时，邀请里只有容器自己看到的地址（如 `172.17.0.3`），设备连不上。

命令会输出一条一次性的 `tacit://pair?d=...` 配对链接（`admin` 邀请 **5 分钟**内有效；`collect` 和 `view` 邀请 10 分钟内有效）。在 Mac 或 Windows 电脑上打开 Tacit，在 **设置 › 设备 › 使用邀请链接** 里粘贴这条链接，按向导完成切换，这台电脑即成为管理设备。

首次成功配对后默认启用官方 Tacit Sync。要从首次邀请就使用自建 Tacit Sync，请在生成邀请时用 `--relay` 指定兼容服务地址。

```bash
docker exec -it tacit-hub bun hub/src/cli.ts pair --role admin --address http://192.168.1.20:47824 --relay https://relay.example.com
```

其他常用的本机设备运维命令（直接操作数据库）：

```bash
docker exec -it tacit-hub bun hub/src/cli.ts devices list
docker exec -it tacit-hub bun hub/src/cli.ts devices set-role <device_id> <collect|view|admin> [--force]
docker exec -it tacit-hub bun hub/src/cli.ts devices remove <device_id> [--force]
```

> 仅在需要通过 SSH 隧道排障时，才可在启动命令后附加 `--local-status-port <port>`，让 `127.0.0.1:<port>` 在容器内短暂开放本机排障接口；日常运行无需开启。

---

## 5. 网络接入建议

- **推荐放在 Tailscale / WireGuard 等私网之后，或通过[中转信箱](../../relay/README.zh-CN.md)同步**。
- **不建议直接把 47824 端口暴露到公网**：虽然设备协议已自带应用层 HPKE 端到端加密与 X25519 双向认证，反向代理无法窥探明文也无法伪造请求，但公网直连仍会暴露服务器 IP 和访问时序元数据。若确需公网访问，请在前方套一层 HTTPS 反向代理（如 Caddy、Nginx 或 Cloudflare Tunnel）并转发到设备端口。

---

## 6. 从旧 Mac 后台迁移到服务器

### 在两台电脑之间交接共享中枢

Mac、Windows 或服务器上的共享中枢换机时，两端使用同一个带 `hub-move` 的版本。先停掉两端的应用、后台、自动重启和整理任务，完成或取消正在预览的单段删除。保留原安装和密钥。接收端要有**空的数据目录**和可用的独立密钥存储。Mac 钥匙串里已有不同的数据库密钥时会拒绝交接，保留原密钥。

在对应电脑的仓库根目录逐步执行。把 `OLD` 和 `NEW` 换成各自的数据目录。为 `BUNDLE` 和 `KEY` 分别指定尚不存在的路径，父目录要已存在、互相独立且在两个数据目录之外。备份含**私密记录**，同时拿到包和密钥的人可以读库。分开传送，只给当前用户访问。服务器还需配置自己长期使用的 `RA_MASTER_KEY_FILE`。

```sh
bun hub/src/cli.ts hub-move prepare  --data-dir OLD --bundle BUNDLE --key-file KEY
bun hub/src/cli.ts hub-move stage    --data-dir NEW --bundle BUNDLE --key-file KEY
bun hub/src/cli.ts hub-move release  --data-dir OLD --bundle BUNDLE --key-file KEY
bun hub/src/cli.ts hub-move activate --data-dir NEW --bundle BUNDLE --key-file KEY
```

1. 旧机执行 `prepare`，生成并校验备份，创建交接密钥，锁住旧库。把整个包复制到新机，另行传送密钥。
2. 新机执行 `stage`，验证并暂存新库。核对返回的记录数，只把新机包里的 `ready.json` 复制回旧机原包。
3. 旧机执行 `release`，**旧库从此封存**。把 `released.json` 复制回新机的包，保留新机暂存目录。
4. 新机执行 `activate`，安装核验过的数据库。只启动新中枢，检查时区，按需更新设备地址，核对搜索、删除与权限，重新配置模型。远端设备登记保留。本机工具凭据、未用邀请、模型密钥和录音留在原地。

用 `bun hub/src/cli.ts hub-move status --data-dir OLD` 查状态，新机换成 `NEW`。旧机仍是 `prepared` 时，可用 `bun hub/src/cli.ts hub-move cancel --data-dir OLD --bundle BUNDLE` 取消这次交接并解锁旧库。已经 `released` 时，用原包、原密钥和同一新机暂存目录重试中断的步骤。两端都必须遵守封存标记，切勿删锁、用旧版程序打开封存库或克隆暂存目录。

### 单独恢复数据库

下面的旧流程仅用于单独恢复数据库，不能迁移共享中枢身份。

如果想保留原有 Mac 上的全部记录和整理结果，按以下顺序操作（顺序不可颠倒）：

1. **导出旧 Mac 的数据库密钥**（在旧 Mac 终端执行，记住输出中 `db-key` 的 64 位十六进制值）：
   ```bash
   bun hub/src/cli.ts keys export
   ```
2. **停止旧 Mac 后台**，避免拷贝期间写入导致数据库不一致：
   - 在旧 Mac 上退出 Tacit 或停止对应后台服务（确认已没有 `hub` / `distill` 进程在读写 `history.db`）。
3. **拷贝 `history.db` 到服务器数据目录**：
   - 将旧 Mac 的 `~/Library/Application Support/tacit/history.db` 拷贝到服务器的 `/srv/tacit-data/history.db`，并确保权限为 `0600`、属主为 `1000:1000`。
   - 如果此前已在 Mac 上配置过 API 模型，也可以按需把 `models.json` 拷过去（确保其中只使用 `anthropic` 或 `openai-compatible`，不含 `claude-cli`/`codex-cli`）。

   这一步也可以使用整库备份包。在旧 Mac 的「设置 › 数据与维护 › 数据库备份与验证 › 数据库备份」创建备份包，复制到服务器。确保容器用户（UID 1000）可读备份包、可写空的数据目录。在下面的 Bash 提示中输入第 1 步导出的数据库密钥。

   ```bash
   read -rs -p '旧 Mac 数据库密钥: ' tacit_db_key
   printf '\n'
   printf '%s' "$tacit_db_key" | docker run --rm -i \
     -v /备份包的绝对路径:/backup:ro -v /srv/tacit-data:/data \
     tacit-hub:local bun hub/src/cli.ts backup restore \
     --bundle /backup --data-dir /data --format database --key-stdin
   unset tacit_db_key
   ```

   恢复命令会先校验加密文字库，再写入文件。接着按第 4 步把同一把数据库密钥导入服务器。包内已有 `secrets.enc` 时，也可以用 `--format sealed` 和原根密钥恢复。根密钥要单独保存在备份包和数据目录之外。原始音频留在录音设备上。

4. **把原 `db-key` 导入服务器 `secrets.enc`**（经标准输入传入，不落命令行参数，也不会回显）：
   ```bash
   printf '%s' '<旧 Mac 导出的 db-key 十六进制值>' | \
     docker run --rm -i \
       -v /srv/tacit-data:/data \
       -v /etc/tacit/master.key:/run/secrets/tacit_master_key:ro \
       tacit-hub:local \
       bun hub/src/cli.ts keys import-db-key
   ```
   命令会先用该密钥只读校验 `/data/history.db` 能否解开，验证通过后才写入 `/data/secrets.enc`。
5. **启动服务器容器并配对首台 `admin` Mac**：
   - 按第 2 节启动容器，再按第 4 节执行 `pair --role admin` 配对你的 Mac。
6. **配置 API 模型与 API Key**：
   - 服务端不自动回退到 CLI 模型；确保 `/data/models.json` 已配置 `anthropic` 或 `openai-compatible`，并设置对应的模型 API Key 后，后台整理会自动恢复。
7. **验证数据完整后，停用旧 Mac 上的本机后台自启**。

---

## 7. Windows 电脑（Docker Desktop）

Windows 10/11 可以用 Docker Desktop（WSL 2 后端）运行同一个镜像。和 Linux 有三处不同，下面的命令都在 PowerShell 里执行：

- **根密钥和数据都放进 Docker 卷，不要挂 Windows 目录。** 从 Windows 目录挂进容器的文件在容器里一律显示为 root 所有、权限 `0777`，后台会以“根密钥权限过宽”拒绝启动；SQLite 放在 Windows 目录上也慢且不可靠。
- **要有人登录着这台电脑。** Docker Desktop 只在用户登录后运行；在 Docker Desktop 设置里勾选“登录 Windows 时启动 Docker Desktop”，容器用 `--restart unless-stopped` 会随它自动起来。用 SSH 远程启动的 Docker Desktop 在 SSH 断开后会停，也拉不了镜像（读不到 Windows 凭据），不要这样当常驻服务。
- 局域网里的设备连不上时，检查 Windows 防火墙是否放行了 47824 端口。

1. 安装 Docker Desktop，确认 `docker info` 能输出版本，并按第 2 节拉取或构建镜像 `tacit-hub:local`。
2. 在 Docker 卷里生成根密钥，再启动容器：

   ```powershell
   docker volume create tacit-key
   docker volume create tacit-data
   docker run --rm -u 0 -v tacit-key:/key --entrypoint sh tacit-hub:local -c 'umask 077; head -c 32 /dev/urandom | od -An -tx1 -v | tr -d " \n" > /key/master.key; chown bun:bun /key/master.key; chmod 400 /key/master.key'
   docker run -d --name tacit-hub --hostname tacit-hub --restart unless-stopped `
     -e TZ=Asia/Shanghai `
     -e RA_MASTER_KEY_FILE=/run/secrets/tacit/master.key `
     -p 47824:47824 `
     -v tacit-data:/data `
     -v tacit-key:/run/secrets/tacit:ro `
     tacit-hub:local
   ```

3. 把根密钥抄进密码管理器（它只在 `tacit-key` 卷里，删卷或重装 Docker 就没了）：

   ```powershell
   docker run --rm -v tacit-key:/key:ro --entrypoint cat tacit-hub:local /key/master.key
   ```

4. 用这台电脑的局域网或 Tailscale 地址生成管理邀请，到 Mac 或 Windows 电脑上的 Tacit 粘贴（同第 4 节）：

   ```powershell
   docker exec tacit-hub bun hub/src/cli.ts pair --role admin --address http://192.168.1.20:47824
   ```

5. 连上后在 Mac 的“设置 › AI › AI 处理”里配置 API 模型和 Key，写入的是这台服务器。
