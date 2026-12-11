---
title: Agent Sandbox（三）：生产级 Agent 架构体系，以 kagent 与 agent-sandbox 为例
date: 2026-12-08
categories: AI Infra
tags:
  - AI Agent
  - Agent Sandbox
  - kagent
  - agent-sandbox
  - E2B
  - MCP
  - Kubernetes
  - 云原生
abbrlink: "b7831fa6"
---

# Agent Sandbox（三）：生产级 Agent 架构体系，以 kagent 与 agent-sandbox 为例

> 前两篇我们解决了两个基础问题：为什么不能拿普通 Pod 当沙箱，以及底层怎么用 gVisor 和 KVM（MicroVM / Kata）筑起隔离墙。但在真实生产环境里，光有“结实的保险箱”还不够——如何编排调度、怎么传代码装依赖、怎么在不泄露密钥的前提下让 Agent 提 PR？本篇以云原生社区的 **`kagent`** 和 **`agent-sandbox`** 为例，拼出一套完整的生产级架构。

## 一、从“能跑一个沙箱”到“敢上生产”，中间还差什么？

很多团队用 Firecracker 或 gVisor 跑通了第一个沙箱 Demo 后，准备推向业务上线时，很快会撞上五道工程墙：

1. **编排与冷启动**：同时来 500 个会话，怎么做到毫秒级分配、多轮对话复用同一个环境、闲置后自动休眠省钱？
2. **大脑与手脚解耦**：Agent 规划逻辑和底层沙箱运维怎么分开？换一个沙箱底座，业务代码要不要重写？
3. **凭证与安全（最致命）**：Agent 要拉私有 Git 仓库、改完 Bug 后 `git push` 提 PR，Git Token 放哪才不会被 Prompt Injection 偷走？
4. **代码与依赖交付**：每次现装 `npm install` / `pip install` 动辄两分钟，用户根本等不起。
5. **集群内网防线**：如果沙箱跑在自家 K8s 集群里，怎么确保它绝对碰不到隔壁的业务数据库和 K8s APIServer？

下面我们通过两个核心开源项目，把这五道墙逐一拆解。

---

## 二、认识两大核心拼图：`kagent` 与 `agent-sandbox`

在云原生 AI 基础设施生态里，这两位是目前最典型的“黄金搭档”：

