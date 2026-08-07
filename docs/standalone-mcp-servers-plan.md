Да. На высоком уровне тебе предстоит не просто “разнести папки”, а превратить каждый `servers/*` из workspace-пакета в полноценный npm/MCP-артефакт с собственным жизненным циклом: install, build, start, config, docs, smoke test.

Я посмотрел только структуру и манифесты, без изменений. Важное: часть работы уже начата. У каждого сервера есть `package.json`, `tsconfig.json`, `README.md`, `server.manifest.json`, `dist/`. В корне уже есть `scripts/export-standalone.mjs` и `verify-standalone.mjs`, то есть идея standalone-экспорта уже заложена. Но это еще не то же самое, что “каждый сервер можно независимо установить как обычный MCP server”.

**Именование: `@agent-forge` внутри, `@forge-memory` / `@forge-drupal` снаружи**

Три слоя — не путать:

| Где | Scope | Пример |
|---|---|---|
| Монорепо (dev) | `@agent-forge/*` | `@agent-forge/mcp-core`, `@agent-forge/server-local-memory-search` |
| npm — local memory | `@forge-memory/*` | `@forge-memory/server-local-memory-search` |
| npm — Drupal / web | `@forge-drupal/*` | `@forge-drupal/server-drupal-runtime-inspect` |

Внутри репозитория ничего массово не переименовываем: `workspace:*`, imports и `packages/*` остаются `@agent-forge`.  
`export-standalone.mjs` выбирает publish-scope по группе сервера и генерирует **отдельный** `package.json` — это то, что ставит команда.

**Две npm organization** (создать, если имена свободны на npmjs.com):

- **`forge-memory`** — indexer + search
- **`forge-drupal`** — все Drupal MCP + web-observe

Маппинг publish-пакетов:

```text
@forge-memory/server-local-memory-search
@forge-memory/server-local-memory-indexer

@forge-drupal/server-drupal-runtime-inspect
@forge-drupal/server-drupal-codebase-introspect
@forge-drupal/server-drupal-config-intelligence
@forge-drupal/server-drupal-content-model
@forge-drupal/server-drupal-operations-debug
@forge-drupal/server-drupal-render-theming
@forge-drupal/server-web-observe-capture
```

Паттерн имени: `@<org>/server-<manifest-id>` (manifest id = имя папки в `servers/`).

