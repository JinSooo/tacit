<!-- source: docs/server-deployment.md @ 36b6d79c6f51845cbabd0ebfaa8b34f3930bad13 -->

[English](../server-deployment.md) | 简体中文

# 自建 Tacit 服务端

让常开的服务器保存和整理共享记录，日常电脑关机后其他设备也能继续使用。只想跨网传递加密消息，可以单独[自建 Tacit Sync](../../relay/README.zh-CN.md)。

**已有共享库要整套搬走？** 先看[交接步骤](#在两台电脑之间交接共享中枢)，目标目录必须为空。快速部署会创建新库。

## 启动并连接第一台电脑

准备一台装有 [Docker Compose](https://docs.docker.com/compose/install/) 的 Linux 服务器或 [Windows 电脑](#7-windows-电脑docker-desktop)，使用 `linux/amd64` 或 `linux/arm64` 镜像。先确认 `docker compose up --help` 中有 `--wait` 和 `--wait-timeout`。

1. 在[快速部署](https://tacit.jinso.top/zh/docs/server-deployment/#deploy)填服务器的内网 IPv4 地址，核对时区和终端类型，复制部署命令。在**服务器**粘贴并运行。再次运行会[重建容器](https://docs.docker.com/reference/cli/docker/compose/up/)，后台会短暂中断，原来的密钥和记录卷保留。使用支持 Compose 的 NAS 或面板时，可下载 Compose 文件，导入并启动，再运行页面里的邀请命令。
2. 等终端显示以 `tacit://pair?d=` 开头的管理邀请。在 Mac 或 Windows 版 Tacit 打开 **设置 › 设备 › 使用邀请链接**，粘贴并核对服务器，按提示切换。邀请限用一次，**5 分钟**过期。请勿分享或截图。过期只需[重发邀请](#4-配对首台管理设备admin)。
3. 在电脑上补写一条测试记录，搜索并打开它。到 **设置 › 设备** 添加手机或其他电脑。如果关闭了同步服务，或邀请里只有容器内部地址，请[在服务器上重新签发邀请](#4-配对首台管理设备admin)，指定设备权限和能直连的地址。需要自动整理时，再到 **设置 › AI** 配置 API 模型。没有模型也可以记录、搜索和回看。

**切换会传哪些内容？** 这台电脑的非私密原始记录、补写和可关联修正会导入服务器。本机旧库保留作备份，私密历史、其他设备的旧记录、原始录音和原有整理结果不会随这次导入搬走。详见[连接独立服务端](android-and-sync.md#让电脑连接独立服务端)。

首次成功配对后默认启用官方 Tacit Sync。希望从第一次配对就用自建同步时，在粘贴邀请前按[第 4 节](#4-配对首台管理设备admin)指定 `--relay` 重新签发。之后可以在设备设置中更换或关闭同步服务。

## 从仓库启动

已有源码可以直接使用 [hub/compose.yaml](../../hub/compose.yaml)。在仓库根目录运行，先把示例 IP 换成**服务器网卡上的地址**，时区换成你日常使用的时区。

```sh
ip=192.168.1.20
TACIT_BIND="$ip" TACIT_TZ=Asia/Shanghai TACIT_LANGUAGE=zh docker compose -p tacit-server -f hub/compose.yaml up -d --force-recreate --wait --wait-timeout 120 &&
docker exec tacit-hub bun hub/src/cli.ts pair --role admin --address "http://$ip:47824"
```

不设 `TACIT_BIND` 时只绑定 `127.0.0.1`，适合在同一台服务器配置反向代理。`TACIT_PORT` 可改宿主机端口，记得同步改邀请地址。仓库示例固定镜像版本，可用 `TACIT_VERSION` 指定已发布的版本。`TACIT_LANGUAGE` 可设为 `zh` 或 `en`。官网生成的文件会写入当前页面语言、版本、地址、端口和时区。

## 备份、重启与升级

Compose 先运行 `prepare`。只有两个卷都为空时，它才会生成根密钥并初始化加密密钥库。如果原来的一对卷只剩一个，部署会中止。检查通过后，`tacit-hub` 用只读根密钥打开记录库，持续运行接收和整理两个进程。

- **先备份根密钥。** 快速部署把密钥和记录分别放在 `tacit-server_key` 和 `tacit-server_history` 卷。面板更改项目名时卷前缀也会变化。将 `/run/secrets/tacit/master.key` 单独复制到加密离线介质，选择不存在的目标文件，仅允许本人读取。丢失根密钥将无法恢复记录。
- **备份记录。** 暂停后台后备份整个记录卷，包括 `secrets.enc` 和 `history.db`，完成后启动。与根密钥分开存放。保留两个原卷。不要执行 `docker compose down -v` 或清理这些卷。
- **重启和升级。** 查看状态用 `docker ps -a --filter name=tacit-hub`。停止和启动分别用 `docker stop tacit-hub` 和 `docker start tacit-hub`。升级前先备份，再在原项目上使用相同地址和卷更新镜像版本。只有备份后没有新增、修改、删除或交接时，才可停机，用升级前的镜像和配套卷回退。不要用旧程序直接打开升级后的库。

**旧副本先离线核对。** 密钥能打开备份，无法证明备份后没有删除记录。直接换回旧卷，可能让已删除的谈话重新出现，也会丢掉之后的更改。使用 [Tacit 整库备份包](privacy-and-data.md#整库备份包与命令行恢复)恢复时，需用原中枢或备份位置里最新的删除记录核对。Docker 卷副本不能当作整库备份包。无法确认时，先保留隔离副本，回原中枢重新备份。

例如，Linux 上复制根密钥到已挂载的加密介质，替换为自己的路径。

```sh
docker cp tacit-hub:/run/secrets/tacit/master.key /mnt/offline/tacit-master.key
```

## 遇到问题

| 现象 | 先检查 |
| --- | --- |
| 拉不到镜像 | 检查 Docker 的网络和 DNS。服务器访问不了镜像仓库时，可[离线导入镜像](#离线导入镜像)或[从源码构建](#2-获取镜像并启动容器)。 |
| 端口占用或无法绑定 | 使用服务器本机实际拥有的内网 IP，检查 47824 是否被占用，也可以填 `IP:其他端口`。先核实已有的 `tacit-hub` 属于哪套安装。解决端口冲突后重新执行部署命令，使用面板时选择重建容器并保留卷。 |
| `prepare` 失败或未等到就绪 | 查看 `docker logs tacit-server-prepare-1` 和 `docker logs tacit-hub`。若提示密钥缺失、权限错误或不匹配，恢复原密钥，不要重新生成。 |
| 电脑连不上 | 检查两端网络、服务器防火墙和邀请中的地址。在电脑上访问 `http://服务器IP:端口/v1/device/hello`。第一次生成邀请前可返回 401，生成后应返回含 `hub_id` 的 JSON。根路径返回 404 是预期行为。 |
| 后台提示 `config_error` | 服务端仅支持 API 模型。在 **设置 › AI** 配置模型和密钥后，自动整理会恢复。 |

### 离线导入镜像

找一台能访问镜像仓库、CPU 架构与服务器相同的可信电脑。把下面的版本号换成快速部署显示的版本，选择尚不存在的输出文件。

```sh
docker pull ghcr.io/jinsooo/tacit-hub:1.4.0
docker image save -o tacit-hub.tar ghcr.io/jinsooo/tacit-hub:1.4.0
```

把 `tacit-hub.tar` 传到服务器，执行 `docker image load -i tacit-hub.tar` 后再运行原部署命令。这里传的只有程序镜像，记录和根密钥仍保留在原来的卷中。

## 手动部署到 Linux

以下供需要自行管理宿主机目录、根密钥和网络的人使用。已经快速部署的用户可以跳过。

### 1. 生成根密钥文件（务必与数据目录分开备份）

只在全新安装时执行。用 root 账号运行以下命令，创建两个目录和一个 32 字节随机密钥文件。容器以 `bun` 用户运行，UID 和 GID 均为 1000。

```bash
(
  set -euC
  umask 077
  mkdir /etc/tacit /srv/tacit-data
  chown root:1000 /etc/tacit
  chmod 0710 /etc/tacit
  openssl rand -hex 32 > /etc/tacit/master.key
  chown 1000:1000 /etc/tacit/master.key /srv/tacit-data
  chmod 0400 /etc/tacit/master.key
)
```

根密钥必须放在数据目录外。服务进程不会生成或更换它。把 `/etc/tacit/master.key` 与 `/srv/tacit-data` 分开备份，恢复旧库时用原来的密钥。

### 2. 获取镜像并启动容器

服务端随 Mac 版发布。下例固定在 1.4.0，其他版本请先核对发布说明。

```bash
image=ghcr.io/jinsooo/tacit-hub:1.4.0
docker pull "$image" && docker tag "$image" tacit-hub:local
```

也可以在仓库根目录构建 `docker build -f hub/Dockerfile -t tacit-hub:local .`。将下方 IP 和时区换成实际值。

```bash
docker run -d --name tacit-hub --hostname tacit-hub --restart unless-stopped \
  -e TZ=Asia/Shanghai -p 192.168.1.20:47824:47824 \
  --mount type=bind,src=/srv/tacit-data,dst=/data \
  --mount type=bind,src=/etc/tacit/master.key,dst=/run/secrets/tacit_master_key,readonly \
  tacit-hub:local
```

### 3. 时区设置

时间线、每日用量和整理按所选时区归日。优先使用环境变量 `TZ`，其次是 `/data/hub.json` 的 `timezone` 字段，例如 `{"timezone":"Asia/Shanghai"}`。两处都未设且进程使用 UTC 时会提示核对时区。

### 4. 配对首台管理设备（admin）

把 `--address` 换成客户端能访问的地址，带上协议和端口。省略它可能只得到容器内部地址。新邀请会替换上一条未使用的邀请，已配对设备不受影响。

```sh
docker exec tacit-hub bun hub/src/cli.ts pair --role admin --address http://192.168.1.20:47824
```

要使用[自建 Tacit Sync](../../relay/README.zh-CN.md)，在命令末尾加上 `--relay https://sync.example.com`，替换成自己的 HTTPS 地址。此参数会配置整个设备组的同步服务。查看或采集邀请分别使用 `--role view` 或 `--role collect`，有效期 10 分钟。

其他常用命令需在服务器执行，尖括号部分换成实际值。

```sh
docker exec tacit-hub bun hub/src/cli.ts devices list
docker exec tacit-hub bun hub/src/cli.ts devices set-role <device_id> <collect|view|admin> [--force]
docker exec tacit-hub bun hub/src/cli.ts devices remove <device_id> [--force]
```

### 5. 网络接入建议

优先用局域网、Tailscale 或 WireGuard，防火墙只放行受信任的设备。使用同机 HTTPS 反向代理时，先将第 2 节中的端口映射改为 `-p 127.0.0.1:47824:47824` 再启动容器。代理转发到 `127.0.0.1:47824`，开启 WebSocket，并在邀请命令中使用代理的 HTTPS 地址。不要把设备端口直接发布到公网。

容器内 `RA_HUB_MODE=server`，只开放加密设备协议的 `/v1/device/hello`、`/v1/device` 和 `/v1/device/events`。网页和管理接口默认关闭。`--local-status-port` 只供容器内回环地址临时排障，不要对外发布。

## 6. 从旧 Mac 后台迁移到服务器

### 在两台电脑之间交接共享中枢

Mac、Windows 或服务器上的共享中枢换机时，两端使用同一个带 `hub-move` 的版本。先停掉两端的应用、后台、自动重启和整理任务，完成或取消正在预览的单段删除。保留原安装和密钥。接收端要有**空的数据目录**和可用的独立密钥存储。Mac 钥匙串里已有不同的数据库密钥时会拒绝交接，保留原密钥。

在对应电脑的仓库根目录逐步执行。把 `OLD` 和 `NEW` 换成各自的数据目录。为 `BUNDLE` 和 `KEY` 分别指定尚不存在的路径，父目录要已存在、互相独立且在两个数据目录之外。备份含**私密记录**，同时拿到包和密钥的人可以读库。分开传送，只给当前用户访问。服务器还需配置自己长期使用的 `RA_MASTER_KEY_FILE`。

如果接收端是新 Linux 服务器，先只执行第 1 节，保持后台停机。用与容器相同的用户（UID 和 GID 均为 1000）执行 `stage` 和 `activate`，设置 `RA_MASTER_KEY_FILE=/etc/tacit/master.key`，把 `NEW` 换成 `/srv/tacit-data`。封存旧库前确认该用户能读取根密钥和交接包、写入目标目录。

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

以下步骤只适用于旧 Mac 上**当前的独立数据库**，不会迁移共享中枢身份和核对谈话片段删除记录的密钥。删过谈话片段或不确定时，请从原电脑[交接共享中枢](#在两台电脑之间交接共享中枢)。[旧备份先保持离线](#备份重启与升级)。任何一步报错都应停下。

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

   这一步也可以使用刚创建的整库备份包。在旧 Mac 停机前，到「设置 › 数据与维护 › 数据库备份与验证 › 数据库备份」创建备份，确保备份后没有更改。将备份包复制到服务器上的专用目录。如果包旁有 `tacit-cut-ledger.json`，一并复制最新的这份文件。只读挂载**备份包的父目录**。将示例中的父目录路径和备份包名称都换成实际值。确保容器用户（UID 1000）能读取备份、写入空的目标目录。在提示中输入第 1 步导出的数据库密钥。

   ```bash
   (
     set -eo pipefail
     read -rs -p '旧 Mac 数据库密钥: ' tacit_db_key
     printf '\n'
     printf '%s' "$tacit_db_key" | docker run --rm -i \
       -v "/备份包父目录的绝对路径:/backups:ro" -v /srv/tacit-data:/data \
       tacit-hub:local bun hub/src/cli.ts backup restore \
       --bundle "/backups/tacit-backup-example" --data-dir /data --format database --key-stdin
   )
   ```

   恢复命令会先校验加密文字库，再写入文件。若提示无法确认备份后的删除情况，保留离线副本，改由原中枢交接。没有警告再继续第 4 步。原始音频留在录音设备上。

4. **把原 `db-key` 导入服务器 `secrets.enc`**（经标准输入传入，不落命令行参数，也不会回显）：
   ```bash
   (
     set -eo pipefail
     read -rs -p '旧 Mac 数据库密钥: ' tacit_db_key
     printf '\n'
     printf '%s' "$tacit_db_key" | \
       docker run --rm -i \
         -v /srv/tacit-data:/data \
         -v /etc/tacit/master.key:/run/secrets/tacit_master_key:ro \
         tacit-hub:local \
         bun hub/src/cli.ts keys import-db-key
   )
   ```
   命令会先用该密钥只读校验 `/data/history.db` 能否解开，验证通过后才写入 `/data/secrets.enc`。
5. **启动服务器容器并配对首台 `admin` Mac**：
   - 按第 2 节启动容器，再按第 4 节执行 `pair --role admin` 配对你的 Mac。
6. **配置 API 模型与 API Key**：
   - 服务端不自动回退到 CLI 模型；确保 `/data/models.json` 已配置 `anthropic` 或 `openai-compatible`，并设置对应的模型 API Key 后，后台整理会自动恢复。
7. **验证数据完整后，停用旧 Mac 上的本机后台自启**。

## 7. Windows 电脑（Docker Desktop）

Windows 10/11 可使用 Docker Desktop 的 WSL 2 后端和 Linux 容器。在快速部署里选 **PowerShell** 并执行命令。也可以在下载目录运行以下命令。请把示例文件名换成刚下载的实际文件名，保留浏览器自动添加的序号。启动成功后按[第 4 节](#4-配对首台管理设备admin)生成邀请。

```powershell
docker compose -p tacit-server -f '.\tacit-server.yaml' up -d --force-recreate --wait --wait-timeout 120
```

- 保留两个 Docker 卷。直接挂载 Windows 目录可能让密钥权限过宽，影响 SQLite 读写。原先手动部署使用的 `tacit-key`、`tacit-data` 卷与快速部署不同。继续使用原容器和原卷，勿重新生成密钥。
- 登录 Windows 后启动 Docker Desktop，在设置中开启登录自动启动。注销或仅通过 SSH 启动都可能让服务中断。
- 在 Windows 防火墙中仅允许受信任的网络连接选定端口。如果这台电脑也运行 Tacit 桌面版，请为容器选择不同的宿主机端口。要把另一台 Windows 电脑连过来，见 [Windows 配对指南](windows.md#在几台设备上用-tacit)。
