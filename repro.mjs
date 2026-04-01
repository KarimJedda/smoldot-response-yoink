/**
 * Minimal reproduction: two getSmProvider() calls on the same smoldot chain.
 *
 * getSmProvider() starts an exclusive async loop on chain.nextJsonRpcResponse().
 * When two providers share the same chain, the loops RACE — each steals
 * responses meant for the other. This causes chainHead_v1_follow subscriptions
 * to receive events from the wrong follow, producing newBlock events whose
 * parentBlockHash was never announced in that subscription's initialized event.
 *
 * polkadot-api's internal block tree then crashes:
 *   "TypeError: can't access property 'children', parentNode is undefined"
 *
 * Usage:
 *   cd repro && bun install && node repro.mjs
 */

import { start } from "polkadot-api/smoldot";
import { getSmProvider } from "polkadot-api/sm-provider";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Load chain specs from the repo ────────────────────────────
const relaySpec = readFileSync(
  resolve(__dirname, "../packages/resolver/src/chain-specs/paseo.json"),
  "utf-8",
);
const assetHubSpec = readFileSync(
  resolve(
    __dirname,
    "../packages/resolver/src/chain-specs/asset-hub-paseo.json",
  ),
  "utf-8",
);

console.log("Starting smoldot...");
const smoldot = start({ maxLogLevel: 1 });

console.log("Adding relay chain...");
const relay = await smoldot.addChain({ chainSpec: relaySpec });

console.log("Adding Asset Hub parachain...");
const assetHub = await smoldot.addChain({
  chainSpec: assetHubSpec,
  potentialRelayChains: [relay],
});

// ── The bug: two providers on the same chain ──────────────────
//
// In the real code, getSharedAssetHubProvider() created a fresh getSmProvider()
// wrapper each time. Each wrapper object is distinct (bypasses the WeakSet guard)
// but shares the same underlying sendJsonRpc/nextJsonRpcResponse.
// Two async loops then compete for responses from the same queue.

function wrapChain(chain) {
  return {
    sendJsonRpc: chain.sendJsonRpc.bind(chain),
    nextJsonRpcResponse: chain.nextJsonRpcResponse.bind(chain),
    jsonRpcResponses: chain.jsonRpcResponses,
    remove: () => {},
  };
}

console.log("\n=== BUG REPRO: Two providers on the same chain ===\n");

const providerA = getSmProvider(wrapChain(assetHub));
const providerB = getSmProvider(wrapChain(assetHub));

// Track events per provider to detect cross-contamination
function startFollow(provider, label) {
  return new Promise((resolveFollow, rejectFollow) => {
    const timeout = setTimeout(
      () => rejectFollow(new Error(`${label}: timed out (120s)`)),
      120_000,
    );

    const events = [];
    let subToken = null;
    let gotBest = false;

    const conn = provider((message) => {
      let msg;
      try {
        msg = typeof message === "string" ? JSON.parse(message) : message;
      } catch {
        return;
      }

      // Follow response
      if (msg.id && !msg.error && "result" in msg && typeof msg.result === "string" && !msg.params) {
        subToken = msg.result;
        events.push({ type: "follow-response", token: subToken });
        return;
      }

      // Subscription event
      const params = msg.params;
      if (!params?.result) return;
      const event = params.result;
      const eventSubToken = params.subscription;

      if (event.event === "initialized") {
        const hashes = event.finalizedBlockHashes;
        events.push({
          type: "initialized",
          token: eventSubToken,
          blocks: hashes.map((h) => h.slice(0, 20)),
        });
      } else if (event.event === "newBlock") {
        events.push({
          type: "newBlock",
          token: eventSubToken,
          hash: event.blockHash?.slice(0, 20),
          parent: event.parentBlockHash?.slice(0, 20),
        });
      } else if (event.event === "bestBlockChanged") {
        events.push({
          type: "bestBlockChanged",
          token: eventSubToken,
          best: event.bestBlockHash?.slice(0, 20),
        });
        gotBest = true;
      }

      // After bestBlockChanged, wait briefly for any more events, then resolve
      if (gotBest) {
        clearTimeout(timeout);
        setTimeout(() => {
          conn.disconnect();
          resolveFollow({ label, subToken, events });
        }, 2000);
        gotBest = false; // only resolve once
      }
    });

    conn.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: `${label}-follow`,
        method: "chainHead_v1_follow",
        params: [true],
      }),
    );
  });
}

const [resultA, resultB] = await Promise.all([
  startFollow(providerA, "Provider-A"),
  startFollow(providerB, "Provider-B"),
]);

// ── Analyze results ───────────────────────────────────────────

console.log("\n=== RESULTS ===\n");

for (const result of [resultA, resultB]) {
  console.log(`--- ${result.label} (own token: ${result.subToken}) ---`);
  let issues = 0;

  for (const e of result.events) {
    const wrongToken =
      e.token && e.token !== result.subToken ? ` ** WRONG TOKEN (${e.token})` : "";
    if (wrongToken) issues++;

    switch (e.type) {
      case "follow-response":
        console.log(`  follow-response: token=${e.token}`);
        break;
      case "initialized":
        console.log(`  initialized: blocks=[${e.blocks}]${wrongToken}`);
        break;
      case "newBlock":
        console.log(`  newBlock: hash=${e.hash}... parent=${e.parent}...${wrongToken}`);
        break;
      case "bestBlockChanged":
        console.log(`  bestBlockChanged: ${e.best}...${wrongToken}`);
        break;
    }
  }

  // Check parent chain integrity
  const knownBlocks = new Set();
  for (const e of result.events) {
    if (e.type === "initialized") e.blocks.forEach((b) => knownBlocks.add(b));
    if (e.type === "newBlock") knownBlocks.add(e.hash);
  }
  for (const e of result.events) {
    if (e.type === "newBlock" && !knownBlocks.has(e.parent)) {
      console.log(`  !! ORPHAN: newBlock parent=${e.parent}... not in known blocks`);
      issues++;
    }
  }

  const initCount = result.events.filter((e) => e.type === "initialized").length;
  if (initCount === 0) {
    console.log(`  !! MISSING: never received initialized event (stolen by other provider)`);
    issues++;
  } else if (initCount > 1) {
    console.log(`  !! DUPLICATE: received ${initCount} initialized events (stole from other provider)`);
    issues++;
  }

  console.log(issues > 0 ? `  => ${issues} issue(s) detected\n` : `  => OK\n`);
}

console.log(
  "The fix: use a single getSmProvider() per chain and multiplex with a broker.",
);

await smoldot.terminate();
process.exit(0);
