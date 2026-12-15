/* global process, Request, Response */
// Preloaded with `node --import` into scripts/check-provenance.mjs by its
// tests, so the script never reaches the npm registry. Plain JavaScript, so
// every supported Node loads it without type stripping. fetch appends each
// requested URL to the file named by REGISTRY_STUB_LOG. It then fails as a
// network error would with the message in REGISTRY_STUB_ERROR when that is
// set, and otherwise answers with the status in REGISTRY_STUB_STATUS and
// the body in REGISTRY_STUB_BODY.
import { appendFileSync } from "node:fs";

function stubFetch(input) {
  const url = input instanceof Request ? input.url : input.toString();
  const log = process.env.REGISTRY_STUB_LOG;
  if (log !== undefined) appendFileSync(log, `${url}\n`);
  const failure = process.env.REGISTRY_STUB_ERROR;
  if (failure !== undefined) return Promise.reject(new TypeError(failure));
  return Promise.resolve(
    new Response(process.env.REGISTRY_STUB_BODY ?? "{}", {
      status: Number(process.env.REGISTRY_STUB_STATUS ?? "200"),
      headers: { "content-type": "application/json" },
    }),
  );
}

Object.defineProperty(globalThis, "fetch", {
  value: stubFetch,
  configurable: true,
  writable: true,
});
