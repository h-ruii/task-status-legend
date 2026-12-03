# Task Status Legend（任务状态图例）

[English](README.md)

在一个地方集中管理自定义任务状态，也就是 `- [ ]` 方括号里的那个字符。

![笔记里的自定义状态，以及右键改任务状态的菜单](https://raw.githubusercontent.com/h-ruii/task-status-legend/main/docs/context-menu.png)

## 功能

- **扫描全库**实际用到的状态字符，给出每种状态的任务数和文件数。
- **给每个状态命名、配色、配图标**：复选框按状态颜色画，可配任意 Lucide 图标；可选让整行任务文字也上色，也可以给某个状态加删除线。
- **点击循环**：自己定点击复选框时依次切换的顺序（例如 `[ ]` → `[/]` → `[x]` → `[-]`），按住 Shift 点击反向切换。实时预览、源码模式、阅读视图都能用，callout 和嵌入里的复选框也可以。
- **右键菜单**：在列表行或任务行上右键，直接改成任意状态，或改回普通列表行。支持多行选区，撤销一次即可还原。
- **命令**：切换到下一个 / 上一个状态、选择任务状态…、重新扫描、复制图例为 Markdown 表格。
- **导出**：复制生成的 CSS，或复制所有状态的 Markdown 表格。
- **中英双语界面**，跟随 Obsidian 的语言设置。

## 设置

| 分组 | 能做什么 |
| --- | --- |
| 通用 | 应用样式到笔记 · 任务文字跟随状态颜色 · 点击复选框按循环顺序切换 · 编辑后自动重新扫描 · 排序方式 · 排除文件夹 |
| 点击循环顺序 | 拖动整行或用箭头调整顺序，加入 / 移出状态 |
| 状态列表 | 名称、颜色、图标、删除线，加入 / 移出循环，删除未使用的状态，新建状态 |

![设置页的状态列表：使用次数、名称、颜色、图标、删除线、循环](https://raw.githubusercontent.com/h-ruii/task-status-legend/main/docs/settings.png)

第一次打开设置页（或执行「重新扫描任务状态」）时才扫描全库，启动时不扫描，不拖慢 Obsidian。扫描到的状态会记下来，下次启动不用扫描就能直接上样式。

## 安装

上架社区插件之前：从 [最新发布](https://github.com/h-ruii/task-status-legend/releases/latest) 下载 `main.js`、`manifest.json`、`styles.css`，放进 `<你的库>/.obsidian/plugins/task-status-legend/`，然后在 设置 → 第三方插件 里启用 *Task Status Legend*。

## 说明

- 颜色和图标是按状态各自设置的，所以样式由设置生成，以 constructable stylesheet（`adoptedStyleSheets`）挂到主窗口和每个弹出窗口上，不往页面插 `<style>` 元素。关掉「应用样式到笔记」就恢复主题原来的复选框。
- 点击复选框只改笔记里那一个字符；阅读视图下通过 `Vault.process` 改文件。

## 开发

纯 CommonJS，无需构建：`main.js` 就是源码。格式：Prettier，Tab 缩进，行宽 120。

由 h-ruii 在 Claude（Anthropic 的 AI 助手）协助下开发。

## 许可

[MIT](LICENSE)
