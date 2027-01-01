# wgq-easytier

基于 **EasyTier (`v2.7.2`)** 二次开发的跨平台 **SSH 远程部署 + 独立账号控制面 + 全网共享内网客户端**（单二进制 `etdeck` + 可选 DSH Web 插件）。

## 核心特性

- **客户端 SSH 一键部署远程服务端**：只读环境探查 → 自动匹配 `linux/amd64` 或 `linux/arm64` → 直接通过 SFTP 推送插件内置的 `easytier-core`、`easytier-cli` 与 `etdeck`（无需联网下载） → 生成 `easytier-server.toml`（默认锁定中转白名单防白嫖）与 `hub.json` → 注册 `easytier-server.service` 与 `easytier-hub.service` → 自动放行防火墙端口（TCP/UDP 11010、WS 11011、Hub HTTPS 18500）。支持密码与 `.pem` / OpenSSH / PKCS#8 私钥登录。
- **完全独立账号登录（绝不复用 DSH 登录）**：远程 `etdeck-hub` 自带独立加密账号存储（bcrypt + AES-256-GCM）与自签 TLS TOFU 指纹校验。即使挂载在 DSH Web 插件中，也会强制剥离 DSH 鉴权头，彻底隔离账号体系。
- **管理员账号仅限 SSH 注册**：远程 Hub HTTPS API **不开放**公开注册或管理员提权接口；注册 `admin` 管理员账号只能通过客户端发起 SSH 连接在远端本机完成注册。
- **管理员配置服务器**：登录 `admin` 账号后可直接管理共享内网参数（网名、CIDR、网关 IP、监听端口、中转白名单、KCP/QUIC 加速）、在线编辑 `easytier-server.toml`、启停重启服务、查看远端日志、增删停用普通成员，并支持一键/自动轮换内网密钥。
- **各方凭账号登录共享整个 EasyTier 内网**：各成员只需在客户端输入远程服务器地址 + 独立账号密码，一键加入共享 EasyTier 虚拟内网，优先 P2P 打洞直通（UDP/IPv6），支持全网互通（TUN 模式）或免管理员端口转发（No-TUN 模式），并实时展示全网节点拓扑与延迟。

## 目录结构

| 路径 | 说明 |
|---|---|
| `easytier/` | 拉取自上游 `EasyTier/EasyTier` (`v2.7.2`) 的完整 Rust 源码，用于后续内核级二次开发 |
| `cmd/etdeck/` | 单二进制命令行入口（本地 Web 控制台、远程 Hub 服务、SSH 部署/注册、账号与内网 CLI） |
| `internal/hub/` | 远程伴生控制面 `etdeck-hub`（HTTPS + TOFU TLS、加密账号库、SSH 独占管理员校验、配置与密钥轮换） |
| `internal/deploy/` | SSH 只读探查、远程部署、SSH 独占管理员注册、SSH 卸载回收 |
| `internal/easytier/` | EasyTier v2.7+ TOML 渲染与校验、插件内置离线二进制加载（`bin/bundled/`）、`easytier-cli -o json` 拓扑解析、本地子进程托管 |
| `internal/sshx/` | SSH/SFTP 客户端（支持密码、`.pem`/OpenSSH/PKCS#8 私钥、TOFU `known_hosts`、sudo 提权） |
| `internal/app/` | 客户端业务编排与 30 秒后台配置/密钥自动热同步 |
| `internal/web/` | 内置离线 Web 控制台（共享内网、SSH 远程部署、SSH 注册管理员、服务器与成员管理、跨平台客户端下载中心） |
| `dsh/` | 轻量零启动成本 DSH Web 插件桥接层（剥离 DSH 鉴权头，完全独立登录，内置跨平台客户端下载与本机 APK 直下） |
| `android/` | 原生 Kotlin + Jetpack Compose Android (`arm64-v8a`) 客户端（`easytier-android-jni`、TOFU TLS、TUN 全网互通 & No-TUN `22118` 远控转发、固定 IP 租约管理、30 秒密钥热同步） |
| `dev/Dockerfile.android` | 独立可复现的 Android `arm64-v8a` 构建镜像定义（Rust 1.95 + NDK + SDK 35 + Gradle） |
| `docs/architecture.md` | 架构设计与 EasyTier 二次开发演进说明 |

## 快速开始

### 1. 编译客户端与打包插件内置离线二进制（`linux/amd64` + `linux/arm64`）

