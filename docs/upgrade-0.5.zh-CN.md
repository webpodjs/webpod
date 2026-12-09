# 升级到 0.5

[English](upgrade-0.5.md) | [简体中文](upgrade-0.5.zh-CN.md)

本页介绍基于 0.4.x 构建的应用迁移到 0.5.0 时需要修改或应当了解的内容。发布说明列出了全部变更；本页只包含需要应用做出处理的部分。

## Vite 插件的路径

- **资源位于 SDK 版本目录之下**，与 webpodexec.top 相同。它们原来位于 `<base>webpod/<name>/`，现在位于 `<base>webpod/v0.5.0/engine/`、`fs-worker/`、`net-worker/`、`host-exec/` 和 `images/<name>/`；构建产物位于 `dist/webpod/v0.5.0/` 下。
  - `virtual:webpod` 的 `base`、`urls` 和 `images` 使用新路径。如果你的代码自己拼写路径（例如 `"/webpod/fs-worker/worker.js"`），请改为从 `base` 或 `urls` 获取。
  - 如果你曾把插件的 `path` 设为 `"webpod/v<version>"` 来得到这种布局，请改回 `"webpod"` 或删除该选项。
- **执行源的文件同样位于 `webpod/v0.5.0/` 下**，在 `dist-exec/` 中以及 `vite dev` 和 `vite preview` 下都是如此。iframe 页面现在是 `webpod/v0.5.0/sdk/exec-frame.html`，原来是根路径下的 `sdk/exec-frame.html`。
  - `executionOrigin.url` 仍然是 `dist-exec/` 的托管位置。
  - 如果你曾把 `url` 指向 webpodexec.top 的版本目录（`https://webpodexec.top/webpod/v0.4.2/`），请改为 `https://webpodexec.top/`。
  - `bootPod({ executionOrigin: "<某个 exec-frame.html 的 URL>" })` 同样适用于 `dist-exec/` 的副本和 webpodexec.top：两者布局相同。
- **为旧路径编写的响应头规则**（`/webpod/fs-worker/*`，以及执行源中的 `/sdk/*`、`/host-exec/*` 等）现在必须包含版本目录。`dist-exec/_headers` 已包含新规则。
  - 发布版本的 `fs-worker/`、`net-worker/` 和 `host-exec/` 可以永久缓存（`Cache-Control: public, max-age=31536000, immutable`），执行源的 `sdk/` 也可以。`vite preview` 会发送这个响应头，`dist-exec/_headers` 中也有它。
  - `engine/` 和 `images/` 请保持重新验证：它们是你自己的目录（[部署](deploy.zh-CN.md)，“`vite build` 的产物”）。
