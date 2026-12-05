# Local delivery and history checks

Measured on December 5, 2026 with Docker Desktop, MongoDB 8.0, Redis 7.4, Kafka 3.9.1 and two Node 22 API containers. Production traffic was outside the test.

## History pagination

The fixture inserts 3,000 messages for one pair of accounts, alternates direction and assigns the same timestamp to each group of 100. Each request reads up to 50 records. Timings include the final empty page.

| Cursor | Distinct messages returned | Requests | Median query | 95th percentile |
| --- | ---: | ---: | ---: | ---: |
| Creation time | 1,500 | 31 | 2.31 ms | 5.02 ms |
| Creation time and message ID | 3,000 | 61 | 5.06 ms | 18.19 ms |

The timestamp cursor skipped half the fixture. The revised cursor returned every message once. Per-page latency increased in this sequential run. The fixture measures completeness under timestamp ties. A production latency estimate requires representative data, indexes, concurrency and repeated measurements.

Reproduce with `docker compose exec -T api1 node bench/history.mjs`. The script creates and drops its own randomly named benchmark database.

## Publisher interruption

With the Kafka topology running, `node infra/publisher-recovery.mjs` stopped the publisher, connected two authenticated clients to different API replicas and sent the same encrypted message twice using one client message ID. History contained one saved message, and the receiving socket saw no message during the interruption. After restart the recipient decrypted the saved message and acknowledged its ID. The sender observed the delivery receipt and one delivered history record.

This tests recovery from a stopped publisher. It does not measure broker or database failover, large-scale throughput, or the time to drain a backlog. Kafka processing is at least once.
