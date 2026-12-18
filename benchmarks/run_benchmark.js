const http = require('node:http');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const mongoose = require('mongoose');
const { renderReport, printSummary } = require('./report');

const Cab = require('../models/Cab');
const ActiveRide = require('../models/ActiveRide');
const RideRequest = require('../models/RideRequest');
const User = require('../models/User');
const { calculateDynamicPrice } = require('../services/pricingService');

const models = [Cab, ActiveRide, RideRequest, User];
const airport = [77.1025, 28.5562]; // Delhi Indira Gandhi International Airport
const rideCount = 10_000;
const matchingCount = 200;
const matchingWarmups = 5;
const matchingConcurrency = 25;
const contentionCount = 100;
const requestTimeoutMs = 180_000;
const endpoint = '/api/rides/book';
const dbName = `airport_bench_${Date.now()}_${randomUUID().slice(0, 8)}`;
const point = coordinates => ({ type: 'Point', coordinates });
const objectId = () => new mongoose.Types.ObjectId();

async function startApp() {
  // server.js hardcodes the URI and starts listening on import. Its original
  // startup callbacks use our already-open connection and a loopback listener.
  const connect = mongoose.connect;
  mongoose.connect = () => Promise.resolve(mongoose);
  let app;
  try {
    app = require('../server');
  } finally {
    mongoose.connect = connect;
  }

  return new Promise((resolve, reject) => {
    const listen = app.listen;
    app.listen = (_port, callback) => {
      app.listen = listen;
      const server = listen.call(app, 0, '127.0.0.1', callback);
      server.once('listening', () => resolve(server));
      server.once('error', reject);
      return server;
    };
  });
}

async function buildIndexes() {
  const definitions = {};
  const adjustments = [];
  for (const model of models) {
    await model.createCollection();
    try {
      await model.createIndexes();
    } catch (error) {
      if (model !== ActiveRide || error.codeName !== 'IndexKeySpecsConflict') throw error;
      const [key, options] = model.schema.indexes().find(([fields, opts]) =>
        fields.cabId === 1 && opts.unique && opts.partialFilterExpression?.status === 'active');
      const name = 'cabId_active_unique_benchmark';
      await model.collection.createIndex(key, { ...options, name });
      adjustments.push({ model: model.modelName, errorCode: error.code, error: error.message, name });
    }
    definitions[model.collection.name] = {
      versionKey: model.schema.options.versionKey,
      optimisticConcurrency: Boolean(model.schema.options.optimisticConcurrency),
      schema: model.schema.indexes(),
      installed: await model.listIndexes()
    };
  }
  return { definitions, adjustments };
}

function request(server, agent, payload) {
  const body = payload ? JSON.stringify(payload) : undefined;
  return new Promise(resolve => {
    const start = performance.now();
    const finish = (result) => resolve({ ...result, start, latencyMs: performance.now() - start });
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      method: body ? 'POST' : 'GET',
      path: body ? endpoint : '/',
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
      agent
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('error', error => finish({ status: res.statusCode, error: error.message }));
      res.on('end', () => {
        try {
          finish({ status: res.statusCode, body: JSON.parse(raw) });
        } catch (error) {
          finish({ status: res.statusCode, error: error.message });
        }
      });
    });
    req.setTimeout(requestTimeoutMs, () => req.destroy(new Error('HTTP request timed out')));
    req.on('error', error => finish({ status: null, error: error.message }));
    req.end(body);
  });
}

