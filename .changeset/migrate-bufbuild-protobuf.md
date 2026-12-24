---
"@s2-dev/streamstore": patch
---

Replace `@protobuf-ts/runtime` with `@bufbuild/protobuf` for internal protobuf encoding and decoding.

Bundlers and resolvers must support `package.json` `exports` for `@bufbuild/protobuf/codegenv2` (for example, Parcel 2 requires `"@parcel/resolver-default": { "packageExports": true }`).