```bash
chmod +x ./scripts/build-all.sh
./scripts/build-all.sh ./dist
```
该脚本会编译 `./bin/etdeck` 并自动将 `linux/amd64` 与 `linux/arm64` 的 `easytier-core`、`easytier-cli` 与 `etdeck` 打包至 `./bin/bundled/` 内置在插件中，运行时与 SSH 部署全程无需联网下载。

### 1.1 编译 Android (`arm64-v8a`) 正式签名 APK

```bash
./scripts/build-android.sh ./dist
```
该脚本通过 Docker 交叉编译 `easytier-android-jni`（`libeasytier_android_jni.so`），运行 Kotlin 单元测试并打包签名输出至 `./dist/etdeck-android-arm64.apk`（首次会自动在 `~/.etdeck/android-release.keystore` 生成持久化签名密钥，保证后续版本可覆盖升级）。构建完成后，DSH 插件与独立 Web 控制台的 **「客户端下载」** 标签页会自动识别为 **「本机已有包」**，支持本机直下、SHA-256 校验、自定义镜像覆写及生成不含密码的 `etdeck://connect?...` 手机快捷接入配置码。

### 2. 启动本地 Web 控制台

```bash
./bin/etdeck serve --addr 127.0.0.1:18510
```

打开浏览器访问 `http://127.0.0.1:18510`：
1. 进入 **「SSH 远程部署」**：输入目标 Linux 服务器 SSH 信息，先点「只读探查环境」，再点「开始 SSH 部署」（可顺带填写初始管理员账密，经同一条 SSH 通道注册）。
2. 如需追加新的管理员账号，进入 **「SSH 注册管理员」**：必须提供服务器 SSH 连接信息才可注册 `admin`。
3. 进入 **「服务器与成员管理」**（仅 `admin` 可见）：调整服务器监听/CIDR/加速参数，创建普通成员 (`user`) 账号并分发给各方。
4. 各方在各自电脑打开 `etdeck serve`（或 DSH 插件），在 **「共享内网」** 输入服务器地址与独立账密登录，点击 **「加入共享内网」** 即可全网 P2P 互通。

### 3. CLI 常用命令

```bash
# SSH 部署远程服务器并顺带注册初始管理员
./bin/etdeck server deploy --host 1.2.3.4 --user root --key-file ~/.ssh/id_ed25519 \
  --admin-user admin --admin-pass 'StrongPass123!'

# 仅通过 SSH 注册额外管理员账号
./bin/etdeck server register-admin --host 1.2.3.4 --user root --key-file ~/.ssh/id_ed25519 \
  --username opsadmin --account-password 'StrongPass123!' --role admin

# 各方凭独立账号登录并加入共享内网
./bin/etdeck account login --host 1.2.3.4 --port 18500 --username alice --password 'AlicePass123!'
./bin/etdeck mesh join 1.2.3.4
```

### 4. 作为 DSH Web 插件管理（原生 `@wgq/workbench-ui` 界面）

```bash
dsh plugin --profile web add link:/home/wuguoqiang/orca/projects/wgq-easytier
```
重启 `dsh --profile web` 后，在插件管理进入 **「EasyTier 内网共享 (ETDeck)」** 即可直接管理：
- **零启动拖累**：DSH 启动时不拉起子进程，且 DSH 重启/关闭**不会断开**后台独立运行的 `etdeck serve` 与 EasyTier 内网隧道；可在插件内一键「后台启动独立服务」或「安装为 systemd 常驻服务」。
- **视觉与响应式统一**：严格遵循 `@wgq/workbench-ui`（自动桥接 DSH `--dsw-alias-*` 亮暗双主题、4 格运行总览条、分段胶囊导航、表头吸顶滚动表、深色终端框与 PC 居中弹窗 / 手机 Bottom Sheet），并通过 `npm run lint:ui` 机械校验。
- **鉴权彻底隔离 & 凭据中心注入**：代理层强制剥离 DSH 的 `Cookie`、`Authorization` 与 `X-DSH-*` 头，**绝不复用 DSH 登录**；同时可选解耦对接 `@wgq/dsh-auth` 凭据中心（`wgqAuth` v1），支持在服务端安全注入 **SSH 主机凭据**（部署/探查/卸载/SSH 注册管理员）与 **账号密码凭据**（独立登录与初始管理员注册），浏览器全程零明文。
