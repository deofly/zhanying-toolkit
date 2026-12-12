# zhanying-toolkit — 跨项目通用工具库（Monorepo）

用于集中沉淀 **BMLive**、**Nodework** 及未来其他系统共享的无业务耦合基础能力，避免在多个仓库之间复制和维护两套逻辑。

## 目录结构

```text
zhanying-toolkit/
├── packages/
│   ├── browser-agent/    # @zhanying/browser-agent（隔离浏览器、验签配方、SDK 与 MCP）
│   └── slider-captcha/   # @zhanying/slider-captcha（滑动拼图验证码：Node 服务端 + 框架无关 DOM + React）
└── .github/workflows/
    └── publish.yml       # 打 tag 自动编译并发布 .tgz 到 GitHub Releases
```

后续有新的通用能力（如通用限流、邮件模板、脱敏日志、Webhook 验签等），直接在 `packages/<kit-name>/` 下新建独立子包即可。

## 发布新版本

1. 更新目标子包版本号（例如 `packages/slider-captcha/package.json` 的 `version`），提交并推送到 `main`；
2. 推送对应格式的 tag（`<package-dir>-v<version>`）：
   ```bash
   git tag slider-captcha-v0.1.0
   git push origin slider-captcha-v0.1.0
   ```
3. GitHub Actions 会自动编译 CJS / ESM / `.d.ts`（含 `/server`、`/dom`、`/react`、`/protocol` 与 `src/styles.css`）并上传到 GitHub Release：
   `https://github.com/deofly/zhanying-toolkit/releases/download/slider-captcha-v0.1.0/zhanying-slider-captcha-0.1.0.tgz`

## 在业务项目中安装（npm / pnpm 通用，零密钥）

```json
{
  "dependencies": {
    "@zhanying/slider-captcha": "https://github.com/deofly/zhanying-toolkit/releases/download/slider-captcha-v0.1.0/zhanying-slider-captcha-0.1.0.tgz"
  }
}
```

升级版本时只需修改版本号 URL 并执行 `npm install` / `pnpm install`，锁文件会自动固定 SHA-512 校验值。


## 浏览器只读观察插件

见 [browser-agent 接入说明](packages/browser-agent/README.md)。该包通过 `browser-agent-v<version>` 标签独立发布。CI 分别校验两个包的文件清单。浏览器包本地可运行 `pnpm --filter @zhanying/browser-agent smoke:chrome`，该命令会启动临时隔离窗口，仅用本地页面样本验证采集与拦截。
