# YOINK

Need help. 

Two `getSmProvider()` calls, one smoldot chain, zero fun debugging this.

## what's the bug?

`getSmProvider(chain)` from `@polkadot-api/sm-provider` starts an async loop
that pulls responses from `chain.nextJsonRpcResponse()`. if you call it twice
on the same chain (or two wrapper objects that share the same underlying chain),
you get two loops racing to drain the same queue.

responses meant for subscription A get eaten by loop B, and vice versa. the
result is that `chainHead_v1_follow` subscriptions receive events from the
wrong follow -- `newBlock` events show up with a `parentBlockHash` that was
never announced in that subscription's `initialized` event.

polkadot-api's internal block tree then blows up:

```
TypeError: can't access property "children", parentNode is undefined
```

## how did this happen in the real app?

`getSharedAssetHubProvider()` was calling `getSmProvider(chainPromise)` on
every invocation, creating a fresh wrapper each time. the broker used one
provider, the resolver used another, both backed by the same smoldot chain.
two async loops, one response queue, total chaos.

## run it

```
cd repro
bun install
node repro.mjs
```

You'll see Provider-A stealing Provider-B's `initialized` event, events
arriving with the wrong subscription token, and Provider-B never learning
about any blocks at all.

## the fix

Call `getSmProvider()` once per chain. if you need multiple consumers,
multiplex through a broker that owns the single upstream connection.



## sample output 

??

```
Starting smoldot...
Adding relay chain...
Adding Asset Hub parachain...

=== BUG REPRO: Two providers on the same chain ===


=== RESULTS ===

--- Provider-A (own token: 7cbgVyqvjmKK5FQW3EjzqgzQ6DnUFfpnyvsxUHpvU6CY) ---
  follow-response: token=7cbgVyqvjmKK5FQW3EjzqgzQ6DnUFfpnyvsxUHpvU6CY
  initialized: blocks=[0x8eb5e58d04a1dbebf0]
  initialized: blocks=[0x8eb5e58d04a1dbebf0] ** WRONG TOKEN (AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM)
  newBlock: hash=0x98e12ce0354813a08e... parent=0x8eb5e58d04a1dbebf0...
  newBlock: hash=0x98e12ce0354813a08e... parent=0x8eb5e58d04a1dbebf0... ** WRONG TOKEN (AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM)
  bestBlockChanged: 0x98e12ce0354813a08e...
  bestBlockChanged: 0x98e12ce0354813a08e... ** WRONG TOKEN (AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM)
  newBlock: hash=0x4abbcc741c4ff9f532... parent=0x98e12ce0354813a08e...
  newBlock: hash=0x4abbcc741c4ff9f532... parent=0x98e12ce0354813a08e... ** WRONG TOKEN (AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM)
  bestBlockChanged: 0x4abbcc741c4ff9f532...
  bestBlockChanged: 0x4abbcc741c4ff9f532... ** WRONG TOKEN (AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM)
  newBlock: hash=0x5b8eb284deabc1ba35... parent=0x4abbcc741c4ff9f532...
  newBlock: hash=0x5b8eb284deabc1ba35... parent=0x4abbcc741c4ff9f532... ** WRONG TOKEN (AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM)
  newBlock: hash=0xf37e56dfe0a6183613... parent=0x5b8eb284deabc1ba35...
  newBlock: hash=0xf37e56dfe0a6183613... parent=0x5b8eb284deabc1ba35... ** WRONG TOKEN (AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM)
  newBlock: hash=0x8769d5332f1ff45840... parent=0xf37e56dfe0a6183613...
  newBlock: hash=0x8769d5332f1ff45840... parent=0xf37e56dfe0a6183613... ** WRONG TOKEN (AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM)
  !! DUPLICATE: received 2 initialized events (stole from other provider)
  => 9 issue(s) detected

--- Provider-B (own token: AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM) ---
  follow-response: token=AgQRNbqW8aa8xcuSNi5DYjdA8RQqFzgieA2CD66XuMFM
  bestBlockChanged: 0x98e12ce0354813a08e... ** WRONG TOKEN (7cbgVyqvjmKK5FQW3EjzqgzQ6DnUFfpnyvsxUHpvU6CY)
  bestBlockChanged: 0x98e12ce0354813a08e...
  bestBlockChanged: 0x4abbcc741c4ff9f532... ** WRONG TOKEN (7cbgVyqvjmKK5FQW3EjzqgzQ6DnUFfpnyvsxUHpvU6CY)
  bestBlockChanged: 0x4abbcc741c4ff9f532...
  bestBlockChanged: 0x5b8eb284deabc1ba35... ** WRONG TOKEN (7cbgVyqvjmKK5FQW3EjzqgzQ6DnUFfpnyvsxUHpvU6CY)
  bestBlockChanged: 0x5b8eb284deabc1ba35...
  bestBlockChanged: 0xf37e56dfe0a6183613... ** WRONG TOKEN (7cbgVyqvjmKK5FQW3EjzqgzQ6DnUFfpnyvsxUHpvU6CY)
  bestBlockChanged: 0xf37e56dfe0a6183613...
  bestBlockChanged: 0x8769d5332f1ff45840... ** WRONG TOKEN (7cbgVyqvjmKK5FQW3EjzqgzQ6DnUFfpnyvsxUHpvU6CY)
  bestBlockChanged: 0x8769d5332f1ff45840...
  !! MISSING: never received initialized event (stolen by other provider)
  => 6 issue(s) detected

The fix: use a single getSmProvider() per chain and multiplex with a broker.
```