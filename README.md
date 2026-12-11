# zhanying-toolkit — 跨项目通用工具库（Monorepo）

用于集中沉淀 **BMLive**、**Nodework** 及未来其他系统共享的无业务耦合基础能力，避免在多个仓库之间复制和维护两套逻辑。

## 目录结构

```text
zhanying-toolkit/
├── packages/
│   └── slider-captcha/   # @zcbiz/slider-captcha（滑动拼图验证码：Node 服务端 + 框架无关 DOM + React）
└── .github/workflows/
    └── publish.yml       # 打 tag 自动构建并发布到 GitHub Packages
```

后续有新的通用能力（如通用限流、邮件模板、脱敏日志、Webhook 验签等），直接在 `packages/<kit-name>/` 下新建独立子包即可。

---

## 首次建仓与发布引导（3 步完成）

### 第 1 步：在 GitHub 创建仓库并推送
1. 在 GitHub 账号 `deofly` 下新建仓库 **`zhanying-toolkit`**（私有或公开均可，不要勾选初始化 README）。
2. 在本目录执行：
   ```bash
   cd /Users/yingzhan/src/zhanying-toolkit
   git remote add origin git@github.com:deofly/zhanying-toolkit.git
   git push -u origin main
   ```

### 第 2 步：选择发布源（推荐 GitHub Packages 私有源 或 公开 npm）
- **方案 A：GitHub Packages 私有源（推荐，配合现有 GitHub 账号 `deofly` 零额外平台）**
  1. 将 `packages/slider-captcha/package.json` 的 `"name"` 改为 `"@deofly/slider-captcha"`，去掉 `"private": true`，补充：
     ```json
     "publishConfig": {
       "registry": "https://npm.pkg.github.com"
     },
     "repository": {
       "type": "git",
       "url": "https://github.com/deofly/zhanying-toolkit.git",
       "directory": "packages/slider-captcha"
     }
     ```
  2. 打 tag 推送，GitHub Actions 会自动构建并发布（无需手配密钥，直接用内置 `GITHUB_TOKEN`）：
     ```bash
     git tag slider-captcha-v0.1.0
     git push origin slider-captcha-v0.1.0
     ```
  3. 在 GitHub 生成一个仅含 `read:packages` 权限的只读 PAT，在 BMLive 和 Nodework 的 `.npmrc`（及 CI / Docker build secret）配置：
     ```ini
     @deofly:registry=https://npm.pkg.github.com
     //npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
     ```
- **方案 B：公开 npm（最省心，Docker / CI / ECS 零密钥）**
  - 本工具库不含任何业务密钥或私有逻辑；如果直接发布公开包（如 `@zcbiz/slider-captcha`），BMLive 和 Nodework 的 `npm ci` / `pnpm install` / Dockerfile 无需任何 Token 配置即可直接安装。

### 第 3 步：切换 BMLive 与 Nodework 到远端包依赖
发布成功后，在 BMLive 和 Nodework 两边只需：
1. 删除临时本地目录 `packages/slider-captcha`；
2. 将 `package.json` 中的依赖改为已发布的版本号（如 `"@deofly/slider-captcha": "^0.1.0"`）；
3. 业务代码**一行不用改**（import 路径与 API 契约完全一致）。

---

## 本地开发与同步过渡命令

在正式推上远端发布前，如果你修改了 `/Users/yingzhan/src/zhanying-toolkit/packages/slider-captcha`，可以用以下方式快速验证并同步到下游仓库：

```bash
cd /Users/yingzhan/src/zhanying-toolkit
pnpm install
pnpm build
```
