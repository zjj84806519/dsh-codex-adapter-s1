# Windows + S1 一键部署

版本标记 `dual-v0.2.38-1`，基于 DSH Adapter 0.2.38，实测宿主 DSH Desktop 0.3.0-rc.5、Remote SSH 2.4.60。保留上游显式续接，不包含 PR2 自动共享队列。上游 npm 同名包没有本分支的完整功能。

## 给 Codex 的一句指令

> 在 Windows 从 https://github.com/zjj84806519/dsh-codex-adapter-s1 的 dual-v0.2.38-1 按 docs/dual-deploy.md 部署双端，SSH 用 S1，远程项目为 /home/me/project，Windows 仅允许专用测试聊天 UUID，默认 quiet。先检查依赖、身份和已有桥，备份后安装，最后用两端专用聊天验证 Flash、Pro 的 quiet、auto_finish、notify；不得向业务聊天发测试消息或重置绑定。

把 SSH、项目路径和 UUID 换成实际值。若希望助手自动发现，请在指令中给出对应项目和专用聊天的名称。多个匹配时要核对，不能猜测接收人。

## 一次性前提

1. Windows 当前用户已安装 Git、OpenSSH 客户端、64 位 Python 3.11+（下例使用 py 启动器）、官方 Codex Desktop 和 DSH Desktop。首次打开两款应用并登录。Codex CLI 必须支持 `queue --thread --message`，使用默认 `~/.codex`。新建一个未归档的本机专用聊天，复制聊天链接末尾的 UUID。不要使用业务聊天。
2. 在 DSH 中确保 Flash 和 Pro 有可用模型及额度，策略为 quiet。安装或更新 Remote SSH 到 2.4.60，连接目标 Linux 并注册项目为 DSH 远程工作区，使 `~/.dsh/remote-workspaces` 中有对应镜像。若只有旧版，可在正常退出 DSH 后用其 `dsh plugin --profile desktop add @zhangfengshun/dsh-remote-ssh@2.4.60` 更新，重新打开并注册工作区。脚本会按 SSH 用户、主机、端口和项目匹配镜像，读取 profileId。
3. Windows 的 `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes S1 hostname` 必须已能连到本人信任的同一账号，且允许远程回环转发。先独立核实 SSH 主机指纹。**仅对自己控制的可信服务器部署**，安装会通过 SSH 标准输入传送 Hub 令牌。远端 17446 必须只监听 127.0.0.1。
4. Linux 需要 Python 3.9+、tar、ss、systemd 用户服务、Node 22+（推荐 24）、支持 app-server proxy 的 Codex CLI。Node 和 Codex 可在 PATH 或 ~/.nvm/versions/node 下。使用同一 Linux 用户登录 Codex Remote SSH，并准备专用远程聊天。不能用另一个 App Server 接管现有线程。
5. 等待任务排空并正常退出 DSH Desktop。已有版本文件完全匹配时可以保留运行。安装不会强杀程序、购买额度、自动登录或绕过签名。使用默认 desktop profile 和默认用户目录。

## 一条 PowerShell 命令

在 Windows 新目录运行。替换示例中的 S1、远端绝对路径和 UUID。使用 Python 3.11 以上版本，若无 py，可把 `py -3` 换成对应 Python 绝对路径调用。

```powershell
git -c core.autocrlf=false clone --branch dual-v0.2.38-1 --depth 1 https://github.com/zjj84806519/dsh-codex-adapter-s1.git dsh-dual; if ($LASTEXITCODE -eq 0) { py -3 .\dsh-dual\deploy\install.py --ssh S1 --project /home/me/project --thread 00000000-0000-0000-0000-000000000000 }
```