Registry: **[npmjs.com](https://www.npmjs.com/)**, scopes `@forge-memory` и `@forge-drupal`.  
GitHub **не** используем для доставки пакетов команде — только как **место разработки** и **бэкап исходников**.  
Shared-библиотеки (`mcp-core`, `drupal-api-client`, …) **не публикуем** — они зашиваются в bundle каждого сервера.

| Роль | GitHub | npm |
|---|---|---|
| Разработка monorepo | ✅ | — |
| Бэкап / история / CI | ✅ | — |
| Установка MCP командой | — | `@forge-memory/*`, `@forge-drupal/*` |
| Confluence | — | гайд по install & usage |

**Установка для члена команды** (подробный гайд — в **Confluence**, см. runbook в конце):

```bash
npm install -g @forge-memory/server-local-memory-search
npm install -g @forge-drupal/server-drupal-runtime-inspect
```

```json
{
  "mcpServers": {
    "local-memory-search": {
      "command": "server-local-memory-search",
      "env": {
        "LOCAL_VECTOR_SEARCH_DATA_ROOT": "/home/you/.agent-forge/local-memory-search"
      }
    }
  }
}
```

**Главная проблема**

Сейчас несколько серверов завязаны на монорепо через:

```json
"@agent-forge/mcp-core": "workspace:*"
"@agent-forge/drupal-api-client": "workspace:*"
"@agent-forge/filesystem-index": "workspace:*"
```

Вне pnpm workspace такие зависимости не установятся. Это центральная развилка плана.

У тебя есть три варианта:

1. **Публиковать общие пакеты отдельно**
   Например `@agent-forge/mcp-core`, `@agent-forge/drupal-api-client`, `@agent-forge/filesystem-index`.
   Тогда серверы остаются маленькими, но появляется управление версиями shared-библиотек.

2. **Бандлить shared-код внутрь каждого сервера**
   Это ближе к текущему `export-standalone.mjs`: esbuild собирает сервер в один `dist/index.js`, а внешними оставляет только тяжелые/native зависимости вроде `@modelcontextprotocol/sdk`, `@lancedb/lancedb`, `playwright`.
   Это проще для пользователя: поставил один сервер, запустил.

3. **Скопировать shared-код в каждый сервер**
   Обычно хуже: быстро появляется дублирование, расхождения и боль при фиксе багов. Я бы выбирал это только если ты сознательно хочешь полностью независимые репозитории без shared packages.

Мой вкус: для твоего проекта лучше **bundle-first** для серверов, а shared packages оставить внутренними библиотеками монорепо. Потом, если появится внешний API, можно публиковать `mcp-core` отдельно.

**Что именно предстоит сделать**

1. **Классифицировать серверы по степени готовности**

`local-memory-indexer` и `local-memory-search` уже ближе к самостоятельным: у них нет `workspace:*` зависимостей.

Drupal/web серверы требуют больше работы:

- `drupal-codebase-introspect`
- `drupal-config-intelligence`
- `drupal-content-model`
- `drupal-operations-debug`
- `drupal-render-theming`
- `drupal-runtime-inspect`
- `web-observe-capture`

Они используют общий `mcp-core`, а часть еще `drupal-api-client` и `filesystem-index`.

2. **Убрать зависимость standalone-пакетов от корневого workspace**

Каждый сервер должен собираться так, чтобы вне репозитория не требовались:

- корневой `tsconfig.json`
- `pnpm-workspace.yaml`
- `packages/*`
- path alias `@agent-forge/*`
- корневой `node_modules`

Если выбираешь bundling, задача такая: вход `src/index.ts`, выход `dist/index.js`, все `@agent-forge/*` зашито внутрь bundle, а реальные внешние зависимости оставлены в `package.json`.

3. **Нормализовать `package.json` каждого сервера**

Для самостоятельного MCP server нужны стабильные поля:

```json
{
  "name": "@forge-memory/server-local-memory-search",
  "version": "1.0.0",
  "type": "module",
  "bin": {
    "server-local-memory-search": "dist/index.js"
  },
  "main": "dist/index.js",
  "files": [
    "dist",
    "README.md",
    "server.manifest.json"
  ],
  "publishConfig": {
    "access": "public"
  },
  "engines": {
    "node": ">=20"
  }
}
```

Сейчас часть серверов имеет `bin`, часть только `main`, часть `private: true`. В **исходном** `servers/*/package.json` `private: true` можно оставить; в **generated** standalone/package для publish — `private` убираем, имя `@forge-memory/server-<id>` или `@forge-drupal/server-<id>`.

4. **Решить стратегию для `server.manifest.json`**

Код читает manifest из `../server.manifest.json` относительно `dist/index.js`. Значит standalone-пакет должен всегда класть:

```text
dist/index.js
server.manifest.json
README.md
package.json
```

Это уже делает export script. Нужно закрепить это как контракт.

5. **Сделать каждый сервер запускаемым через MCP config**

Для каждого сервера нужна готовая инструкция:

```json
{
  "mcpServers": {
    "drupal-runtime-inspect": {
      "command": "npx",
      "args": ["-y", "@forge-drupal/server-drupal-runtime-inspect"],
      "env": {
        "DRUPAL_BASE_URL": "https://example.test",
        "DRUPAL_AUTH_TYPE": "none"
      }
    }
  }
}
```

Или локально из tarball (до publish):

```json
{
  "command": "node",
  "args": ["/path/to/server/dist/index.js"]
}
```

6. **Разобрать runtime dependencies**

Это отдельный большой слой.

Drupal-серверы зависят от окружения:

- `DRUPAL_BASE_URL`
- `DRUPAL_AUTH_TYPE`
- `DRUPAL_USERNAME`
- `DRUPAL_PASSWORD`
- `DRUPAL_TOKEN`
- `DRUPAL_ROOT`
- `DRUSH_URI` / `DRUSH_OPTIONS_URI`
- доступность `drush`
- рабочая директория проекта

`local-memory-*` зависят от:

- LanceDB
- SQLite / `better-sqlite3`
- embedding backend / transformers / Ollama
- data root
- project path

`web-observe-capture` зависит от:

- Playwright
- установленных browser binaries
- системных зависимостей браузера

Это надо явно описать в README каждого сервера, иначе “установился” не будет значить “заработал”.

7. **Привести сборку к одному формату**

Сейчас часть серверов строится через `tsc`, standalone script использует `esbuild`. Нужно выбрать официальный путь:

- для разработки в монорепо: `pnpm --filter ... build`
- для standalone: `pnpm export:standalone <id>`
- для публикации: либо publish generated package, либо publish source package with bundled build

Я бы сделал `standalone/` не временным экспериментом, а официальным release output.

8. **Проверять каждый сервер вне монорепо**

Текущий `verify-standalone.mjs` уже делает правильную вещь: копирует standalone package в `.standalone-smoke`, делает `npm install`, `npm run build`, `npm run start`.

Но для полноценной уверенности надо расширить проверки:

- проверка `node dist/index.js` стартует MCP stdio без import errors
- проверка `package.json` не содержит `workspace:*`
- проверка `dist/index.js` не импортирует `@agent-forge/*`
- проверка manifest рядом с dist
- проверка `bin` работает
- проверка install через `npm pack` tarball

9. **Публикационная модель (решено)**

Для команды: **npmjs.com**, scopes **`@forge-memory`** и **`@forge-drupal`**, один npm-пакет = один MCP server.  
Инструкция по установке и использованию — **страница в Confluence** (ты пишешь её сам; черновик структуры — в runbook ниже).

Цепочка релиза:

1. `pnpm export:standalone <id>` → `standalone/<id>/` с `@forge-memory/server-<id>` или `@forge-drupal/server-<id>`
2. `pnpm verify:standalone` → smoke вне monorepo
3. `cd standalone/<id> && npm publish --access public`
4. (Опционально) CI с secret `NPM_TOKEN` — без привязки к GitHub Packages

Локальная проверка до publish: `npm pack` + `npm install ./package.tgz`.

От этого зависит доработка export script: `bin`, `files`, без `private`, без `workspace:*`, без `-standalone` suffix в имени, `publishConfig.access: public`.

**Самая правильная последовательность**

Я бы планировал так:

1. Сначала довести до идеала один простой сервер, например `local-memory-search`, потому что он уже почти независимый.
2. Потом один Drupal server с `mcp-core`, например `drupal-runtime-inspect`.
3. Потом сервер с `filesystem-index`, например `drupal-codebase-introspect`.
4. Потом тяжелые случаи: `local-memory-indexer` из-за native deps и `web-observe-capture` из-за Playwright.
5. После этого обобщить export/verify pipeline на все серверы.

**Главный критерий готовности**

Сервер можно считать независимым, когда его можно скопировать в пустую папку или поставить из tarball, выполнить:

```bash
npm install
npm run start
```

и он стартует как MCP stdio server без доступа к корню `agent-forge`, `packages/*`, `pnpm-workspace.yaml` и workspace aliases.

Сейчас проект уже на полпути: структура серверов хорошая, manifest есть, standalone scripts есть. Основная работа будет не в переписывании логики, а в упаковке, зависимостях, runtime-документации и надежных smoke-проверках.

---

## Runbook: что сделать тебе (maintainer, npm)

Пошаговый чеклист. **GitHub для доставки пакетов не используем** — только [npmjs.com](https://www.npmjs.com/).  
Репозиторий `agent-forge` — для разработки; команда ставит MCP через `npm install`.  
Гайд для команды — **Confluence** (черновик структуры ниже).

### Шаг 1. Аккаунт на npmjs.com

1. https://www.npmjs.com/signup — email, username, password
2. Подтверди email из письма npm
3. Включи **2FA**: Account → **Authentication** → Enable 2FA (npm часто требует для publish)

---

### Шаг 2. Organizations `@forge-memory` и `@forge-drupal` на npm

Две **npm organization** (не GitHub), если имена свободны:

| Org | Пакеты |
|---|---|
| **`forge-memory`** | `server-local-memory-search`, `server-local-memory-indexer` |
| **`forge-drupal`** | все `server-drupal-*` + `server-web-observe-capture` |

Для каждой org:

1. https://www.npmjs.com/org/create
2. Имя org: **`forge-memory`** или **`forge-drupal`**
3. Plan:
   - **Public packages (free)** — `npm install` без login; код виден на npm
   - **Private packages** — npm Teams (платно); команде нужен invite + `npm login`
4. (Если private) org → **Members** → invite команду

---

### Шаг 3. Локальный login

```bash
npm login
npm whoami
```

---

### Шаг 4. Access token (publish)

1. npm → **Access Tokens** → **Generate New Token**
2. Type: **Publish** (ручной) или **Automation** (CI)
3. Org **`forge-memory`** и/или **`forge-drupal`**, Read and write
4. Сохрани `npm_...` — **не коммить**

---

### Шаг 5. Первый publish

```bash
cd agent-forge
pnpm export:standalone local-memory-search
pnpm verify:standalone
cd standalone/local-memory-search
npm pack
npm publish --access public
```

Проверка: https://www.npmjs.com/package/@forge-memory/server-local-memory-search

`--access public` обязателен при **первом** publish scoped package на бесплатном plan.

---

### Шаг 6. Confluence для команды

Полный гайд (install, mcp.json, env, troubleshooting) — **страница в Confluence**.  
Ниже черновик — скопируй и дополни.

---

## Черновик для Confluence: MCP `@forge-memory` / `@forge-drupal`

Две страницы или одна с двумя секциями — как удобнее команде.

### `@forge-memory` — установка (public npm)

```bash
npm install -g @forge-memory/server-local-memory-search
npm install -g @forge-memory/server-local-memory-indexer
```

*(Private packages: один раз `npm login`.)*

### Cursor `mcp.json`

```json
{
  "mcpServers": {
    "local-memory-indexer": {
      "command": "server-local-memory-indexer",
      "env": {
        "LOCAL_VECTOR_SEARCH_DATA_ROOT": "/home/USER/.agent-forge/local-memory-search"
      }
    },
    "local-memory-search": {
      "command": "server-local-memory-search",
      "env": {
        "LOCAL_VECTOR_SEARCH_DATA_ROOT": "/home/USER/.agent-forge/local-memory-search"
      }
    }
  }
}
```

### Local-memory: первый запуск

1. Включить indexer → `start_indexing`
2. 100% embedding
3. **Выключить search** → пауза **30–60 сек** → включить
4. `index_status`

### Таблица пакетов

**@forge-memory**

| npm package | Назначение |
|---|---|
| `@forge-memory/server-local-memory-search` | поиск |
| `@forge-memory/server-local-memory-indexer` | индексация |

**@forge-drupal**

| npm package | Назначение |
|---|---|
| `@forge-drupal/server-drupal-runtime-inspect` | Drupal runtime |
| `@forge-drupal/server-drupal-codebase-introspect` | codebase introspect |
| `@forge-drupal/server-drupal-config-intelligence` | config intelligence |
| `@forge-drupal/server-drupal-content-model` | content model |
| `@forge-drupal/server-drupal-operations-debug` | operations debug |
| `@forge-drupal/server-drupal-render-theming` | render / theming |
| `@forge-drupal/server-web-observe-capture` | web observe / capture |

### Обновление

```bash
npm update -g @forge-memory/server-local-memory-search
npm update -g @forge-drupal/server-drupal-runtime-inspect
```

После обновления search — restart MCP с паузой.

---

## Твой чеклист «с нуля»

- [ ] Аккаунт npmjs.com + 2FA
- [ ] Org **`forge-memory`** и **`forge-drupal`** на npm (если имена свободны)
- [ ] `npm login` + access token
- [ ] `export-standalone.mjs` → `@forge-memory/server-*` и `@forge-drupal/server-*`
- [ ] `npm publish --access public` (первый пакет)
- [ ] Страница в **Confluence** по черновику выше 