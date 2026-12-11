# Apple bridge fixtures for the tests

`fixtures/library.json` is the example answer of `GET /v1/notes/library` in `docs/protocol.md` of [withmarfa/apple-bridge](https://github.com/withmarfa/apple-bridge), at commit `e9f497ca962b488717bb202d0d7c9a302d167d87`, with each value the protocol elides (`…`) written out. `test/fixtures.test.ts` reads it with the connector's own readers and checks that the stub bridge serves every field the protocol lists, so the stub and the bridge can't drift apart. To refresh it, copy the example again from the bridge's commit and update the commit here.