- 已有可信桥（例如现有 Windows 维护环境）必须加 `--existing-bridge`，不会再建隧道。使用脚本创建过桥的环境重复安装时也要加此参数。没有桥时会注册当前用户登录任务 `DSH Queue SSH Bridge`，跟踪 Hub 本机动态端口。
- 自定义路径加 `--dsh "D:\Apps\DeepSeek Harness"`，重复工作区加 `--mirror "C:\...\镜像目录"`。预检在命令末尾加 `--check`，只检查依赖、映射、绑定与 CLI，不能代替真实回执。
- 已有仓库重跑直接运行 `py -3 .\dsh-dual\deploy\install.py` 并加原参数。不要在包含未提交修改的工作树安装。脚本使用仓库中已构建的 lib，无需 npm 编译。旧的 npm 安装路径仅适用于上游基础版。
- 安装会替换双方 Codex 配置中的 dsh-adapter 表，保留其他 MCP。若曾手工扩展该表或自定义 systemd 单元，先比对备份。遇到已有接收器但缺失对应绑定时先恢复原绑定，禁止直接重新注册。已有未送达回执可能在服务启动后补投。
- 完成后在两端重新加载 MCP 或正常重开 Codex。已有会话可通过 dsh_worker_config 检查 config_drift，关注 pro_provider 和 pro_model，不能只看 tier。升级 Codex Desktop 后若签名或 CLI 路径变化，重新运行预检和安装。

## 运行与验收

Windows 使用签名与真实管道对端验证，仅一个白名单聊天可以显式 notify。调用 source_gate_probe 应返回 authorized=true，旁路应拒绝。Windows 回执是固定用户消息，会引发聊天轮次。S1 按接收器绑定和原聊天元数据投递工具回执，没有 Windows 单会话限制。远程映射提示指定 profileId，不能作为 SSH 权限边界。

分别在两端专用聊天发送以下指令。会实际消耗模型额度。安装器不会替你向聊天发消息，不能把进程启动视为回执通过。

> 用正式 dsh_spawn_worker 对 Flash 和 Pro 各串行测试 quiet、auto_finish、notify，任务仅执行 hostname。远程必须用工作区指定的 remote_ssh_exec。用 reviewer 和 allow_concurrent_cwd=true 做只读验收。quiet 查询终态，auto_finish 按 wake.interval_seconds 和 wake.deadline_ms 调用 dsh_worker_result 到 finished，仅 checkpoint 时续等。notify 不填目标 ID，不主动轮询。记录实际模型、任务号和结果。

检查两端主机名、实际模型、原聊天条目和 Hub 记录。每条 notify 的 dispatchId 只出现一次，对端为零，state=delivered 且 deliveredAt 在聊天条目之后。quiet 和 auto_finish 不产生回执。Windows 普通失败固定为 failed，不转发错误正文。未知提交留待核，不要删除 journal 后重投。

```powershell
Get-ScheduledTask -TaskName 'DSH Windows Queue Receiver'
Get-Content "$HOME\.config\dsh-adapter\windows-queue\receiver.log" -Tail 5
ssh S1 'systemctl --user is-active dsh-notify-receiver; journalctl --user -u dsh-notify-receiver -n 5 --no-pager'
```

## 恢复与限制

安装按阶段执行，不是双机原子事务。中途报错时先查两端状态，按安装时间选择对应备份。不要把备份上传到 GitHub。

1. Windows 把 `~/.config/dsh-adapter/windows-queue/notify-enabled.json` 写为 UTF-8 无 BOM 的 `{"enabled":false}`。排空任务，使用对应 release 的 `receiver/stop.py` 加状态目录参数协作停止。S1 用 `systemctl --user stop dsh-notify-receiver`。
2. Windows 备份在 `~/.dsh/windows-queue/backups/dual-时间戳`，部署副本在同级 releases。比对并恢复原 config.toml、ACL、接收器配置和旧任务 XML/启用状态。原来不存在的任务只移除本次新建项，保留历史绑定与 journal。需要回退插件时先退出 DSH，用匹配宿主版本的原插件和原配置恢复，旧 0.1.46 不兼容 DSH 0.3。
3. S1 备份在 `~/.local/share/dsh-codex-adapter/backups/dual-时间戳`。按差异恢复 ~/.codex/config.toml、~/.config/dsh-adapter 对应文件及 ~/.config/systemd/user/dsh-notify-receiver.service，运行 `systemctl --user daemon-reload` 并恢复原服务状态。新装时停用新服务，保留令牌和待核记录。不要覆盖安装后用户的新改动。
4. 复测 quiet，并核对登录自启。仅装 Linux 接收器可参照 [S1 单端指南](s1-notify.md)。
