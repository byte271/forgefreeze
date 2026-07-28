# Contributing

ForgeFreeze treats archive compatibility as a public API.

Before proposing a format change:

1. explain the preservation failure it fixes;
2. document forward- and backward-compatibility behavior;
3. add a fixture covering malformed and valid inputs;
4. preserve strict failure behavior—never silently omit requested data.

Every change must pass:

```console
npm run check
npm test
```

Avoid new runtime dependencies unless they remove more risk than they add.
