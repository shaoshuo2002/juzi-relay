# juzi-relay（Railway 版）

xn·橘汁模块的中转服务，逻辑照搬 Cloudflare Worker 版
（`~/workspace/juzi-relay-pages/_worker.js`），改用 Railway 出口，
因为 Cloudflare 版（juzi-relay.pages.dev）在用户手机上测试报 HTTP 567，
疑似橘汁上游拦截 Cloudflare 出口；Railway 新加坡 `*.up.railway.app`
已验证国内可达。

## 接口（与 Worker 版一致）

- `POST /`：JSON `{ token, url, headers, bodyBase64 }`，转发到
  https 且路径以 `/api/` 开头的上游，返回
  `{ status, contentType, bodyBase64 }`。token 固定值与模块一致，不要改。
- `GET /seg/...?t=<token>&u=<base64url 目标>`：分片/密钥代理，支持 Range，
  `ct=key` 时回 octet-stream，否则 video/MP2T；`m=probe` 只探活。
- `GET /pl/...?t=<token>&u=<base64url 目标>`：HLS 清单代理，
  把分片和 EXT-X-KEY/MAP 的 URI 改写成 `/seg/` 形式。
  改写用的 origin 按 `x-forwarded-proto` / `x-forwarded-host` 还原，
  适配 Railway 反向代理。
- 其它非 POST 请求（含 `GET /`）：405 `juzi-relay: POST only`。
- token 错误：403 `juzi-relay: forbidden`。

## 运行

只用 Node 内置模块 + 全局 fetch，需要 Node >= 18，无依赖。

```bash
npm start          # 监听 process.env.PORT || 3000，0.0.0.0
```

## Railway 部署（待执行，本次未部署）

1. Railway 新建服务，来源选这个目录（GitHub 仓库或 CLI 上传均可），
   启动命令默认 `npm start` 即可，Railway 会注入 `PORT`。
2. 区域选 Singapore，生成 `*.up.railway.app` 域名。
3. 把该域名根地址填进 xn·橘汁模块设置「中转地址」，
   点「测试中转 Worker」应显示 ✅。
4. 中转地址不要公开分享：token 是固定公开值，别人能拿去用额度。

免费/试用额度内使用，不要绑卡付费。
