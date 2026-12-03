# Your own projects

The panel works without this. With a `projects.json` file in the panel's folder, your projects get their own pages, Start and Stop buttons, logs and links. Copy `projects.example.json` to `projects.json`, edit it, then press **Restart panel** in Settings.

```json
{
  "workspaces": [{ "id": "games", "name": "Games", "short": "GM", "icon": "GM", "label": "MY GAMES", "description": "My game projects." }],
  "projects": [{ "id": "my-site", "workspace": "games", "name": "My site", "path": "my-site", "description": "What it is.",
    "urls": [{ "name": "Local site", "url": "http://localhost:5000/" }], "services": ["my-site"], "logs": ["my-site"], "docs": ["README.md"] }],
  "services": [{ "id": "my-site", "workspace": "games", "name": "My site", "exe": "node", "args": ["server.js"], "cwd": "my-site", "port": 5000,
    "url": "http://localhost:5000/", "stop": "pid", "log": "$data/logs/my-site.log" }],
  "logs": [{ "id": "my-site", "name": "My site", "path": "$data/logs/my-site.log" }]
}
```

**Paths** are inside your projects folder (Settings → Projects folder), or a full path such as `D:/Sites/shop`. `%USERPROFILE%` and other Windows variables work. `$data/` is the panel's own `.mcp-data` folder.

| Block | Fields |
| --- | --- |
| `workspaces` | A group of projects with its own menu entry: `id`, `name`, `icon`, `label`, `description`. An add-on's id (such as `websites`) puts projects in that add-on instead. |
| `projects` | `id`, `workspace`, `name`, `path`, `description`, and lists of `urls`, `services`, `logs` and `docs`. `"git": false` means it is not meant to be in git, so it is never marked as missing. |
| `services` | Programs the panel can start and stop: `id`, `name`, `exe`, `args`, `cwd`, `port`, `url`, `log`. `workspace` is the page its buttons appear on, and `confirmStop` a question to ask before stopping it. `"stop": "pid"` stops the program the panel started. |
| `logs` | `id`, `name`, `path`. `"php": true` reads it as a PHP error log. |
| `places` | Folders shown on the Overview: `name`, `path`, `note`. |
| `base` | The folder that paths start from. Replaces the projects folder in Settings. |
| `addons` | The add-ons that are on until you change them in Settings, for example `["websites"]`. |
| `gitHosts` | Names for your own git servers: `{ "git.example.com": "Work GitLab" }`. |
| `backup` | A folder of backups to watch: `{ "name": "Server", "folder": "D:/Backups" }`. You get an alert when the newest one is too old. |

A block named after an add-on holds its settings, for example `"websites": { "xampp": "D:/xampp" }`.
