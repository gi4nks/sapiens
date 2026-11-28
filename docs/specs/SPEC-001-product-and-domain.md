# SPEC-001 — Product and Domain

**Status:** Initial draft · **Owner:** system user · **System:** Sapiens

## Problem

Useful information about the owner is fragmented across agents, conversations, projects, preferences, and documents. Every tool forgets context or maintains its own uncoordinated memory. A personal, persistent, inspectable, and portable system is needed that tools can query with authorization.

## Expected Outcome

Sapiens maintains an updatable personal profile, remembers preferences and commitments over time, retrieves project-relevant context, and enables searching knowledge across personal books and documents while always citing the source. Consumer is the first conversational consumer. Other clients integrate through public contracts without depending on the internal schema.

## Distinct Domains

1. **Personal memories**: concise statements about identity, preferences, relationships, episodes, projects, and procedures. They have a horizon, provenance, confidence, validity, and lifecycle.
2. **Document corpus**: books written on Homo, personal documents, and other authorized files. Preserves originals, versions, metadata, extractions, chunks, and citation coordinates. Chunks do not automatically become personal memories.
3. **Access and audit events**: who read, proposed, modified, or deleted which data, for which scope and client; sensitive content is excluded from operational logs.

## Clients and Use Cases

| Client | Intended Use |
|---|---|
| Consumer | Load authorized context, propose memories, search memories and documents, manage corrections |
| Lens | Project context and recall in CLI, with scope selected by the command |
| PH | Cross-session retrieval and project context, with provenance |
| Codex | MCP for recall and proposal; no automatic archive reading without configuration |
| Agy | MCP or API for permitted profile and context |
| Homo | Retrieval of lore, manuscripts, and creative preferences, with citations and per-book separation |
| Other tools | Public API or MCP; minimum access per capability |

### Curated Project and Book Identities (F28)

A project or book can have an owner-curated knowledge pack with a stable external identity (`kind` + `externalId`), label, explicit list of memory/document scopes, result limits, and maximum UTF-8 budget. The pack is a retrieval recipe, not a copy of the corpus: personal memories, project memories, and document sources remain distinct entities. Every resolve reports the pack version, selected scopes, memory revisions, and document citations with generation, hash, and locator. Reading requires a grant on the pack and on every included scope; pack A does not grant access to pack B. The first synthetic vertical Homo Book A is verified without declaring a Homo consumer rollout.

## Initial Non-Goals

- Replacing Consumer as an agent, Lens as a CLI, PH as a conversation archive, or Homo as an authoring tool.
- Automatic ingestion of all data or indiscriminate chat synchronization.
- Training or fine-tuning a model on personal data.
- Making full documents available to all clients by default.
- Depending on Supermemory or Mem0.

## Glossary

- **Memory**: atomic, temporally valid, retrievable, and correctable unit.
- **Horizon**: duration/function of a memory (short, medium, long term); it is not a technical storage tier.
- **Source**: selected message, decision, import, or document from which a piece of data derives.
- **Proposed memory**: candidate not yet active, to be validated or approved according to policy.
- **Connector**: authenticated client with its own capabilities, scopes, and retention policies.
- **Context**: bounded, justified response built for a client request.
- **Document knowledge**: content derived from document sources, always accompanied by a retrievable reference.

## Product Acceptance Criteria

- The owner can inspect, correct, export, and delete every memory and source.
- A search returns relevant items with source, date, and selection reason.
- Two conflicting statements can coexist as history; the system does not silently overwrite the past.
- An unauthorized client or one lacking the correct scope cannot read personal/document content.
- The absence of host inference does not block PostgreSQL, text search, correction, export, and deletion.
