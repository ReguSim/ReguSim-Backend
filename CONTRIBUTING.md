# Contributing

Development work is committed to `dev` and promoted to `main` only after verification.

Use Conventional Commits:

- `feat:` user-visible capability;
- `fix:` defect correction;
- `test:` test-only changes;
- `docs:` documentation-only changes;
- `refactor:` behavior-preserving restructuring;
- `chore:` tooling, dependencies, or repository maintenance;
- `ci:` continuous-integration changes;
- `perf:` measured performance improvements.

Keep commits atomic. Do not commit secrets, model weights, generated runtime data, source maps, or documents supplied by users. Every implementation change must originate from the independent product specification, an ADR/PDR, or a tracked issue—not from copied legacy implementation details.
