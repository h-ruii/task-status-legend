# Task Status Legend

[中文说明](README.zh-CN.md)

Manage custom task statuses — the character inside `- [ ]` — in one place.

![Custom statuses in a note, and the right-click menu to change a task's status](https://raw.githubusercontent.com/h-ruii/task-status-legend/main/docs/context-menu.png)

## Features

- **Scan your vault** for the statuses you actually use, with task and file counts for each.
- **Name, color and icon** for every status. Checkboxes are drawn in the status color with any Lucide icon; optionally the whole task line takes the color, and any status can be struck through.
- **Click cycle.** Set the order a checkbox goes through when clicked (for example `[ ]` → `[/]` → `[x]` → `[-]`). Shift-click cycles backwards. Works in Live Preview, Source mode and Reading view, including callouts and embeds.
- **Context menu.** Right-click a list item or task to change it to any status, or turn a task back into a plain list item. Works on multi-line selections, as a single undo step.
- **Commands:** cycle to next / previous status, set task status…, rescan, copy the legend as a Markdown table.
- **Export:** copy the generated CSS, or copy a Markdown table of all statuses.
- **English and Chinese interface**, following Obsidian's language setting.

## Settings

| Section | What you can do |
| --- | --- |
| General | Apply styles to notes · color task text · click a checkbox to cycle · rescan automatically after edits · sort order · excluded folders |
| Click cycle | Drag rows or use the arrows to reorder; add or remove statuses |
| Statuses | Name, color, icon, strikethrough, add to / remove from cycle, delete unused statuses, create a new status |

![Status list in the settings: usage counts, name, color, icon, strikethrough, cycle](https://raw.githubusercontent.com/h-ruii/task-status-legend/main/docs/settings.png)

The vault is scanned when you first open the settings page (or run *Rescan task statuses*), never during startup, so the plugin does not slow Obsidian down. Discovered statuses are remembered, so styles apply right away on the next launch.

## Installation

Until the plugin is available in Community plugins: download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/h-ruii/task-status-legend/releases/latest) into `<your vault>/.obsidian/plugins/task-status-legend/`, then enable *Task Status Legend* in Settings → Community plugins.

## Notes

- Styles are generated from your settings, because colors and icons are chosen per status. They are attached as a constructed stylesheet (`adoptedStyleSheets`) to the main window and to every pop-out window, without adding `<style>` elements. Turn off *Apply styles to notes* to keep your theme's checkboxes.
- Clicking a checkbox rewrites only that one character in the note. In Reading view the file is changed through `Vault.process`.

## Development

Plain CommonJS, no build step: `main.js` is the source. Formatting: Prettier with tabs, print width 120.

Developed by h-ruii with the help of Claude (Anthropic's AI assistant).

## License

[MIT](LICENSE)
