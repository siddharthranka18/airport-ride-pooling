function ms(value) {
  return value === null || value === undefined ? '—' : value.toFixed(2);
}

function statuses(summary) {
  return Object.entries(summary.statuses).map(([status, count]) => `${status} × ${count}`).join(', ');
}

function outcome(passed) {
  return passed ? 'PASS' : 'FAIL';
}

function summaryTables(results) {
  const { matching, contention, pricing } = results;
  const geo = matching.explain;
  return [
    {
      title: 'Geospatial Matching & Index Execution (10,000 rides)',
      rows: [
        { Metric: 'Winning geospatial stage', Result: geo.winningStage ?? '—' },
        { Metric: 'Geospatial index', Result: geo.geoIndex ?? '—' },
        { Metric: 'Cursor documents examined', Result: geo.totalDocsExamined },
        { Metric: 'Cursor keys examined', Result: geo.totalKeysExamined },
        { Metric: 'MongoDB executionTimeMillis from $geoNearCursor explain', Result: geo.executionTimeMillis },
        { Metric: 'Final pipeline stage time estimate (ms, cumulative)', Result: geo.finalStageExecutionTimeMillisEstimate ?? '—' },
        { Metric: 'Pipeline results for explained pickup', Result: geo.finalStageReturned },
        { Metric: 'HTTP success', Result: `${matching.successes}/${matching.count} (${statuses(matching)})` },
        { Metric: 'Expected pool match verified in MongoDB', Result: `${matching.correctPersistedPoolMatches}/${matching.count}` },
        { Metric: 'HTTP p50 / p95 (ms)', Result: `${ms(matching.p50Ms)} / ${ms(matching.p95Ms)}` },
        { Metric: 'Matching and index check', Result: outcome(matching.passed) }
      ]
    },
    {
      title: 'Optimistic Locking Contention (100 concurrent requests per case)',
      rows: contention.map(test => ({
        Case: test.label, 'HTTP statuses': statuses(test), Success: test.successes,
        'Clean rejects': test.cleanRejections, 'Version errors': test.versionErrors,
        'No cab (404)': test.noCab, 'Other failures': test.otherFailures,
        'Persisted joins': test.persistedNewPassengers, 'Open seats': test.remainingSeats,
        'Overbooked seats': test.overbookedSeats, '__v before → after': `${test.startingVersion} → ${test.finalVersion}`,
        'p50 / p95 (ms)': `${ms(test.p50Ms)} / ${ms(test.p95Ms)}`, Result: outcome(test.passed)
      }))
    },
    {
      title: 'Dynamic Pricing',
      rows: pricing.scenarios.map(scenario => ({
        Scenario: scenario.name, Pending: scenario.pending, Surge: `${scenario.surge.toFixed(2)}×`,
        'Fare factor': scenario.discount.toFixed(2), 'Expected fare (USD)': scenario.expected.price.toFixed(2),
        'Service checks': `${scenario.service.passes}/${scenario.service.count}`,
        'Service p50 / p95 (ms)': `${ms(scenario.service.p50Ms)} / ${ms(scenario.service.p95Ms)}`,
        'HTTP fare checks': scenario.http ? `${scenario.http.passes}/${scenario.http.count}` : '—',
        'HTTP p50 / p95 (ms)': scenario.http ? `${ms(scenario.http.p50Ms)} / ${ms(scenario.http.p95Ms)}` : '—',
        Result: outcome(scenario.passed)
      }))
    }
  ];
}

function markdownTable(rows) {
  const columns = Object.keys(rows[0]);
  const row = values => '| ' + values.map(value => String(value).replaceAll('|', '\\|')).join(' | ') + ' |';
  return [row(columns), row(columns.map(() => '---')), ...rows.map(item =>
    row(columns.map(column => item[column])))].join('\n');
}

function printSummary(results) {
  for (const { title, rows } of summaryTables(results)) {
    console.log('\n' + title);
    console.table(rows);
  }
  console.log(`\nSuite checks ${outcome(results.passed)}. Temporary database ${results.cleanup.state}.`);
}

