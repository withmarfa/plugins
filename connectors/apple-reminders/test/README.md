# Apple bridge fixtures for the tests

`fixtures/reminders-writes/` holds byte-for-byte copies of `docs/fixtures/reminders-writes/` in [withmarfa/apple-bridge](https://github.com/withmarfa/apple-bridge), from the branch `feat/reminders-writer` at commit `7beda9f5b3f92cb0c011c4676d045ad6369ee368`. `test/fixtures.test.ts` sends each request to the stub bridge and checks the answer against the copy, so the stub and the bridge can't drift apart. To refresh them, copy the files again from the bridge's commit and update the commit here.
