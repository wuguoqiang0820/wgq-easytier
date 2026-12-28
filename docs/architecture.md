# wgq-easytier 架构与二次开发说明

## 1. 设计目标与安全边界

`wgq-easytier` 以官方开源 **EasyTier (`v2.7.2`, LGPL-3.0)** 源码（位于 `easytier/`）为基础进行二次开发与控制面封装，核心解决五个场景需求：

1. **客户端通过 SSH 远程部署服务端**：自动探查目标 Linux 架构与端口占用，直接推送插件内置的 `easytier-core` / `easytier-cli` 与伴生控制面 `etdeck-hub`（`bin/bundled/linux-{amd64,arm64}`，无需运行时下载），注册为 `systemd` 服务并放行防火墙端口。
2. **完全独立账号体系（绝不复用 DSH 登录）**：远程 Hub 独立管理用户库（bcrypt 密码哈希 + AES-256-GCM 静态加密 + Bearer 会话 + 自签 TLS TOFU 指纹校验）；DSH 插件代理层主动剥离 `Cookie` 与 `Authorization` 头，物理隔离 DSH 登录态。
3. **管理员账号仅限 SSH 注册**：
   - Hub HTTPS API 不提供任何公开注册路由；
   - 管理员用户管理接口（`POST/PUT /hub/api/v1/admin/users`）严格禁止传入或修改为 `role: "admin"`（返回 `403 Forbidden`）；
   - 只有持有目标服务器 SSH 权限的操作者，才能通过 SSH 通道执行远端 `etdeck hub register-admin` 注册管理员账号（密码经标准输入传递，不落入进程参数）。
4. **管理员配置服务器**：登录管理员账号后可免 SSH 在线配置共享内网名、CIDR、网关 IP、监听协议（TCP/UDP/WS）、中转白名单、KCP/QUIC 加速、原始 `easytier-server.toml`、启停/重启服务、查看日志及成员管理。
5. **各方通过独立账号登录共享整个 EasyTier 内网**：
   - 任意获授权成员登录后，自动获取共享内网配置（`networkName`、`networkSecret`、`peers`、`assignedIpv4/DHCP`、允许共享的子网）并启动本地 `easytier-core` 接入；
   - 客户端内置 **30 秒后台同步循环**：管理员修改服务端配置或轮换密钥（含停用/删除成员时自动触发密钥轮换）后，在线有效成员自动热重载配置无缝重连，被停用/删除账号因会话吊销且无法获取新密钥而被彻底踢出整个 EasyTier 内网。

## 2. 二次开发演进路线（`easytier/` Rust 源码）

当前 V1 通过 `etdeck`（Go 单二进制）封装官方 `easytier-core` / `easytier-cli` 进程并配合 `etdeck-hub` 实现完整账号隔离与密钥自动轮换（100% 合规于 LGPL-3.0，且在无 Rust 编译环境的机器上可秒级编译运行）。

后续在具备 Rust 工具链（`cargo` / `rustc`）的构建机或 GitHub Actions 中，可以直接在 `easytier/` 目录基础上做深度内核级二次开发：

- **原生节点鉴权插件**：利用 EasyTier `v2.7.2` 已引入的 `ManagedCredentialConfig` / `credential_file` 机制（见 `easytier/easytier-core/src/config/toml.rs`），把 `etdeck-hub` 升级为单节点短期密钥签发器，使停用成员无需轮换全网 `network_secret` 即可按单节点吊销；
- **内置移动端子网接入**：基于 `easytier/` 的 Android/iOS 库封装独立登录壳，复用同一套 `etdeck-hub` `/hub/api/v1/auth/login` 与 `/hub/api/v1/mesh/profile` 接口。