function latency(samples) {
  const sorted = samples.map(sample => sample.latencyMs).sort((a, b) => a - b);
  const percentile = value => sorted[Math.ceil(value * sorted.length) - 1] ?? null;
  return { count: samples.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

function summarizeHttp(samples) {
  const statuses = {};
  let successes = 0;
  for (const sample of samples) {
    const key = sample.status ?? 'transportError';
    statuses[key] = (statuses[key] ?? 0) + 1;
    if (booked(sample)) successes++;
  }
  const started = Math.min(...samples.map(sample => sample.start));
  return {
    ...latency(samples),
    statuses,
    successes,
    failures: samples.length - successes,
    samples: samples.map(({ start, ...sample }) => ({ ...sample, startOffsetMs: start - started }))
  };
}

function booked(sample) {
  return [200, 201].includes(sample.status) && sample.body?.success === true;
}

function rideId(sample) {
  return sample.body?.rideId ?? sample.body?.data?.rideId;
}

function booking(pickup, dropoff, luggageCount = 1) {
  return { userId: objectId(), pickupLocation: point(pickup), dropoffLocation: point(dropoff),
    detourTolerance: 5, luggageCount };
}

function cabFixture(plate, capacity, coordinates) {
  return { _id: objectId(), driverName: `Benchmark ${plate}`, licensePlate: plate, capacity,
    currentLocation: point(coordinates) };
}

function rideFixture(cab, passengers, pickup, dropoff) {
  return {
    _id: objectId(),
    cabId: cab._id,
    status: 'active',
    currentRoute: { type: 'LineString', coordinates: [cab.currentLocation.coordinates, pickup, dropoff] },
    passengers
  };
}

function randomGenerator(seed) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function offsetKm(center, east, north) {
  return [center[0] + east / (111.195 * Math.cos(center[1] * Math.PI / 180)),
    center[1] + north / 111.195];
}

async function seedMatching() {
  const rng = randomGenerator(826421);
  const targets = [];
  for (let offset = 0; offset < rideCount; offset += 500) {
    const cabs = [];
    const rides = [];
    for (let i = offset; i < offset + 500; i++) {
      const target = i < matchingCount + matchingWarmups;
      const angle = rng() * 2 * Math.PI;
      const radius = 28 * rng() ** 1.3;
      const pickup = target
        ? offsetKm(airport, (i % 15 - 7) * 2, (Math.floor(i / 15) - 7) * 2)
        : offsetKm(airport, Math.cos(angle) * radius, Math.sin(angle) * radius);
      const dropoff = target
        ? offsetKm(pickup, 0.95, 0)
        : offsetKm(pickup, (rng() < 0.5 ? -1 : 1) * (4 + 11 * rng()), 5 * (rng() - 0.5));
      const position = target ? pickup : offsetKm(pickup, 0.6 * (rng() - 0.5), 0.6 * (rng() - 0.5));
      const capacity = i % 5 === 0 ? 6 : 4;
      const passengerCount = target ? 1 : 1 + Math.floor(rng() * capacity);
      const cab = cabFixture(`MATCH${i}`, capacity, position);
      const passengers = Array.from({ length: passengerCount }, (_, index) => booking(
        index === 0 ? pickup : offsetKm(pickup, index * 0.16, index * 0.07),
        index === 0 ? dropoff : offsetKm(dropoff, index * 0.18, -index * 0.12), index % 2));
      const ride = rideFixture(cab, passengers, pickup, dropoff);
      cabs.push(cab);
      rides.push(ride);
      if (target) targets.push({ payload: booking(pickup, dropoff), expectedRideId: String(ride._id) });
    }
    await Cab.insertMany(cabs);
    await ActiveRide.insertMany(rides);
  }
  return targets;
}

function summarizeExplain(explain, pipeline) {
  const stages = explain.stages ?? [];
  const cursor = stages.find(stage => stage.$geoNearCursor || stage.$cursor);
  const section = cursor?.$geoNearCursor ?? cursor?.$cursor ?? explain;
  const winningPlan = section.queryPlanner.winningPlan;
  const execution = section.executionStats;
  const planNodes = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.stage) planNodes.push({ stage: node.stage, ...(node.indexName && { indexName: node.indexName }) });
    Object.values(node).forEach(visit);
  }
  visit(winningPlan.queryPlan ?? winningPlan);
  const geo = planNodes.find(node => node.stage.startsWith('GEO_NEAR'));
  const tail = stages.at(-1);
  return {
    pipeline, winningPlan, planNodes, winningStage: geo?.stage ?? planNodes[0]?.stage ?? null,
    geoIndex: geo?.indexName ?? planNodes.find(node => node.indexName)?.indexName ?? null,
    totalDocsExamined: execution.totalDocsExamined, totalKeysExamined: execution.totalKeysExamined,
    executionTimeMillis: execution.executionTimeMillis, cursorReturned: execution.nReturned,
    lookup: stages.filter(stage => stage.$lookup).map(stage => ({
      from: stage.$lookup.from, totalDocsExamined: stage.totalDocsExamined,
      totalKeysExamined: stage.totalKeysExamined, collectionScans: stage.collectionScans,
      indexesUsed: stage.indexesUsed, nReturned: stage.nReturned,
      executionTimeMillisEstimate: stage.executionTimeMillisEstimate
    })),
    finalStageReturned: tail?.nReturned ?? execution.nReturned,
    finalStageExecutionTimeMillisEstimate: tail?.executionTimeMillisEstimate ?? null,
    passed: Boolean(geo && geo.indexName === 'currentLocation_2dsphere')
  };
}

