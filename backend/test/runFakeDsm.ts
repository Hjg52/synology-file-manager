/**
 * TEST/DEV ONLY: run the fake DSM on 127.0.0.1 so the UI can be exercised
 * without a NAS. Never shipped in the Docker image. Data shown is fixture data.
 */
import { FakeDsm } from "./fakeDsm.js";
const d = new FakeDsm();
await d.start();
console.log(`[fake-dsm] TEST FIXTURE listening at ${d.url} (users: alice/alice-pw, bob/bob-pw, carol/carol-pw + OTP 123456)`);