function renderReport(results) {
  const { environment: env, matching, contention, pricing, dataset, indexes } = results;
  const writeVersionErrors = contention.reduce((count, test) => count + test.versionErrors, 0);
  const overbooked = contention.reduce((count, test) => count + test.overbookedSeats, 0);
  const pooledVerifications = contention.map(test => `${test.verifiedBookings}/${test.startingSeats}`).join(' and ');
  const pricingPasses = pricing.scenarios.reduce((sum, scenario) => sum + scenario.service.passes, 0);
  const pricingCount = pricing.scenarios.reduce((sum, scenario) => sum + scenario.service.count, 0);
  const httpPricingPasses = pricing.scenarios.reduce((sum, scenario) => sum + (scenario.http?.passes ?? 0), 0);
  const httpPricingCount = pricing.scenarios.reduce((sum, scenario) => sum + (scenario.http?.count ?? 0), 0);
  const sections = summaryTables(results).map(({ title, rows }) => `## ${title}\n\n${markdownTable(rows)}`).join('\n\n');
  const lookups = matching.explain.lookup.map(lookup =>
    `The \`$lookup\` into \`${lookup.from}\` reported ${lookup.totalDocsExamined ?? 'unreported'} examined documents, ${lookup.totalKeysExamined ?? 'unreported'} examined keys, ${lookup.collectionScans ?? 'unreported'} collection scans, and indexes ${lookup.indexesUsed?.map(index => `\`${index}\``).join(', ') || 'unreported'}.`).join(' ');
  const indexSetup = indexes.adjustments.length
    ? `MongoDB rejected the second default \`cabId_1\` index with \`IndexKeySpecsConflict\`. In the temporary database, the runner retained the regular index and created the schema's partial unique index as \`${indexes.adjustments[0].name}\`, preserving its key, uniqueness, and active-only filter. The repository's index declarations were unchanged.`
    : 'MongoDB created every declared index using the schema definitions.';

  return `# Smart Airport Ride Pooling Benchmark

Suite checks **${outcome(results.passed)}**. See [results.json](results.json) for individual timings and outcomes, index definitions, and the winning query plan.

## Reproduce

Run \`npm ci\` in the repository root and start MongoDB. Then run \`node benchmarks/run_benchmark.js\`. The default server is \`mongodb://127.0.0.1:27017\`. Set \`BENCH_MONGO_URI\` to use another instance with permission to create indexes and drop a fresh database. The runner always generates its own database name, even when the URI includes a database path. The runner writes both reports before dropping the database and prints the tables after cleanup. Exit code 1 indicates at least one failed check or an execution error.

Run \`${env.startedAtUtc}\` through \`${results.finishedAtUtc}\` on source commit \`${env.gitCommit}\`. Node ${env.node}, Express ${env.express}, Mongoose ${env.mongoose}, and MongoDB ${env.mongo} (${env.mongoTopology}, ${env.mongoTarget}) ran on ${env.os} with ${env.logicalCpus} logical CPUs and ${env.memoryGiB} GiB RAM. Temporary database \`${env.database}\` was ${results.cleanup.state}.

${sections}

## Measurement details

- Matching fixture uses seed ${dataset.seed}, ${dataset.cabs.toLocaleString('en-US')} cabs and ${dataset.activeRides.toLocaleString('en-US')} active rides around ${dataset.airport}. Cabs and pickup locations are within roughly 30 km, and destinations may extend beyond that area. The fixture has varied seat occupancy and luggage. ${dataset.targetCases} short-trip fixtures provide one expected pool per request across the timed requests and warmups.
- All HTTP timings use loopback keep-alive sockets, a monotonic clock, and nearest-rank percentiles through complete response parsing. Matching used ${matching.warmups} warmups and ${matching.concurrency} concurrent workers. Percentiles include every timed outcome. For contention, each isolated pool started with one rider and exactly the stated number of open seats. A single \`Promise.all\` wave dispatched 100 requests with distinct users after socket warmup. Client dispatch spans were ${ms(contention[0].dispatchSpreadMs)} ms and ${ms(contention[1].dispatchSpreadMs)} ms. Server arrival times were uncontrolled.
- A clean contention rejection is an explicit full response (HTTP 400 with “Cab is full”) or HTTP 409. HTTP 404 with “No available cabs found” is counted separately because the response does not confirm a full pool. A passing case requires exact reported and persisted successes, exact clean rejects, zero remaining seats, and a single ride document. Seats are derived from cab capacity minus the persisted passenger count.
- Explain replayed the production aggregation captured from an unmeasured booking request for one pickup. Cursor statistics describe the geospatial cursor. ${lookups} The final stage estimate is a cumulative MongoDB estimate. HTTP latency includes candidate materialization, JavaScript scoring, controller work, and the booking write.
- Pricing held supply at four cabs, with two already in full active rides, and varied pending demand between scenarios. The expected price uses an independently computed meridian distance and fixed scenario factors. Each scenario ran ${pricing.warmups} warmups followed by sequential samples. Service samples include the database reads for surge. Solo HTTP samples verify the persisted fare and time the entire booking endpoint, with the resulting ride removed between requests outside the timer. The solo fixture explicitly sets one raw cab document to \`status: 'available'\` to exercise new-ride creation. Multi-passenger samples call the real pricing service directly.

## Architecture & Concurrency Audit

- **Indexes and matching.** ${indexSetup} The production query starts from \`Cab.currentLocation\` and joins active ride documents by cab ID. The \`ActiveRide.passengers.pickupLocation\` and both RideRequest \`2dsphere\` indexes exist independently of the measured path. The 50 km search has an unbounded candidate count. Scoring uses greedy nearest-neighbor route ordering and a deviation penalty, and the greedy step can place a dropoff before its pickup. The detour shortcut compares only longitudes, and the embedded passenger schema omits tolerance, so the service falls back to five minutes for persisted passengers. The controller rechecks seats alone after rereading the ride. Its pooled save appends a passenger and leaves the previous route in place.
- **Version conflicts.** \`ActiveRide\` and \`Cab\` enable Mongoose optimistic concurrency with the default \`__v\`. A pooled booking saves the embedded passenger array on \`ActiveRide\` with a version predicate and increments the version on a successful save. A stale version raises \`VersionError\`; the handler makes no retry and returns HTTP 500. HTTP 409 is reserved for duplicate key error 11000 on writes. The two waves observed ${writeVersionErrors} version-error responses and ${overbooked} overbooked seats.
- **Write boundaries and lifecycle.** The passenger append and derived seat count share one MongoDB document. Booking makes no separate Booking or RideRequest write, so there is no seat-decrement/booking-insert sequence to audit. There is no transaction or atomic cab-status transition. The new-ride path independently queries any cab with \`status: 'available'\` after matching, and the Cab schema does not define that field. The controller leaves availability unchanged after the save. The partial unique index enforces one active ride per cab when installed. There is no idempotency key or same-user membership check, so repeating a pooled booking can append a second passenger for the same user when capacity remains. The cancel route acknowledges requests without modifying the ride.
- **Pricing.** Demand comes from pending RideRequests and a fleet-wide cab count. The active-cab query omits a status filter, so historical rides can depress apparent supply. Booking does not create or advance RideRequests, and joins neither recalculate the fare nor return a price. New rides price a single passenger and persist only the final fare. The 2-passenger factor is 0.70 because the discount counts all passengers once there is a pool. The 4-passenger factor is 0.50 due to the floor. Surge is based on supply and demand and has no peak-hour input.

## Resume-ready bullets

- Benchmarked a MongoDB \`2dsphere\` ride-matching path over ${dataset.activeRides.toLocaleString('en-US')} active pools. Recorded ${matching.successes}/${matching.count} successful booking responses and ${ms(matching.p50Ms)} ms p50 / ${ms(matching.p95Ms)} ms p95 at ${matching.concurrency} concurrent requests.
- Stress-tested two 100-request booking waves. Verified ${pooledVerifications} available seats booked, ${overbooked} overbooked seats, and ${writeVersionErrors} stale-write HTTP 500s across both runs.
- Verified ${pricingPasses}/${pricingCount} dynamic fare calculations across ${pricing.scenarios.length} market and occupancy scenarios and ${httpPricingPasses}/${httpPricingCount} persisted solo fares through the booking API.

## Interview methodology

I seeded ${dataset.activeRides.toLocaleString('en-US')} active pools near Delhi airport in a fresh MongoDB database, captured an execution-stats plan for the real matching aggregation, and timed ${matching.count} booking requests at ${matching.concurrency} concurrent workers. I launched two isolated 100-request waves against pools with one and four seats left, then reconciled HTTP responses with persisted passenger counts and document versions. I held pricing inputs fixed and compared the service output and persisted solo fares with independently calculated expectations, recording per-request timings and exact outcomes.
`;
}

module.exports = { renderReport, printSummary };
