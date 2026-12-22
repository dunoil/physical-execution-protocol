# Deployment Assumptions (Gate 1.1, 22 Dec 2026)

## Single SQLite database requirement

All processes that authorize commitments for a channel must share one and
the same SQLite database file on one machine. Concurrency safety comes from
SQLite BEGIN IMMEDIATE transactions, WAL, synchronous=FULL, and busy
timeout, proven multi-process on a single machine. That is the entire
concurrency claim. No distributed safety is claimed.

## Why separate database files are unsafe

Each database tracks its own highest authorized cumulative amount,
idempotency keys, and pending commitments. Two instances with different
files can each authorize conflicting commitments for the same channel:
replay protection splits, the same cumulative amount can be signed twice
under different terms, idempotent retries stop being idempotent, and a
signed-but-unreturned recovery in one instance is invisible to the other.
The on-chain contract only sees the highest valid commitment presented at
close, so split state can settle an amount one instance never authorized.
This configuration must be treated as a deployment error, not a mode.

## Required before distributed instances

- A single authoritative store with serializable transactions across
  instances (for example Postgres with appropriate isolation), or a single
  writer service that all instances call.
- Distributed locking or consensus around authorization if multiple writers
  remain.
- Idempotency and highest-commitment checks enforced by unique constraints
  in that shared store, not by application convention.
- A tested failover story: a replacement instance must prove it holds the
  latest committed state before signing anything.
- Clock and sequence-number coordination for transaction submission.
None of this exists today and none is claimed.

## Backup and corruption limitations

Restart recovery is proven; corruption recovery is not. There is no backup
schedule, no export, and no rebuild-from-chain procedure. If the database
file is corrupted or lost, the module fails closed: DB_UNAVAILABLE, no
signing. That protects funds from new unauthorized commitments but does not
recover the highest authorized amount, pending commitments, or submission
records. Partial reconstruction would be possible in principle from on-chain
channel state plus recorded binding hashes in proof artifacts, but it is
untested and must not be relied on. Before any real deployment: scheduled
backups with restore drills, WAL archiving, and a documented rebuild
procedure tested against a deliberately corrupted copy.
