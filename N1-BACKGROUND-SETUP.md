# N1 后台提醒配置说明

「设置 → 邮件通知 → N1 后台提醒与安全绑定」会用 SSH/SFTP 把只读的新邮件检查服务部署到一台 OpenWrt 类主机（下称 N1）。为避免把个人网络信息写进仓库，目标主机、主机公钥与私钥路径**不硬编码**，统一放在：

```
mail-background-config.ts
```

首次使用前，从 `mail-background-config.ts` 里的空模板填写：

| 字段 | 说明 |
|---|---|
| `host` | N1 的局域网地址或域名，例如 `192.0.2.10` |
| `port` | SSH 端口，通常 `22` |
| `username` | SSH 用户，OpenWrt 通常为 `root` |
| `hostKey` | 固定的主机公钥，格式同 `known_hosts`，例如 `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA...` |
| `keyPath` | Scripting App 可读取的私钥文件绝对路径 |

获取主机公钥可在电脑上执行：

```sh
ssh-keyscan -p 22 <host> 2>/dev/null | grep -E '^ssh-(ed25519|rsa)'
```

把整行（算法 + Base64）填入 `hostKey`，运行时会做主机公钥固定校验，不接受临时替换的密钥。

> `mail-background-config.ts` 默认是空模板，可以随仓库提交；填写了真实值之后请不要再提交该文件（可自行加入 `.gitignore` 或使用 `git update-index --skip-worktree`）。请不要把私钥或 `sk_live_` Key 发到聊天、Issue 或截图里。

其余行为（只读检查、凭据加密暂存、推送内容、停用清理）见 `README.md` 与 `MAIL-NOTIFICATION-REPORT.md`。
