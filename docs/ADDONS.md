# Make an add-on

An add-on is a folder in `addons`. Share it by sharing the folder: someone else copies it into their `addons` folder, switches it on in Settings and restarts the panel.

```text
addons/hello/
  addon.json       required: name, pages and settings
  index.js         optional: runs inside the panel (API, scheduled tasks, alerts)
  public/hello.js  optional: page scripts, styles and pictures
  README.md        optional
```

The folder name is the add-on's id: small letters, numbers and dashes.

## A working example

`addon.json`

```json
{
  "id": "hello",
  "name": "Hello",
  "icon": "HI",
  "description": "Says hello.",
  "pages": [{ "path": "/hello", "title": "Hello" }],
  "scripts": ["hello.js"],
  "settings": [{ "key": "greeting", "label": "Greeting", "hint": "What to say.", "default": "Hi" }]
}
```

`index.js`

```js
exports.create = ({ settings, logged }) => ({
  get: { '/api/hello': () => ({ text: settings.greeting }) },
  post: { '/api/hello': ({ body }) => logged({ message: 'Said hello to ' + body.name }, '/hello') }
});
```

`public/hello.js`

```js
(() => {
  const { h, header, api, post, toast } = window.PanelHost;
  window.PanelAddons.register('hello', {
    pages: {
      home(view) {
        const text = h('p', {}, 'Loading…');
        view.append(header('HELLO', 'Hello', 'An example add-on.'), text,
          h('button', { class: 'btn', type: 'button', onclick: async () => toast((await post('/api/hello', { name: 'you' })).message) }, 'Say hello'));
        api('/api/hello').then(answer => { text.textContent = answer.text; }, error => { text.textContent = error.message; });
        return () => { /* stop timers here: runs when the page closes */ };
      }
    }
  });
})();
```

## addon.json

| Field | Meaning |
| --- | --- |
| `id`, `name` | Required. `id` must match the folder name. |
| `description`, `icon`, `version`, `order` | Shown in Settings and the menu. `order` sorts the menu. |
| `needs` | Programs or accounts it needs, in plain words. |
| `detect` | Files or folders that show this add-on suits the PC, such as `"%LOCALAPPDATA%/App/app.exe"`. `?:/folder` looks on every drive. A match is suggested on the first visit. |
| `pages` | Its own pages: `path`, `title`, and `tab` for a shorter tab name. |
| `workspace` | Instead of `pages`: a menu entry with `label`, `description` and `sections` (`id`, `label`, `description`, `icon`). It gets Projects and Logs pages as well. |
| `everyWorkspace` | Sections added to every workspace. |
| `scripts`, `styles` | Files from `public` to load on every page. All files there are served at `/addons/<id>/<file>`. |
| `data` | Its files in `.mcp-data` that belong in **Export panel data**. Never list one that holds passwords or tokens. |
| `settings` | Text settings: `key`, `label`, `hint`, `default`. |
| `quick` | One line for a shortcut on the Overview. |
| `private` | `true` keeps it out of the copy made by `npm run export`. |

## index.js

`exports.config(context)` is optional. It returns `services`, `logs`, `projects` and `places` found on this PC, in the format of [projects.json](PROJECTS.md).

`exports.create(context)` returns any of these:

| Part | Meaning |
| --- | --- |
| `get`, `post` | API routes by path. Each gets `{ query, body, req, res, url, origin, json }` and returns what to send as JSON. `post` routes only accept the panel's own pages. |
| `limits` | A larger request size for a route: `{ '/api/hello': { bytes: 100000 } }`. |
| `start`, `stop` | Begin and end background work. |
| `busy` | A sentence while something must finish before the panel stops, otherwise `null`. |
| `overview` | Values added to the status every page receives. |

The context has:

| Name | Use |
| --- | --- |
| `settings`, `config` | The add-on's settings, and all of projects.json. |
| `dir`, `root`, `dataDir` | The add-on's folder, the panel's folder and the `.mcp-data` folder. |
| `registry` | `resolve(path)` gives a full path. `allow(id, path)` lets the page open that file or folder. |
| `services`, `scheduler`, `alerts`, `activity` | Services, `scheduler.register(type, …)`, `alerts.add(id, () => […])`, and the timeline. |
| `record(event)`, `logged(result, link)` | Add a line to Activity. |
| `notify(title, text)`, `open(target)` | A Windows notification, and opening a file or address. |
| `httpError(status, message)` | Throw this to answer with an error people can read. |

An add-on that fails to start is switched off for that run and shown in Alerts; the panel still starts.

## Page hooks

`PanelAddons.register(id, hooks)`. Each hook is optional, and `overview` is the status object described above.

| Hook | Returns |
| --- | --- |
| `pages` | One function per page: `home` for the first page in `addon.json`, and the last part of the address for the others (`/hello/more` is `more`). A workspace uses its section ids. Fill `view` with one heading (`header`) and return a function that stops timers. |
| `everyWorkspace` | The same, for `everyWorkspace` sections. |
| `dot(overview)` | `'on'`, `'warn'`, `'bad'` or `''` for the dot in the menu. |
| `activity(overview)` | Items for **Running now**: `{ id, name, description, active, tone, label, path }`. |
| `cards(overview)` | Overview cards: `{ active, el }`. |
| `status(overview)` | One line on its Overview workspace card: `{ text, cls }`. |
| `summary(overview)` | Boxes at the top of its workspace: `[title, value, hint]`. |
| `note(section)`, `headerAction()` | Extra content on its workspace pages. |

`window.PanelHost` has the panel's building blocks. The ones most pages need:

| Helper | Use |
| --- | --- |
| `h(tag, attributes, …children)` | Makes an element. Text is always safe to insert. |
| `header(label, title, description)` | The page heading. |
| `api(path)`, `post(path, body)` | Call the panel. A failure becomes an error with a readable message. |
| `poller(fn, ms)` | Repeats while the page is visible. |
| `toast(text)`, `confirmBox(…)`, `modal(…)` | Messages and questions. |
| `logsPanel(…)`, `serviceCard(…)`, `statCard(…)` | Ready-made parts. |

## Test it

Put tests in `addons/<id>/test/*.test.js`. `npm run check` runs them, and `npm run check:ui` opens its pages.
