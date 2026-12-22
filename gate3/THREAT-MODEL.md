# Gate 3 Threat Model

- Photo reuse: exact-hash duplicate detection across packages.
  Near-duplicate/perceptual reuse is NOT detected (documented limit).
- GPS spoofing / false checklist: consistency only, probabilistic.
- Evidence substitution: file and manifest hashes, task binding.
- Malicious images: format allowlist, streaming size limits,
  dimension/pixel pre-limits, bounded worker decode, timeout,
  fail closed. SVG rejected (executable markup).
- Path traversal/symlink: server-generated names, private dir,
  realpath containment, symlink rejection, temp+fsync+atomic rename.
- Unauthorized access: party-only, uniform 404 existence protection.
- Self-verification / result tampering: executor blocked, agent has
  no result-writing route, results written once, audit hash chain.
- Crash windows: files before DB commit become orphans (conservative
  reference-aware cleanup); commit before response replays idempotently.
- Collusion agent+executor: out of scope for verification.
