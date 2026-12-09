# Operator-only HARNMEM import

Use this one-shot tool from the ReMe checkout, with an authorized local administrator and an offline backup. It does not discover source or destination roots. Do not use the desktop, agent, or HTTP file APIs to perform the import.

1. Protect the gateway policy and token file with owner/operator ACLs. Keep the token value out of commands, reports and logs. Register absolute, nonoverlapping destination roots in the **trusted policy**, never in the old dry run. Use a dedicated shared archive with ID `legacy-shared` and kind `shared`. Bind each approved legacy project ID to a single `workspace` via `legacy_workspace_ids`. A workspace-user note follows its source project. The three import capabilities are `memory:import`, `memory:import_approve` and `memory:import_revert`. The approve-commit invocation needs both import and approve capabilities; revert may use a separate administrator.
2. Review the old inventory and choose **1–20 exact IDs in one destination workspace**. Keep an externally reviewed copy of the inventory and source; an editable JSON inventory is not authorization. Use an explicit `--source` or `--backup` and `--manifest`. The importer reads only selected `would_write` notes and the private notes’ project catalog. It checks current eligibility, source scope/ID, raw source SHA-256, normalized body SHA-256, and document SHA-256 and length. Missing or changed data aborts the batch. Old destination fields are ignored.
3. Preview the workspace-local targets and review paths, outcomes and the manifest digest. Prepare the **same selection** with that exact digest and a fresh idempotency key. Review the returned import ID and scoped proposal hash, then approve and commit in a **separate invocation**. Approval is not inferred from a preview, an old JSON file or an ID. A changed proposal must be reviewed again. Keep the receipts securely.
4. Verify every target. A failed verification exits nonzero. Revert by exact import and commit IDs with a reason; a changed owned file is a conflict, not permission to overwrite it. A replay after revert needs a fresh key, proposal, and approval. Repeat per batch; there is no atomic transaction spanning workspaces.

### Trusted policy

The operator supplies this JSON file outside every source and destination root. Only the service/operator account may edit it. Replace the placeholders before use. Generate a high-entropy bearer secret; store only the lowercase SHA-256 of its UTF-8 bytes in the policy and keep the actual token in a separately ACL-protected file. Do not reuse the ordinary plugin credential. This local CLI is not a security boundary against another OS principal with write access to the policy or the filesystem.

~~~json
{
  "workspaces": [
    {"workspace_id":"legacy-shared","kind":"shared","root":"D:/example/archive","legacy_workspace_ids":[]},
    {"workspace_id":"example","kind":"workspace","root":"D:/example/project","legacy_workspace_ids":["p-example"]}
  ],
  "administrators": [{"actor_id":"migration-operator","token_sha256":"<64 lowercase hex digits>",
    "workspaces":["legacy-shared","example"],"capabilities":["memory:import","memory:import_approve","memory:import_revert"]}]
}
~~~

Use new, dedicated local roots on a filesystem supporting stable file identities and atomic no-replace publication. Never register an existing desktop memory directory or open an isolated root concurrently through an unmanaged process. Indexing in this profile uses ReMe's native local file store, Markdown chunks and BM25. The optional read capability is `memory:read` (search/load only). No model calls, embedding requests, Dream, auto tagging, filesystem watchers, HTTP/MCP listeners or desktop session binding are enabled by this migration profile. Operator filesystem edits must be coordinated offline; this is not a global filesystem transaction.

Example (PowerShell; set the path and ID variables from operator-reviewed inputs):

~~~powershell
$common = @('--policy', $policy, '--token-file', $tokenFile, '--workspace', $workspace)
$rows = @('--backup', $backup, '--manifest', $manifest, '--id', $id1, '--id', $id2)
python -m scripts.migrate_harnmem preview @common @rows
python -m scripts.migrate_harnmem prepare @common @rows --manifest-sha256 $reviewedManifest --idempotency-key $key
python -m scripts.migrate_harnmem approve-commit @common --import-id $import --proposal-hash $reviewedProposal --reason 'Reviewed migration batch'
python -m scripts.migrate_harnmem verify @common --import-id $import
python -m scripts.migrate_harnmem revert @common --import-id $import --commit-id $commit --reason 'Operator rollback'
~~~

**Disposable exercise only:** `python -m scripts.smoke_harnmem_migration --backup <harnmem-root> --manifest <dry-run.json> --sample-legacy <legacy-id>` selects one shared, one project and one workspace-user example. Alternatively repeat `--id` for an exact three-scope selection (20 maximum in total). This driver accepts no destination or credentials: it creates a random private temporary directory in the checkout, checks raw file digests after commit and absence after revert, and repeats with fresh approval. A second fresh-key duplicate must report only already-present files; its revert must preserve the first import’s bytes. It prints counts and hashes only. No production migration, freeze, backup or index acceptance is implied.