### 1. `kagent`：Agent 的“大脑控制面”
[kagent](https://github.com/kagent-dev/kagent) 是 CNCF Sandbox 项目，定位是 Kubernetes 上的 Agent 运行时与控制面。它把 Agent、模型配置、工具（MCP Server）都抽象成了 K8s 原生资源，负责**任务路由、LLM 推理编排、会话管理和工具调用**。

但它本身不负责“用什么内核技术去隔离不可信代码”——这部分需要交给专门的沙箱编排层。

### 2. `agent-sandbox`：K8s 上的“沙箱调度与预热层”
[`kubernetes-sigs/agent-sandbox`](https://github.com/kubernetes-sigs/agent-sandbox) 是 Kubernetes SIG Apps 推出的官方开源项目。第一篇我们说过，K8s 缺少“有状态、单例、可休眠”的工作负载原语，`agent-sandbox` 正是用 4 个 CRD 补齐了这一层：

* **`Sandbox`**：核心资源，管理单个有状态 Pod（带稳定网络标识、持久存储和休眠/流量唤醒能力），并通过 `runtimeClassName` 插拔底层隔离引擎（**gVisor** 或 **Kata Containers**）。
* **`SandboxTemplate`**：蓝图模板，由平台团队统一锁死安全基线、基础镜像、资源配额、网络策略和 `RuntimeClass`。
* **`SandboxWarmPool`**：**预热池**，提前调度并拉起一批空白沙箱 Pod 随时待命，把 K8s 秒级的冷启动压到毫秒级。
* **`SandboxClaim`**：业务侧发出的“领用单”，Controller 瞬间从预热池里划拨一个现成的沙箱绑定给当前会话。

*(注：为了避免高频命令执行把 K8s APIServer 打垮，现代沙箱内部通常不再走 `kubectl exec` 或 SSH，而是在模板镜像里内置一个极轻量的 HTTP/gRPC 守护进程——例如 E2B 开源的 `envd`——专门处理命令流式输出、PTY 终端和文件收发。)*

---

## 三、生产级全景架构：以“自动修 Bug 并提 PR”为例

把 `kagent`、无状态 **MCP Server**、`agent-sandbox` 以及 Git 仓库（如 Bitbucket / GitHub / GitLab）串在一起，一套完整的生产级 Coding Agent 架构长这样：

```mermaid
flowchart TB
    User["用户 / Issue 触发器"]

    subgraph Control["可信区：控制面节点池（普通业务节点）"]
        Kagent["kagent<br/>(LLM 规划 · 会话编排)"]
        MCP["Sandbox MCP Server<br/>(无状态 Deployment · Streamable HTTP)"]
        Redis[("Redis<br/>session_id ↔ sandbox_id 映射 + TTL")]
        Secret[("K8s Secret / Vault<br/>Git 写 Token 仅留在此处")]
        Ctrl["agent-sandbox Controller"]
    end

    subgraph Exec["不可信执行区：沙箱专用节点池（独立 Namespace + Taint + Default-Deny）"]
        Pool["SandboxWarmPool<br/>(预热的空白 MicroVM / gVisor Pod)"]
        Pod["已分配的 Sandbox Pod<br/>- runtimeClassName: kata 或 gvisor<br/>- automountServiceAccountToken: false<br/>- 内置轻量 Daemon (如 envd)<br/>- [零] 真实 Git 写凭证"]
    end

    Git["外部代码仓 (Bitbucket / GitHub)<br/>分支保护: 锁定 main，仅放行 agent/*"]
    Registry["内网制品库代理<br/>(Nexus / PyPI / npm 缓存)"]

    User --> Kagent
    Kagent -- "MCP Tool Calls<br/>(携带 session_id)" --> MCP
    MCP <--> Redis
    MCP -. "仅内部读取" .-> Secret
    MCP -- "1. 创建 SandboxClaim" --> Ctrl
    Ctrl -- "2. 毫秒级绑定预热 Pod" --> Pool
    Pool --> Pod
    MCP -- "3. 传代码 / 发命令 / 导出 git diff" --> Pod
    Pod -. "仅允许只读拉取依赖" .-> Registry
    MCP -- "4. 校验 diff 后代推 agent/* 分支并建 PR" --> Git
```

这张图里有几个非常关键的架构设计，每一条都对应着生产环境里真实踩过的坑。

---

## 四、落地必须踩稳的 4 个核心工程细节

### 1. 零密钥沙箱（Zero-Secret Sandbox）：凭证绝不进沙箱
这是生产级 Agent 安全最重要的一条红线：**千万不要把具有写权限的 Git Token、云平台 AK/SK 或数据库密码通过环境变量塞进沙箱。**

在上面“改 Bug 并提 PR”的场景里，业界主流有两种标准解法：

* **解法 A（Coding Agent 首选）：外层 MCP Server 托管写操作**
  * 沙箱只负责“读代码 → 改代码 → 跑编译和单测”，内部**没有任何 Git 写凭证**。
  * 测试通过后，Agent 调用 MCP Server 暴露的 `submit_pr` 工具；由处于可信区的 **MCP Server** 从沙箱拉出 `git diff`，先做一轮硬规则校验（扫描 diff 是否意外包含硬编码密钥、禁止修改 CI/CD 流水线文件），再在外部用自己的 Token 强制推送到 `agent/<task-id>` 分支并创建 Pull Request。
  * 配合代码仓库侧的**分支保护（锁死 `main`/`master`）**，即便模型完全失控，最坏的后果也只是提了一个烂 PR 被人类关掉。
* **解法 B（通用多工具平台首选）：Egress / MITM Proxy 动态凭证注入**
  * 如果你的沙箱需要直接调用几十种外部 API（Jira、Slack、内部业务网关等），不可能把每个写操作都拆到 MCP Server 外面。
  * 此时可以在沙箱网络出口架设一层 **Egress Proxy**：沙箱内只放假 Token 占位符，所有出网 HTTPS 流量必须经过代理，由代理校验域名白名单和 HTTP 方法（如允许 `GET`、拒绝 `DELETE`）后，在流量离开宿主机的一瞬间动态替换为真实短期 Token。

### 2. 让 MCP Server 保持无状态（Stateless）
很多同学在看到“由 MCP Server 统一对接沙箱”时会担心：**这会不会导致 MCP Server 变成有状态服务，在 K8s 里没法水平扩容？**

答案是**把极轻量的映射状态外置，保持 MCP Server 100% 无状态**：
* 真正的“重状态”（文件、依赖、进程）都在 Sandbox 里；
* MCP Server 只需把 `session_id → { sandbox_id, user_id, last_active_at }` 存进 **Redis**，同时用 Redis 分布式锁防止并发重复创建沙箱，用定时任务按 TTL 清理闲置沙箱；
* 传输协议优先选择新版 MCP 的 **Streamable HTTP（Stateless 模式）**，避免老版 SSE 长连接把请求绑死在单个 Pod 上，从而在 K8s 里随时扩缩容、滚动升级都不中断会话。

### 3. 代码怎么送进沙箱？依赖怎么装才不慢？
* **代码交付**：
  * 中小仓库（< 100MB）：由 MCP Server 在外部浅克隆（`git clone --depth 1`）并打包流式上传到沙箱，沙箱全程零 Git 凭证；
  * 中大仓库：通过对象存储（COS / S3 / MinIO）生成 **1–2 分钟有效的只读预签名 URL**，让沙箱直接下载解压，不卡 MCP Server 带宽；
  * **小技巧**：传代码时保留 `.git` 目录（抹掉里面的认证信息），这样 Agent 和 MCP Server 都能直接用 `git diff` 拿出一份干净的标准补丁。
* **依赖安装（三层提速 + 安全）**：
  1. **模板预置**：按语言或重点业务仓，由 CI 定期把 `lockfile` 对应的依赖预装进模板镜像 / 快照，启动即就绪；
  2. **走内网制品库代理**：把 `PIP_INDEX_URL`、`NPM_CONFIG_REGISTRY`、`GOPROXY` 全指向公司受控的 Nexus/缓存代理，速度极快，且出网白名单只需放行这一个地址；
  3. **两阶段网络策略**：在初始化装依赖阶段（LLM 尚未介入）允许访问包代理，进入 Agent 自由执行阶段后直接收紧或切断外网。

### 4. 集群内跑沙箱的三道必做防线
如果沙箱直接跑在你们自己的 K8s 集群里（而不是外包给外部云沙箱），千万别漏掉这三项配置：
1. **专用节点池 + 污点隔离**：沙箱 Pod 必须通过 `Taint/Toleration` 调度到独立节点池，绝不和核心业务服务、数据库混部。
2. **禁用 ServiceAccount 挂载**：在 `SandboxTemplate` 中强制设置 `automountServiceAccountToken: false`。
3. **默认拒绝网络策略（Default-Deny `NetworkPolicy`）**：用 Cilium / Calico 封死沙箱对集群内网（RFC1918）、K8s APIServer 以及云元数据 `169.254.169.254` 的一切访问，只白名单放行 MCP Server 入站和制品库出站。

---

## 五、沙箱怎么通信？聊聊成为事实标准的 E2B 生态协议

前面提到，为了避免高频命令执行把 K8s APIServer 打垮，现代沙箱基本都放弃了 `kubectl exec` 和笨重的 SSH，转而在沙箱内部运行一个轻量的 HTTP/RPC 守护进程。

在这个通信层，开源沙箱项目 **E2B** 率先跑出了一套非常干净的接口规范。如今 **“兼容 E2B 生态协议”** 已经成了 AI 沙箱领域的事实标准——就像大模型界兼容 OpenAI API、对象存储界兼容 S3 一样：**上层 MCP Server 或业务代码只需引入官方 E2B SDK，改一下 `E2B_DOMAIN` 和 `E2B_API_KEY`，就能零改动切换不同厂商或自建的沙箱底座**（例如腾讯云开源的 Cube Sandbox 就原生兼容这套协议）。

E2B 生态协议由**控制面、数据面、边缘路由**三部分组成：

```mermaid
flowchart LR
    SDK["MCP Server / E2B SDK"]

    subgraph CP["1. 控制面 (REST / OpenAPI)"]
        API["api.&lt;domain&gt;<br/>创建 / 销毁 / 续期 / Pause & Resume"]
    end

    subgraph DP["2. 边缘路由 + 数据面 (ConnectRPC + REST)"]
        Router["Edge Router<br/>49983-&lt;sandboxID&gt;.&lt;domain&gt;"]
        Envd["沙箱内 envd 守护进程 (Port 49983)<br/>Process (流式命令/PTY) · Filesystem (文件流)"]
    end

    SDK -- "X-API-Key<br/>拿到 sandboxID + AccessToken" --> API
    SDK -- "直连数据面 (不经中心 API)" --> Router
    Router --> Envd
```

1. **控制面协议（标准 REST / OpenAPI）**：负责沙箱的生命周期管理，例如 `POST /sandboxes`（按模板创建，返回 `sandboxID` 和专属访问凭证 `envdAccessToken`）、`DELETE /sandboxes/{id}`（销毁）、`POST /sandboxes/{id}/timeout`（续期），以及 `pause` / `resume`（内存级挂起与唤醒）。
2. **数据面协议（`envd`：ConnectRPC + REST 双模）**：跑在每个沙箱内部的开源守护进程 `envd`（默认监听 `49983` 端口），同时支持基于 Protobuf 的 **ConnectRPC**（兼容 gRPC 与普通 HTTP/JSON）和标准 REST：
   * **Process 服务**：支持流式拉取 `stdout`/`stderr`、挂载后台进程、控制 PTY 终端窗口大小与信号发送；
   * **Filesystem 服务**：支持目录监听（`WatchDir`）以及走标准 HTTP 二进制流的 `/files` 上传下载，避开 JSON 编码大文件的性能损耗。
3. **边缘路由规范（Edge Routing）**：通过简洁的子域名规则 `https://<port>-<sandboxID>.<domain>`（或自定义请求头 `E2b-Sandbox-Id` + `E2b-Sandbox-Port`）把流量精准路由到指定沙箱的指定端口——访问 `49983` 是调 `envd` 控制沙箱，访问 `3000` 就能直接预览 Agent 在沙箱里刚跑起来的前端页面。

理解了这套协议，也就明白了下一节“底层底座自由切换”为什么能真正落地。

---

## 六、一套架构，两种落地演进路径

这套架构最大的工程红利，是 **`kagent` 与底层沙箱之间隔了一层标准 MCP Server**，且底层执行面可以进一步收敛到 **E2B 生态协议**：

* **早期冷启动（最快上线）**：集群里暂时没有裸金属 KVM 节点，也不想运维 `agent-sandbox`？直接让 MCP Server 用标准 E2B SDK 对接云厂商托管的 MicroVM 服务（如 E2B Cloud、腾讯云 MicroVM / Cube Sandbox），**不碰自家集群底层，两天就能跑通生产级硬隔离**。
* **中后期规模化（数据不出内网 / 降本）**：当团队有了稳定的 K8s 专用节点池后，在集群内搭好 `agent-sandbox` + gVisor/Kata（或部署兼容 E2B 协议的开源沙箱），只需替换 MCP Server 里的后端适配器（甚至只改一个域名配置），**上层 `kagent` 和业务代码一行不用改**；更进一步还能做到“日常跑集群内自有节点，高峰期自动溢流到云端托管 MicroVM”的混合弹性架构。

---

## 七、系列结语

回顾这三篇内容，其实只讲清了一件最核心的事：

1. **第一篇**看清了问题：AI Agent 执行的是不可信、有状态、间歇性的代码，普通 K8s Pod 的共享内核和默认信任模型撑不住生产安全。
2. **第二篇**选对了地基：根据宿主机条件和负载特征，在 **gVisor（用户态内核）** 和 **KVM（Firecracker / Kata 硬件虚拟化）** 之间选出合适的隔离引擎。
3. **第三篇**搭起了体系：用 **`kagent`（大脑） + 无状态 MCP Server（安全守门员） + `agent-sandbox`（预热与生命周期编排） + 零密钥设计**，把单个沙箱升级成了真正敢放进生产的工程闭环。

说到底，**让 AI Agent 变得敢用、好用，从来不是靠在 Prompt 里多写几句“请你小心一点”，而是靠扎扎实实的基础设施边界。**

---

## 参考资料

* [kagent GitHub 仓库](https://github.com/kagent-dev/kagent)
* [kubernetes-sigs/agent-sandbox GitHub 仓库](https://github.com/kubernetes-sigs/agent-sandbox)
* [E2B 开源基础设施仓库（e2b-dev/infra）](https://github.com/e2b-dev/infra)
* [gVisor 官方文档](https://gvisor.dev/docs/)
* [Firecracker MicroVM 官方仓库](https://github.com/firecracker-microvm/firecracker)
* [Kata Containers 官方文档](https://katacontainers.io/)
