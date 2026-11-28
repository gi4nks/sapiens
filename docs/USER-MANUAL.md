# User Manual

## 1. Core Concepts

- **Horizons**:
  - `short` — temporary operational context (`validFrom` / `validUntil`)
  - `medium` — active projects, goals, and ongoing decisions
  - `long` — identity, stable preferences, durable facts
- **States**: every memory starts as `proposed` and becomes queryable only after `confirm` (`confirmed`).
- **Scopes**: isolate domains (e.g. `personal`, `project:sapiens`). A client can only access scopes authorized by its grant.

---

## 2. Client Management (Connector Grants)

```sh
# Create a grant (with optional expiration)
npm run connector:create -- my-agent \
  memory:read:personal,memory:write:personal,memory:approve:personal \
  --expires-at=2030-01-01T00:00:00Z

# Privileged administration (requires SAPIENS_ADMIN_DATABASE_URL_FILE)
npm run connector:admin -- list
npm run connector:admin -- preview <id>
npm run connector:admin -- rotate <id>
npm run connector:admin -- revoke <id>
```

---

## 3. Basic Lifecycle via REST API (`/v1`)

Export your token in an environment variable:

```sh
export TOKEN="<your-bearer-token>"
```

1. **Propose a memory**:

```sh
curl -sS -X POST http://127.0.0.1:8787/v1/memories \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "content": "Prefers concise responses.",
    "kind": "preference",
    "horizon": "long",
    "scope": "personal",
    "topic": "style",
    "confidence": 0.9,
    "source": { "type": "user_input" }
  }'
```

2. **Confirm or reject**:

```sh
curl -sS -X POST http://127.0.0.1:8787/v1/memories/<ID>/confirm -H "Authorization: Bearer $TOKEN"
curl -sS -X POST http://127.0.0.1:8787/v1/memories/<ID>/reject  -H "Authorization: Bearer $TOKEN"
```

3. **Search and targeted context**:

```sh
curl -sS -X POST http://127.0.0.1:8787/v1/memories/search \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "query": "concise", "limit": 5 }'

curl -sS -X POST http://127.0.0.1:8787/v1/context \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "query": "concise", "scope": "personal", "purpose": "reply", "limit": 5 }'
```

4. **Binary documents (`PDF`, `DOCX`, `EPUB`, `text/plain`, `text/markdown`)**:

```sh
curl -sS -X POST "http://127.0.0.1:8787/v1/documents/upload?title=Spec&scope=personal" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/pdf" \
  --data-binary @document.pdf
```

For the full endpoint reference, see [api-usage.md](api-usage.md).

---

## 4. CLI, TypeScript SDK, and MCP Server

After `npm run build`:

- **CLI**:
  ```sh
  SAPIENS_URL=http://127.0.0.1:8787 SAPIENS_TOKEN="$TOKEN" \
    npm run sapiens -- search --query "decisions" --scope personal
  ```
- **MCP stdio Server** (for compatible AI clients):
  ```sh
  npm run mcp
  ```
- **TypeScript SDK**:
  ```ts
  import { SapiensClient } from '@gi4nks/sapiens/client';

  const sapiens = new SapiensClient({
    baseUrl: process.env.SAPIENS_URL!,
    token: process.env.SAPIENS_TOKEN!,
  });
  const ctx = await sapiens.getContext({
    query: 'preferences',
    scope: 'personal',
    purpose: 'assistant-turn',
  });
  ```
- **Portability (export / preview / import)**:
  ```sh
  npm run sapiens:portable -- help
  ```

---

## 5. Owner Web Dashboard

- **Memories, proposals, and statistics**: `http://127.0.0.1:8787/admin`
- **Document job queue**: `http://127.0.0.1:8787/admin/jobs`

Enter a Bearer token with the appropriate scopes (stored only in `sessionStorage`).
