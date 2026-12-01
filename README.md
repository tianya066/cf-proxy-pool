# cf-proxy-pool

部署在 **Cloudflare Workers** 上的动态免费代理池。多源聚合 → 去重 → 滚动验活 → 对外提供一条**普通订阅链接**。

默认订阅格式就是最通用的纯文本，每行一条 `ip:port`，直接丢给任何订阅转换器（subconverter / Clash 转换站 / 自己的脚本）都能用。

```
https://cf-proxy-pool.<你的 workers.dev 子域>.workers.dev/sub
```

> 部署命令：`npx wrangler deploy`（需先 `npx wrangler login`）。子域在后台 Workers & Pages 页设置。

---

## 一、功能

| 能力 | 说明 |
|---|---|
| 多源聚合 | 15 个上游（proxifly / monosans / TheSpeedX / mmpx12 / ALIILAPRO / vakhov / hideip.me / roosterkid / proxy4parsing / clarketm / 89ip），单源失败自动重试一次且不影响整体 |
| 去重合并 | 按 `协议://ip:port` 归一，记录来源、首次/最近出现时间 |
| 自动淘汰 | 连续 6 轮抓不到、或连续 3 次探测失败，即从池中移除 |
| 滚动验活 | 每 5 分钟 cron 用 `cloudflare:sockets` 对 600 个条目做 TCP 探测（并发 5），约 1 小时轮转覆盖全池 |
| 多格式输出 | 纯文本 / base64 / Clash YAML / Surge / CSV / JSON |
| 边缘缓存 | KV（推荐）或 Cache API 兜底，响应带 60s 缓存头 |
| 运行可观测 | `GET /api/stats` 的 `lastRefresh` 字段给出最近一次刷新的触发源、批量与实际验活数 |

---

## 二、订阅与接口

### 订阅（给客户端用）

| 路径 | 输出 |
|---|---|
| `/sub` | **默认**：纯文本，每行 `ip:port` |
| `/sub?scheme=1` | 纯文本，每行 `http://ip:port`（转换器更友好） |
| `/sub?format=base64` | 标准 base64 订阅（v2rayN 类客户端） |
| `/sub?format=clash` | Clash / mihomo / Stash 的 `proxies:` YAML |
| `/sub?format=surge` | Surge / Shadowrocket 行格式 |
| `/sub?auto=1` | 按 User-Agent 自动选格式 |

通用参数：

```
limit=200        返回条数，上限 2000
alive=1          只要验活通过的（/sub 默认开启）
strict=1         严格模式：只返回验活通过的；不加则由未验证的补齐条数
type=http|socks5 协议过滤
region=CN        按来源地区过滤
maxLatency=1500  延迟上限（毫秒）
sort=latency|verified|random|sources
scheme=1         输出带协议前缀
```

示例：

```
/sub?limit=200&alive=1&type=http&sort=latency&scheme=1
/sub?limit=200&strict=1&sort=latency
/sub?format=base64&type=socks5&maxLatency=2000
```

### API

```
GET /api/proxies?limit=100&alive=1&type=socks5&region=CN&format=json
GET /api/stats                 池状态 + 各源健康度
GET /api/check?proxy=1.2.3.4:8080&mode=http     单条实时探测
GET /api/refresh?token=***&validate=20          强制刷新
GET /health
```

`mode=tcp` 只验证 TCP 握手（快，但不保证对方真能代理）；`mode=http` 走完整 HTTP 代理握手并请求 `gstatic.com/generate_204`（慢，但结果可信）。

---

## 三、部署

### 1. 装依赖

```powershell
cd cf-proxy-pool
npm install
```

### 2. 登录 Cloudflare

```powershell
npx wrangler login
```

或者用 API Token（CI 里更合适）：

```powershell
$env:CLOUDFLARE_API_TOKEN = "你的 token"
```

### 3. （强烈建议）建 KV

```powershell
npx wrangler kv namespace create PROXY_KV
```

把打印出来的 `id` 填进 `wrangler.toml`，并取消 `[[kv_namespaces]]` 那几行的注释。

不建也能跑，但池子会退化成 **每个边缘节点各存一份** 的 Cache API，不同地区拿到的快照可能不一致。

### 4. 部署

```powershell
npx wrangler deploy
```

输出里会给你一个 `https://cf-proxy-pool.<你的子域>.workers.dev`，这就是订阅链接的根。

### 5. 设置刷新口令（可选但建议）

```powershell
npx wrangler secret put REFRESH_TOKEN
```

设置后 `/api/refresh` 必须带 `?token=...`。

---

## 四、本地开发

```powershell
npm run dev            # wrangler dev，本地 8787 端口
npm run test:local     # 纯 Node 跑一遍真实抓取 + 渲染，产物写到 out/
npm run check          # 语法检查
```

---

## 五、参数与限制

- **并发上限**：Workers 单次调用最多 6 条出站 TCP，探活并发固定为 5。
- **cron 批大小**：`wrangler.toml` 里的 `VALIDATE_BATCH`（默认 200）。按 5 分钟一轮算，全池约 1.5~2 小时轮完一遍。
- **冷启动**：第一次请求会同步抓一遍所有源，约 5~15 秒；之后走缓存。
- **KV 值上限** 25MB，4000 条左右约 700KB，够用。

---

## 六、已知边界

1. 免费代理天然高失活，**订阅里的条目随时可能失效**，客户端侧建议开健康检查。
2. `mode=tcp` 只能证明端口开着，不保证是能用的 HTTP 代理；对准确性要求高时用 `/api/check?mode=http` 单条复核。
3. 这些代理**不要用来传输凭据**（Cookie / token / 密码），出口不可信。
4. 本项目只做「列表聚合」，不做流量转发；Worker 本身不是 forward proxy。

---

## 七、License

MIT
