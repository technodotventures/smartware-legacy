# Smartware (legacy)

> [!IMPORTANT]
> This is the original TypeScript implementation, versions 0.x. **For new projects, use [Smartware 2](https://github.com/technodotventures/smartware).** Already on 0.8? See [how to move](https://github.com/technodotventures/smartware/blob/main/docs/MIGRATING-FROM-0.8.md).

[![CI](https://github.com/technodotventures/smartware-legacy/actions/workflows/ci.yml/badge.svg)](https://github.com/technodotventures/smartware-legacy/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/smartware)](https://www.npmjs.com/package/smartware)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Smartware gives apps and agents a shared memory that people own. It keeps the evidence behind each claim, when the claim was true and who may see it. Everything is stored locally in SQLite and Markdown.

## Install

You need Node.js 22 or later.

```sh
git clone https://github.com/technodotventures/smartware-legacy.git
cd smartware-legacy
npm ci
npm run build
SMARTWARE_DATA_DIR=./data npm start
```

The first run creates `data/`. Your owner ID is `owner_id` in `data/config.json`. You need it to grant or revoke access, check status and review sensitive memory.

## Connect an MCP client

```json
{
  "mcpServers": {
    "smartware": {
      "command": "node",
      "args": ["/absolute/path/to/smartware-legacy/dist/cli.js"],
      "env": { "SMARTWARE_DATA_DIR": "/absolute/path/to/smartware-data" }
    }
  }
}
```

The main tools are `observe`, `recall`, `reflect`, `context`, `revise`, `forget`, `read` and `explain`.

## Use it in your app

```ts
import { SmartwareCore } from 'smartware';
import { createSmartwareMcpServer } from 'smartware/mcp';

const memory = await SmartwareCore.open({ dataDir: './smartware-data' });
const server = createSmartwareMcpServer(memory); // optional
```

Nothing is sent to an outside model unless you [set one up](docs/overview.md#optional-llm-extraction).

## Documentation

- [Overview](docs/overview.md): how it works, its guarantees and its architecture
- [Specification v1.6.16](docs/spec/smartware-spec-v1.6.16.md) and [protocol v0.5.0](docs/protocol/smartware-protocol-v0.5.0.md)
- [Embedding it in a SaaS app](docs/integration/saas-integration.md)
- [Retrieval](docs/retrieval.md), [compatibility](docs/compatibility.md) and [conformance](docs/conformance-status.md)

To send a fix, read the [contributing guide](CONTRIBUTING.md). Report vulnerabilities [privately](SECURITY.md).

[Apache-2.0](LICENSE). The license doesn't cover the Smartware name or marks, except to say where the work came from. Built by [Techno Ventures](https://techno.ventures).
