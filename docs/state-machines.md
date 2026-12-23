# Stored workflow state

Workflow state lives in `IdentityDO` storage. KV stores content and directories;
it is not the authority for account claims, feed quotas, or deleted-feed status.
The app does not depend on XState.

## Feed publication and deletion

One `feed-index:{feedId}` Durable Object owns the index and its lifecycle:

| State | Operation | Result |
| --- | --- | --- |
| active | publish | Checkpoint the blob write, insert the ID transactionally, queue evicted blobs for cleanup |
| active | owner delete | Persist deleted status, owner, and all indexed/in-flight IDs as pending cleanup; empty the index |
| deleted | publish | Reject without writing content |
| deleted | public read | 404, even if KV still returns live metadata or a cached marker miss |
| deleted | owner retry | Resume pending cleanup |
| any | cleanup acknowledgement | Remove only the successfully deleted IDs from pending cleanup |

Deletion is a permanent publication barrier. Cleanup may still be pending in the
deleted state. `blockConcurrencyWhile` serializes operations, including external
blob writes, so deletion cannot sweep an email and then have an earlier
publication write it back. Publication records an in-flight ID before writing
KV; if the write succeeds but its acknowledgement is lost, deletion can still
find the blob. Public RSS, Atom and HTML handlers consult the DO lifecycle.
A read already in progress when deletion begins may finish; a later lifecycle
check observes the deletion.

`pendingCleanup` is durable and is returned again on publication retries. An
unsuccessful KV deletion cannot be forgotten by the next duplicate delivery.
Eviction retains the existing 200-email limit and the most recent 500 tombstones.
An ID whose cleanup is pending also cannot be republished. Issue #41 still owns
the retention policy. The shared constant is in `src/lib/limits.ts`.

A separate `email-owner:{emailId}` claim serializes ownership across feeds before
any new blob is written. A different recipient receives 409. Ownership claims
are permanent; provider ID scoping remains a product/integration decision.

Public reads and publication reconcile unseen IDs from the legacy array.
A later complete snapshot repairs an earlier cached miss. The DO remembers
legacy IDs it has already seen so stale arrays cannot revive evicted IDs.
Shared IDs anchor the relative order of newly discovered legacy IDs, so a
fresher full snapshot does not immediately evict its newest message. Disjoint
full snapshots are ordered using stored email timestamps; if those blobs are
not yet visible, reconciliation is deferred and retried on a later read. This
exceptional migration path reads at most 400 timestamp blobs.
New emails sort by timestamp ahead of that block. Reads remain bounded to the
DO index and at most 50 displayed content blobs after reconciliation. ETags hash every displayed ID;
incomplete bodies are not cached under a complete body's tag.

## Account and waitlist claims

`signup:{email}` and `waitlist:{email}` have one immutable claim record. Exactly
one caller creates it. The loser returns 409 after the stored claim is
materialized. KV writes execute inside the claim DO's serialized operation,
not concurrently in the caller Workers.

Each projected KV key has a durable write checkpoint. Completed writes are
skipped on retries. An incomplete attempt records its time before issuing the
write, and a retry waits until at least 1.1 seconds after that attempt. This
also handles the ambiguous case where KV committed but the acknowledgement was
lost. The checkpoint does not claim an atomic transaction across DO and KV.
Transient failures still return 500 and can be retried.

New accounts initialize an empty verified quota before publishing their email
index. A duplicate signup never resets the account's feed directory or password.
Legacy KV accounts continue to log in through the existing KV lookup.

## Feed quota initialization

A quota is either unverified or verified. An unverified quota rejects creation
with 503 rather than trusting an arbitrary edge KV snapshot. New accounts are
verified automatically. Existing accounts need the migration below. Their
feeds remain readable and deletable while migration is pending.

Reservations and releases are transactional. Initialization unions the verified
baseline with any stored reservations, excluding released IDs. Repeating
initialization does not overwrite a verified quota. Released IDs are retained
so stale directories cannot restore deleted slots. One KV directory key per new
feed avoids shared-array updates. The legacy directory array still has its old
concurrent-delete limitation.

### Deployment procedure for existing accounts

1. Stop any older Worker deployments that can create feeds without reserving a
   DO slot. Deploy the new Worker; unverified accounts now reject creation.
2. For each existing user, run the migration script **without** `--apply` and
   review its manifest. It reads Cloudflare's management API, not edge-cached KV
   reads. Reconcile dangling directory rows or over-cap accounts first.
3. Run the same command with `--apply`. The admin endpoint requires the existing
   `ADMIN_API_KEY`. Retry is safe and cannot reset a verified quota.

```sh
# Set these through your normal secret/environment tooling; do not commit them.
# CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (KV read), DATA_KV_NAMESPACE_ID
bun scripts/migrate-feed-quota.ts USER_ID
# Also requires APP_BASE_URL and ADMIN_API_KEY:
bun scripts/migrate-feed-quota.ts USER_ID --apply
```

Do not roll back to a Worker that creates feeds outside the quota DO after
initialization. No production migration is performed merely by changing this
repository.

## Rate limiter

Counters are `count:{window}:{windowStart}`. The alarm removes a counter only
when `now >= (windowStart + 2) * window`; active minute and hourly windows are
preserved. Unknown legacy counter formats are removed, unrelated keys retained.

## Verification and limits

`src/test/state-lifecycle.test.ts` covers overlap, cached KV misses/live records,
write-rate-limit errors, interrupted publication, and retryable cleanup.
`src/test/quota-migration.test.ts` covers fail-closed initialization, authorized
migration, quota enforcement and released-slot preservation.
`src/test/rate-limiter.test.ts` covers alarm boundaries.
`src/test/identity.recovery.test.ts` recreates objects over persisted mock
storage to verify completed-write checkpoints and the deleted barrier.

`blockConcurrencyWhile` has a platform timeout; an unresolved external write
can fail and reset the object. Progress is checkpointed before issuing writes,
and a persisted deleted state continues to reject future publication after a
restart. Delayed completion of external KV requests is not an atomic operation
with DO storage.

These are application regression tests with simulated storage behavior, not a
proof about Cloudflare's runtime. The earlier PR checker counts described
abstract before/after models; those artifacts were not committed and do not
verify the implementation now in this file.

A crash after reserving a feed slot and before creating its KV directory row
can still retain that reservation. Cleanup is driven by a webhook or delete
retry; no autonomous repair scheduler is introduced. KV visibility delays for
new content and existing legacy data remain. KV projections do not provide
cross-key transactions.
