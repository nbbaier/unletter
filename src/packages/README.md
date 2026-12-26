# Deep modules

Copy or delete `example/`. Run `bun run lint:boundaries` to check imports.

```text
src/packages/<name>/
├── index.ts                public entry point
├── lib/impl.ts             private implementation
└── tests/example.test.ts   imports "../index"
```

1. **Entry points.** Import a package only through its root files. Every subfolder is private. Avoid barrel files that re-export a whole subtree. Expose several small entry points as the interface grows.
2. **Implementation.** Keep packages side by side. Within a package, implementation files may freely import one another at any depth. Reserve test fixtures for tests.
3. **Tests.** Exercise any package through its entry points, including the package under test. Tests may also import fixtures from their own `tests/` folder.
4. **Cycles.** Keep runtime imports acyclic, including imports across packages.
