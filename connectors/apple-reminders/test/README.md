# Apple bridge fixtures for the tests

`fixtures/reminders-writes/` holds byte-for-byte copies of `docs/fixtures/reminders-writes/` in [withmarfa/apple-bridge](https://github.com/withmarfa/apple-bridge), from the branch `feat/reminders-writer` at commit `009896c544b974fd4cb2a5c2f36c7eedbae37948`. `test/fixtures.test.ts` sends each request to the stub bridge and checks the answer against the copy, so the stub and the bridge can't drift apart. To refresh them, copy the files again from the bridge's commit and update the commit here.
