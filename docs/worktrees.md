# 创建和移除 worktree

## 普通开发

- 新开的 worktree 先跑 `scripts/worktree-links.sh`，从主目录链上不进 git 的依赖（`node_modules`、`collector/vendor`、sherpa AAR 等）。Windows 前端依赖在 `windows/` 下单独运行 `bun install --frozen-lockfile`。删除 worktree 前跑 `scripts/worktree-links.sh unlink`。

## 发版

打包要求干净的 worktree。先在根目录和 `windows/` 分别运行 `bun install --frozen-lockfile`，再运行 `scripts/worktree-links.sh release`。发版目录独立保留 `node_modules` 和 `web/dist`。共用依赖可能让 whisper 的 CMake 缓存指向主目录，构建安装盘还可能把网页产物写回主目录。

## 移除前

在要移除的 worktree 里运行 `scripts/worktree-links.sh unlink`。它只解除链接。移除目录本身仍须得到授权。
