# Connector Client Examples

These scripts require a built checkout with Node 22.13+ or 24+ (`npm run build`), an HTTPS `SAPIENS_URL` on a private network, and a dedicated `SAPIENS_TOKEN` per connector. Default scope values are examples: create separate grants with the least privilege required and replace them with assigned scopes. No script creates grants or prints tokens.

```sh
SAPIENS_URL=https://sapiens.internal SAPIENS_TOKEN="$CODEX_SAPIENS_TOKEN" node examples/connectors/codex-context.mjs
SAPIENS_URL=https://sapiens.internal SAPIENS_TOKEN="$CLI_SAPIENS_TOKEN" node examples/connectors/cli-context.mjs
SAPIENS_URL=https://sapiens.internal SAPIENS_TOKEN="$SESSION_SAPIENS_TOKEN" SAPIENS_IDEMPOTENCY_KEY="$OPERATION_KEY" node examples/connectors/session-propose.mjs
SAPIENS_URL=https://sapiens.internal SAPIENS_TOKEN="$AGENT_SAPIENS_TOKEN" node examples/connectors/agent-search.mjs
```

| Example | Least privilege for its call | Behavior |
|---|---|---|
| Codex | `memory:read:project:sapiens` | Retrieves a small task context; document retrieval is off by default. |
| CLI | `memory:read:project:cli` | Retrieves context only for the selected project scope. |
| Session | `memory:write:session:history` | Creates one proposed fact, never confirms it, and requires an idempotency key. |
| Agent | `memory:read:project:agent` | Searches only the explicitly selected project scope. |

Connector grants are independent. Do not reuse one client's token in another connector. A `SapiensClientError` with `outcome === 'unknown'` means a mutation may have committed; inspect the resource or replay the same operation with the same idempotency key. The SDK never retries automatically.