async function runMatching(server, agent, targets) {
  // Observe the actual pipeline on an untimed HTTP request, then explain it
  // verbatim. The production aggregation and benchmark cannot drift apart.
  let pipeline;
  mongoose.set('debug', (collection, method, args) => {
    if (collection === Cab.collection.name && method === 'aggregate') pipeline = args;
  });
  try {
    await request(server, agent, targets[0].payload);
  } finally {
    mongoose.set('debug', false);
  }
  if (!pipeline?.[0]?.$geoNear) throw new Error('Production $geoNear pipeline was not observed');
  const explain = summarizeExplain(await Cab.aggregate(pipeline).explain('executionStats'), pipeline);
  for (const target of targets.slice(1, matchingWarmups)) await request(server, agent, target.payload);

  let next = matchingWarmups;
  const samples = Array(matchingCount);
  await Promise.all(Array.from({ length: matchingConcurrency }, async () => {
    while (next < targets.length) {
      const index = next++;
      const { payload, expectedRideId } = targets[index];
      const sample = await request(server, agent, payload);
      samples[index - matchingWarmups] = {
        ...sample, userId: String(payload.userId), expectedRideId,
        expectedPoolMatched: sample.status === 200 && booked(sample) && rideId(sample) === expectedRideId
      };
    }
  }));
  const summary = summarizeHttp(samples);
  const persisted = await ActiveRide.find({ _id: { $in: samples.map(sample => sample.expectedRideId) } },
    { 'passengers.userId': 1 }).lean();
  const passengerIdsByRide = new Map(persisted.map(ride =>
    [String(ride._id), ride.passengers.map(passenger => String(passenger.userId))]));
  const verified = samples.filter(sample => sample.expectedPoolMatched &&
    passengerIdsByRide.get(sample.expectedRideId)?.includes(sample.userId)).length;
  return { explain, ...summary, correctPersistedPoolMatches: verified,
    correctPersistedPoolMatchFailures: matchingCount - verified, concurrency: matchingConcurrency,
    warmups: matchingWarmups, passed: explain.passed && summary.successes === matchingCount &&
      verified === matchingCount };
}

async function resetBookings() {
  await ActiveRide.deleteMany({});
  await Cab.deleteMany({});
  await RideRequest.deleteMany({});
}

async function runContention(server, agent, label, seats) {
  await resetBookings();
  const cab = await Cab.create(cabFixture(label, 1 + seats, airport));
  const dropoff = offsetKm(airport, 8, 5);
  const lead = booking(airport, dropoff);
  const ride = await ActiveRide.create(rideFixture(cab, [lead], airport, dropoff));
  const payloads = Array.from({ length: contentionCount }, () => booking(airport, dropoff, 0));
  const warm = await Promise.all(payloads.map(() => request(server, agent)));
  if (warm.some(response => response.status !== 200)) throw new Error('Contention HTTP warmup failed');

  // Dispatch all requests in one event-loop turn, with one socket per request.
  const samples = await Promise.all(payloads.map(payload => request(server, agent, payload)));
  const after = await ActiveRide.findById(ride._id).lean();
  const persisted = after.passengers.map(passenger => String(passenger.userId)).filter(id => id !== String(lead.userId));
  const summary = summarizeHttp(samples);
  const verified = samples.filter((sample, index) => booked(sample) && sample.status === 200 &&
    rideId(sample) === String(ride._id) && persisted.includes(String(payloads[index].userId))).length;
  const cleanRejections = samples.filter(sample => sample.body?.success === false &&
    (sample.status === 409 || (sample.status === 400 && sample.body.message === 'Cab is full'))).length;
  const versionErrors = samples.filter(sample => sample.status === 500 &&
    /No matching document found.*version/i.test(sample.body?.message ?? '')).length;
  const noCab = samples.filter(sample => sample.status === 404 &&
    sample.body?.message === 'No available cabs found').length;
  const remainingSeats = cab.capacity - after.passengers.length;
  const rideDocuments = await ActiveRide.countDocuments();
  const overbookedSeats = Math.max(0, -remainingSeats);
  return {
    label, ...summary, startingSeats: seats, remainingSeats, persistedNewPassengers: persisted.length,
    verifiedBookings: verified, overbookedSeats, cleanRejections, noCab, versionErrors, rideDocuments,
    otherFailures: summary.failures - cleanRejections - noCab - versionErrors,
    startingVersion: ride.__v, finalVersion: after.__v,
    dispatchSpreadMs: Math.max(...samples.map(sample => sample.start)) - Math.min(...samples.map(sample => sample.start)),
    passed: summary.successes === seats && verified === seats && persisted.length === seats &&
      cleanRejections === contentionCount - seats && remainingSeats === 0 && rideDocuments === 1
  };
}

