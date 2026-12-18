# Smart Airport Ride Pooling Benchmark

Suite checks **FAIL**. See [results.json](results.json) for individual timings and outcomes, index definitions, and the winning query plan.

## Reproduce

Run `npm ci` in the repository root and start MongoDB. Then run `node benchmarks/run_benchmark.js`. The default server is `mongodb://127.0.0.1:27017`. Set `BENCH_MONGO_URI` to use another instance with permission to create indexes and drop a fresh database. The runner always generates its own database name, even when the URI includes a database path. The runner writes both reports before dropping the database and prints the tables after cleanup. Exit code 1 indicates at least one failed check or an execution error.

Run `2026-12-14T06:19:13.749Z` through `2026-12-14T06:25:05.361Z` on source commit `63937738c488de9bb4ced760d5596fa977684c31`. Node v22.23.1, Express 5.2.1, Mongoose 9.2.1, and MongoDB 8.2.1 (standalone, 127.0.0.1:27017) ran on Windows_NT 10.0.22000 (x64) with 4 logical CPUs and 9.71 GiB RAM. Temporary database `airport_bench_1797229153680_f25c00dd` was dropped and verified.

## Geospatial Matching & Index Execution (10,000 rides)

| Metric | Result |
| --- | --- |
| Winning geospatial stage | GEO_NEAR_2DSPHERE |
| Geospatial index | currentLocation_2dsphere |
| Cursor documents examined | 20000 |
| Cursor keys examined | 10528 |
| MongoDB executionTimeMillis from $geoNearCursor explain | 3116 |
| Final pipeline stage time estimate (ms, cumulative) | 2997 |
| Pipeline results for explained pickup | 10000 |
| HTTP success | 200/200 (200 × 200) |
| Expected pool match verified in MongoDB | 200/200 |
| HTTP p50 / p95 (ms) | 38156.72 / 39806.18 |
| Matching and index check | PASS |

## Optimistic Locking Contention (100 concurrent requests per case)

| Case | HTTP statuses | Success | Clean rejects | Version errors | No cab (404) | Other failures | Persisted joins | Open seats | Overbooked seats | __v before → after | p50 / p95 (ms) | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A: 1-seat bottleneck | 200 × 1, 500 × 99 | 1 | 0 | 99 | 0 | 0 | 1 | 0 | 0 | 0 → 1 | 1052.05 / 1076.82 | FAIL |
| B: 4-seat pool | 200 × 2, 500 × 98 | 2 | 0 | 98 | 0 | 0 | 2 | 2 | 0 | 0 → 2 | 1024.66 / 1038.03 | FAIL |

## Dynamic Pricing

| Scenario | Pending | Surge | Fare factor | Expected fare (USD) | Service checks | Service p50 / p95 (ms) | HTTP fare checks | HTTP p50 / p95 (ms) | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Baseline demand, solo | 0 | 1.00× | 1.00 | 30.02 | 50/50 | 5.40 / 6.37 | 30/30 | 16.49 / 17.75 | PASS |
| Baseline demand, 2 passengers | 0 | 1.00× | 0.70 | 21.01 | 50/50 | 4.30 / 6.13 | — | — | PASS |
| Baseline demand, 4 passengers | 0 | 1.00× | 0.50 | 15.01 | 50/50 | 4.25 / 5.28 | — | — | PASS |
| Moderate surge, solo | 8 | 1.50× | 1.00 | 45.03 | 50/50 | 4.48 / 5.48 | 30/30 | 18.16 / 26.40 | PASS |
| Maximum surge, solo | 40 | 3.00× | 1.00 | 90.06 | 50/50 | 5.36 / 7.74 | 30/30 | 15.68 / 17.46 | PASS |
| Maximum surge, 4 passengers | 40 | 3.00× | 0.50 | 45.03 | 50/50 | 4.09 / 5.25 | — | — | PASS |

## Measurement details

