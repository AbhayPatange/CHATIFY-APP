# Pinglet architecture audit and rollout order

This branch starts from 3426734. It keeps the React/Capacitor clients, HTTP routes, MongoDB collections and existing ciphertext format. Vercel serves the production web client and Render serves the API. Work on this branch is for local and staging evaluation.

| Priority | Finding at baseline | Change and verification |
|---|---|---|
| 1. History correctness | Ordering and pagination used only creation time. Older rows sharing the boundary time were skipped. | Order by creation time and MongoDB ID and accept an optional beforeId alongside before. Run the equal-timestamp history benchmark. Older clients retain their timestamp cursor. |
| 2. Delivery correctness | An online recipient or a new connection marked messages delivered before a device had received them. | Persist sent first. A recipient acknowledges received IDs from live events or history. The update is scoped to the authenticated recipient and sender and only advances sent records. Older clients can advance to seen by opening the chat. |
| 3. Privacy and routing | A process broadcast all online account IDs. Room delivery, signaling and rate counters depended on the instance handling the request. | Give each device the online subset of its accepted, unblocked contacts. Route rooms through the optional Redis adapter. Test with sender on api1 and recipient on api2. |
| 4. Durable publishing | A crash after MongoDB commit and before notification can suppress a live event. A retried send can create a second message. | The optional Kafka stack writes the message, its conversation sequence and a pending event in one MongoDB transaction. A unique sender/client ID makes retries return the existing message. The recovery fixture stops the publisher before sending and verifies delivery after restart. |
| 5. Device and media recovery | Encrypted attachment bodies live in device storage. Background notifications poll. | Stage opt-in encrypted object storage, key distribution to new devices and push subscriptions. Preserve reads from existing device storage. |
| 6. Cryptography and identity | Current clients encrypt each message with AES-GCM and wrap its key for two RSA identities. Public key distribution trusts the service. | Select an independently reviewed protocol and test backward-compatible version negotiation, key rotation, legacy history and group membership changes before switching clients. |
| 7. Operations | Production capacity and recovery time are unmeasured. | Validate sustained mixed workloads, replica-set failover, consumer stalls, Redis outages and restore drills before making capacity claims. Add telemetry and alerts alongside those measurements. |
| 8. Extraction | The API, signaling and presence currently ship together. | Split workers first. Add independent services, gRPC or Kubernetes only after measurements identify independent scaling or reliability needs. |

## Local topology

Run `docker compose up -d --build` at the repository root. Open http://localhost:8080. Nginx uses IP affinity for polling clients and forwards WebSocket upgrades. Redis and Mongo have private container addresses. The included JWT secret and HTTP cookie settings are for the loopback environment. Use `docker compose down` to stop it and preserve history. Existing single-instance development still works with the original environment variables and no REDIS_URL.

```mermaid
flowchart LR
  Client --> Nginx
  Nginx --> API1
  Nginx --> API2
  API1 <--> Redis
  API2 <--> Redis
  API1 --> MongoDB
  API2 --> MongoDB
```

REDIS_URL enables cross-instance room routing, distributed request limits and presence leases. Use TLS and authentication for managed Redis. Every instance needs the same database, JWT configuration and Redis service. In this implementation each socket refreshes its lease and authorized contact snapshot every 20 seconds. Crashed sockets age out after 65 seconds. Benchmark this read load before increasing instance counts. Redis handles ephemeral traffic. MongoDB stores history. In a Redis outage shared routing degrades and distributed rate-limited operations return 503.

## Contracts and rollout

Run `docker compose -f compose.yaml -f compose.kafka.yaml up -d --build --wait` for the local Kafka topology. Install frontend dependencies with `npm ci --prefix frontend` and run `node infra/publisher-recovery.mjs` from the repository root. The fixture creates two local accounts, sends ciphertext twice with the same client ID and checks both the recipient's decryption and the sender's delivery receipt. It restarts the publisher after finding one saved message in history.

Run one publisher per deployment. It emits conversation-keyed events in sequence and advances the MongoDB checkpoint after broker acknowledgement. A crash between those operations can replay an event. The delivery worker commits the Kafka offset after handing the message to Redis. A disconnected device recovers from MongoDB history. This local configuration uses one broker and one MongoDB member. Broker failover, multiple concurrent publishers and sustained throughput still need separate validation.

* History: GET /api/messages/:id?before=ISO_DATE&beforeId=MONGO_ID&limit=50. Include both fields from the oldest displayed record. Existing records already have both. Add the two new compound indexes before rolling out clients. Leave old indexes in place while older revisions run.
* Receipt: the authenticated recipient emits message:received with sender and up to 100 message IDs. A repeated acknowledgement leaves already delivered or read records at their current status. Receipt timestamps and account identities remain visible to the service.
* Message encryption protects encrypted contents. The server observes participants, public keys, connection times, message size, timestamps, receipt state, attachment references and signaling metadata. The current protocol has no forward secrecy guarantee.
* The local replica set has one data-bearing member. It exercises replica-set semantics but cannot survive loss of that member. Two API containers behind a single proxy and a single Redis primary are not a highly available deployment.
* A rollback can restore the previous application version with the new indexes in place. Older servers do not process receipt events and may report presence-derived delivery again. Test mixed versions in staging and monitor before promotion.