const pricingWarmups = 5;
const pricingServiceCount = 50;
const pricingHttpCount = 30;
const pricingScenarios = [
  { name: 'Baseline demand, solo', pending: 0, passengers: 1, surge: 1, discount: 1 },
  { name: 'Baseline demand, 2 passengers', pending: 0, passengers: 2, surge: 1, discount: 0.7 },
  { name: 'Baseline demand, 4 passengers', pending: 0, passengers: 4, surge: 1, discount: 0.5 },
  { name: 'Moderate surge, solo', pending: 8, passengers: 1, surge: 1.5, discount: 1 },
  { name: 'Maximum surge, solo', pending: 40, passengers: 1, surge: 3, discount: 1 },
  { name: 'Maximum surge, 4 passengers', pending: 40, passengers: 4, surge: 3, discount: 0.5 }
];

async function runPricing(server, agent) {
  await resetBookings();
  const dropoff = [airport[0], airport[1] + 0.09];
  const cabs = await Cab.insertMany(Array.from({ length: 4 }, (_, i) =>
    cabFixture(`PRICE${i}`, 4, offsetKm(airport, 0, i * 2))));
  await ActiveRide.insertMany(cabs.slice(2).map(cab => rideFixture(cab,
    Array.from({ length: cab.capacity }, () => booking(airport, dropoff)), airport, dropoff)));
  // Cab's schema omits status. This raw fixture enables the controller's
  // available-cab path using the stored value that its query requires.
  await Cab.collection.updateOne({ _id: cabs[0]._id }, { $set: { status: 'available' } });

  const results = [];
  const distance = 6371 * Math.PI / 180 * 0.09; // exact meridian arc in km
  const cents = value => Math.round(100 * value) / 100;
  for (const scenario of pricingScenarios) {
    await RideRequest.deleteMany({});
    if (scenario.pending) {
      await RideRequest.insertMany(Array.from({ length: scenario.pending }, () => booking(airport, dropoff)));
    }
    const expected = {
      price: cents((5 + 2.5 * distance) * scenario.surge * scenario.discount),
      breakdown: { baseFare: 5, distanceCost: cents(2.5 * distance), distanceKm: cents(distance),
        surgeMultiplier: scenario.surge, poolDiscountFactor: scenario.discount, passengerCount: scenario.passengers }
    };
    const samples = [];
    for (let i = -pricingWarmups; i < pricingServiceCount; i++) {
      const start = performance.now();
      const actual = await calculateDynamicPrice(point(airport), point(dropoff), scenario.passengers);
      const latencyMs = performance.now() - start;
      const passed = actual.success && actual.price === expected.price &&
        isDeepStrictEqual(actual.breakdown, expected.breakdown);
      if (i >= 0) samples.push({ latencyMs, actual, passed });
    }
    const servicePasses = samples.filter(sample => sample.passed).length;
    const service = { ...latency(samples), samples, passes: servicePasses,
      failures: samples.length - servicePasses };

    let httpPricing = null;
    if (scenario.passengers === 1) {
      const httpSamples = [];
      for (let i = -pricingWarmups; i < pricingHttpCount; i++) {
        const payload = booking(airport, dropoff);
        const sample = await request(server, agent, payload);
        const created = await ActiveRide.findOne({ cabId: cabs[0]._id }).lean();
        if (created) await ActiveRide.deleteOne({ _id: created._id });
        const passed = sample.status === 201 && booked(sample) && Boolean(created) &&
          rideId(sample) === String(created._id) && created.totalPrice === expected.price &&
          created.passengers.length === 1 && String(created.passengers[0].userId) === String(payload.userId);
        if (i >= 0) httpSamples.push({ ...sample, storedPrice: created?.totalPrice ?? null, passed });
      }
      const passes = httpSamples.filter(sample => sample.passed).length;
      httpPricing = { ...summarizeHttp(httpSamples), passes, priceFailures: httpSamples.length - passes };
    }
    results.push({ ...scenario, totalCabs: 4, availableCabs: 2, expected, service, http: httpPricing,
      passed: service.failures === 0 && (httpPricing === null || httpPricing.priceFailures === 0) });
  }
  return { scenarios: results, warmups: pricingWarmups, passed: results.every(result => result.passed) };
}