- Matching fixture uses seed 826421, 10,000 cabs and 10,000 active rides around Delhi Indira Gandhi International Airport (DEL). Cabs and pickup locations are within roughly 30 km, and destinations may extend beyond that area. The fixture has varied seat occupancy and luggage. 205 short-trip fixtures provide one expected pool per request across the timed requests and warmups.
- All HTTP timings use loopback keep-alive sockets, a monotonic clock, and nearest-rank percentiles through complete response parsing. Matching used 5 warmups and 25 concurrent workers. Percentiles include every timed outcome. For contention, each isolated pool started with one rider and exactly the stated number of open seats. A single `Promise.all` wave dispatched 100 requests with distinct users after socket warmup. Client dispatch spans were 7.14 ms and 6.44 ms. Server arrival times were uncontrolled.
- A clean contention rejection is an explicit full response (HTTP 400 with “Cab is full”) or HTTP 409. HTTP 404 with “No available cabs found” is counted separately because the response does not confirm a full pool. A passing case requires exact reported and persisted successes, exact clean rejects, zero remaining seats, and a single ride document. Seats are derived from cab capacity minus the persisted passenger count.
- Explain replayed the production aggregation captured from an unmeasured booking request for one pickup. Cursor statistics describe the geospatial cursor. The `$lookup` into `activerides` reported 10000 examined documents, 10000 examined keys, 0 collection scans, and indexes `cabId_1`. The final stage estimate is a cumulative MongoDB estimate. HTTP latency includes candidate materialization, JavaScript scoring, controller work, and the booking write.
- Pricing held supply at four cabs, with two already in full active rides, and varied pending demand between scenarios. The expected price uses an independently computed meridian distance and fixed scenario factors. Each scenario ran 5 warmups followed by sequential samples. Service samples include the database reads for surge. Solo HTTP samples verify the persisted fare and time the entire booking endpoint, with the resulting ride removed between requests outside the timer. The solo fixture explicitly sets one raw cab document to `status: 'available'` to exercise new-ride creation. Multi-passenger samples call the real pricing service directly.

## Architecture & Concurrency Audit

- **Indexes and matching.** MongoDB rejected the second default `cabId_1` index with `IndexKeySpecsConflict`. In the temporary database, the runner retained the regular index and created the schema's partial unique index as `cabId_active_unique_benchmark`, preserving its key, uniqueness, and active-only filter. The repository's index declarations were unchanged. The production query starts from `Cab.currentLocation` and joins active ride documents by cab ID. The `ActiveRide.passengers.pickupLocation` and both RideRequest `2dsphere` indexes exist independently of the measured path. The 50 km search has an unbounded candidate count. Scoring uses greedy nearest-neighbor route ordering and a deviation penalty, and the greedy step can place a dropoff before its pickup. The detour shortcut compares only longitudes, and the embedded passenger schema omits tolerance, so the service falls back to five minutes for persisted passengers. The controller rechecks seats alone after rereading the ride. Its pooled save appends a passenger and leaves the previous route in place.
- **Version conflicts.** `ActiveRide` and `Cab` enable Mongoose optimistic concurrency with the default `__v`. A pooled booking saves the embedded passenger array on `ActiveRide` with a version predicate and increments the version on a successful save. A stale version raises `VersionError`; the handler makes no retry and returns HTTP 500. HTTP 409 is reserved for duplicate key error 11000 on writes. The two waves observed 197 version-error responses and 0 overbooked seats.
- **Write boundaries and lifecycle.** The passenger append and derived seat count share one MongoDB document. Booking makes no separate Booking or RideRequest write, so there is no seat-decrement/booking-insert sequence to audit. There is no transaction or atomic cab-status transition. The new-ride path independently queries any cab with `status: 'available'` after matching, and the Cab schema does not define that field. The controller leaves availability unchanged after the save. The partial unique index enforces one active ride per cab when installed. There is no idempotency key or same-user membership check, so repeating a pooled booking can append a second passenger for the same user when capacity remains. The cancel route acknowledges requests without modifying the ride.
- **Pricing.** Demand comes from pending RideRequests and a fleet-wide cab count. The active-cab query omits a status filter, so historical rides can depress apparent supply. Booking does not create or advance RideRequests, and joins neither recalculate the fare nor return a price. New rides price a single passenger and persist only the final fare. The 2-passenger factor is 0.70 because the discount counts all passengers once there is a pool. The 4-passenger factor is 0.50 due to the floor. Surge is based on supply and demand and has no peak-hour input.

## Resume-ready bullets

- Benchmarked a MongoDB `2dsphere` ride-matching path over 10,000 active pools. Recorded 200/200 successful booking responses and 38156.72 ms p50 / 39806.18 ms p95 at 25 concurrent requests.
- Stress-tested two 100-request booking waves. Verified 1/1 and 2/4 available seats booked, 0 overbooked seats, and 197 stale-write HTTP 500s across both runs.
- Verified 300/300 dynamic fare calculations across 6 market and occupancy scenarios and 90/90 persisted solo fares through the booking API.

## Interview methodology

I seeded 10,000 active pools near Delhi airport in a fresh MongoDB database, captured an execution-stats plan for the real matching aggregation, and timed 200 booking requests at 25 concurrent workers. I launched two isolated 100-request waves against pools with one and four seats left, then reconciled HTTP responses with persisted passenger counts and document versions. I held pricing inputs fixed and compared the service output and persisted solo fares with independently calculated expectations, recording per-request timings and exact outcomes.