async function main() {
  const cwd = join(__dirname, '..');
  const uri = process.env.BENCH_MONGO_URI || 'mongodb://127.0.0.1:27017';
  const agent = new http.Agent({ keepAlive: true, maxSockets: contentionCount, maxFreeSockets: contentionCount });
  let server;
  let ownsDb = false;
  let results;
  try {
    await mongoose.connect(uri, { dbName, autoIndex: false, autoCreate: false,
      maxPoolSize: 100, serverSelectionTimeoutMS: 10_000 });
    const db = mongoose.connection.db;
    if (db.databaseName !== dbName || (await db.listCollections().toArray()).length) {
      throw new Error('Expected a fresh benchmark database');
    }
    ownsDb = true;
    const admin = db.admin();
    const buildInfo = await admin.command({ buildInfo: 1 });
    const hello = await admin.command({ hello: 1 });
    results = {
      environment: {
        startedAtUtc: new Date().toISOString(),
        gitCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim(),
        node: process.version, mongo: buildInfo.version,
        mongoTopology: hello.msg === 'isdbgrid' ? 'sharded' : hello.setName ? 'replica set' : 'standalone',
        mongoTarget: process.env.BENCH_MONGO_URI ? 'BENCH_MONGO_URI' : '127.0.0.1:27017',
        mongoose: mongoose.version, express: require('express/package.json').version,
        os: `${os.type()} ${os.release()} (${os.arch()})`, cpu: os.cpus()[0]?.model,
        logicalCpus: os.cpus().length, memoryGiB: Math.round(os.totalmem() / 2 ** 30 * 100) / 100,
        database: dbName, maxMongoPoolSize: 100, maxHttpSockets: contentionCount, requestTimeoutMs
      },
      indexes: await buildIndexes(),
      dataset: { airport: 'Delhi Indira Gandhi International Airport (DEL)', center: airport, seed: 826421,
        pickupRadiusKm: 28, targetCases: matchingCount + matchingWarmups, activeRides: null, cabs: null },
      cleanup: { state: 'pending' }
    };
    server = await startApp();
    console.log(`[Benchmark] Seeding ${rideCount} active rides in ${dbName}`);
    const targets = await seedMatching();
    results.dataset.activeRides = await ActiveRide.countDocuments({ status: 'active' });
    results.dataset.cabs = await Cab.countDocuments();
    if (results.dataset.activeRides !== rideCount || results.dataset.cabs !== rideCount) {
      throw new Error('Matching dataset counts do not match the workload');
    }
    console.log(`[Benchmark] Running ${matchingCount} matching requests at concurrency ${matchingConcurrency}`);
    results.matching = await runMatching(server, agent, targets);
    console.log('[Benchmark] Running 100-request contention waves');
    results.contention = [
      await runContention(server, agent, 'A: 1-seat bottleneck', 1),
      await runContention(server, agent, 'B: 4-seat pool', 4)
    ];
    console.log('[Benchmark] Running dynamic pricing scenarios');
    results.pricing = await runPricing(server, agent);
    results.passed = results.matching.passed && results.contention.every(test => test.passed) &&
      results.pricing.passed;
    results.finishedAtUtc = new Date().toISOString();
    await writeFile(join(__dirname, 'results.json'), JSON.stringify(results, null, 2) + '\n');
    await writeFile(join(__dirname, 'BENCHMARK_REPORT.md'), renderReport(results));
  } finally {
    agent.destroy();
    try {
      if (server) await new Promise((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()));
    } finally {
      try {
        if (ownsDb) {
          if (mongoose.connection.db?.databaseName !== dbName) throw new Error('Database ownership check failed');
          await mongoose.connection.dropDatabase();
          const collections = await mongoose.connection.db.listCollections().toArray();
          if (collections.length) throw new Error('Benchmark database still has collections after drop');
        }
      } finally {
        await mongoose.disconnect();
      }
    }
  }
  results.cleanup = { state: 'dropped and verified', database: dbName };
  await writeFile(join(__dirname, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  await writeFile(join(__dirname, 'BENCHMARK_REPORT.md'), renderReport(results));
  printSummary(results);
  if (!results.passed) process.exitCode = 1;
}

main().catch(error => {
  console.error('[Benchmark] Execution failed:', error);
  process.exitCode = 1;
});
