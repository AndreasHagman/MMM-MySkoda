"use strict";

const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");

const { createClient, SkodaApiError, parseRetryAfterMs, parseRateLimit, parseKeyExpiresAt, problemTypeSlug } = require("../skoda-api");

const VIN = "TMBJB9NY5RF999999";
const BASE = "https://public.api.connect.skoda-auto.cz";

function fakeHeaders(map = {}) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => lower[name.toLowerCase()] ?? null };
}

function fakeResponse(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: fakeHeaders(headers),
    text: async () => (body === undefined ? "" : JSON.stringify(body))
  };
}

function client(fetchImpl) {
  return createClient({ apiKey: "KEY", vin: VIN, fetchImpl, now: () => Date.parse("2026-11-30T12:00:00Z") });
}

describe("header parsing", () => {
  it("parses Retry-After as seconds or as an HTTP date", () => {
    assert.strictEqual(parseRetryAfterMs(fakeHeaders({ "Retry-After": "10" })), 10000);
    assert.strictEqual(parseRetryAfterMs(fakeHeaders({ "Retry-After": "Mon, 30 Nov 2026 12:00:30 GMT" }), Date.parse("2026-11-30T12:00:00Z")), 30000);
    assert.strictEqual(parseRetryAfterMs(fakeHeaders({})), null);
    assert.strictEqual(parseRetryAfterMs(fakeHeaders({ "Retry-After": "soon" })), null);
  });

  it("parses RateLimit-* headers and returns null when none are present", () => {
    assert.deepStrictEqual(parseRateLimit(fakeHeaders({ "RateLimit-Limit": "20", "RateLimit-Remaining": "17", "RateLimit-Reset": "1800" })), { limit: 20, remaining: 17, resetSeconds: 1800 });
    assert.strictEqual(parseRateLimit(fakeHeaders({})), null);
  });

  it("normalises X-API-Key-Expires-At to ISO", () => {
    assert.strictEqual(parseKeyExpiresAt(fakeHeaders({ "X-API-Key-Expires-At": "2027-02-28T00:00:00Z" })), "2027-02-28T00:00:00.000Z");
    assert.strictEqual(parseKeyExpiresAt(fakeHeaders({ "X-API-Key-Expires-At": "garbage" })), null);
  });

  it("reduces problem type URIs to their slug", () => {
    assert.strictEqual(problemTypeSlug("https://public.api.connect.skoda-auto.cz/problems/api-key-expired"), "api-key-expired");
    assert.strictEqual(problemTypeSlug("about:blank"), null);
    assert.strictEqual(problemTypeSlug(undefined), null);
  });
});

describe("createClient()", () => {
  it("requires apiKey and vin", () => {
    assert.throws(() => createClient({ vin: VIN, fetchImpl: () => {} }), /apiKey/);
    assert.throws(() => createClient({ apiKey: "K", fetchImpl: () => {} }), /vin/);
  });

  it("getVehicle sends the API key and a comma-separated include list", async () => {
    const fetchImpl = mock.fn(async () => fakeResponse(200, { vehicle: { vin: VIN }, errors: [] }, { "RateLimit-Remaining": "19", "X-API-Key-Expires-At": "2027-01-01T00:00:00Z" }));
    const res = await client(fetchImpl).getVehicle(["info", "auxiliaryHeating", "operations"]);
    const [url, options] = fetchImpl.mock.calls[0].arguments;
    assert.strictEqual(url, `${BASE}/api/v1/vehicles/${VIN}?include=info,auxiliaryHeating,operations`);
    assert.strictEqual(options.method, "GET");
    assert.strictEqual(options.headers["X-API-Key"], "KEY");
    assert.strictEqual(options.body, undefined);
    assert.strictEqual(res.data.vehicle.vin, VIN);
    assert.strictEqual(res.meta.rateLimit.remaining, 19);
    assert.strictEqual(res.meta.keyExpiresAt, "2027-01-01T00:00:00.000Z");
  });

  it("getVehicle without include fetches everything", async () => {
    const fetchImpl = mock.fn(async () => fakeResponse(200, { vehicle: { vin: VIN } }));
    await client(fetchImpl).getVehicle();
    assert.strictEqual(fetchImpl.mock.calls[0].arguments[0], `${BASE}/api/v1/vehicles/${VIN}`);
  });

  it("getVehicle rejects unknown include parts before calling the API", async () => {
    const fetchImpl = mock.fn();
    await assert.rejects(async () => client(fetchImpl).getVehicle(["bogus"]), /bogus/);
    assert.strictEqual(fetchImpl.mock.callCount(), 0);
  });

  it("startAuxiliaryHeating posts spin, duration and optional fields, and accepts 202 with no body", async () => {
    const fetchImpl = mock.fn(async () => fakeResponse(202));
    const res = await client(fetchImpl).startAuxiliaryHeating({ spin: 1234, durationInSeconds: 1200, startMode: "VENTILATION" });
    const [url, options] = fetchImpl.mock.calls[0].arguments;
    assert.strictEqual(url, `${BASE}/api/v1/vehicles/${VIN}/auxiliary-heating/start`);
    assert.strictEqual(options.method, "POST");
    assert.strictEqual(options.headers["Content-Type"], "application/json");
    assert.deepStrictEqual(JSON.parse(options.body), { spin: "1234", durationInSeconds: 1200, startMode: "VENTILATION" });
    assert.strictEqual(res.status, 202);
    assert.strictEqual(res.data, null);
  });

  it("startAuxiliaryHeating omits optional fields that were not given", async () => {
    const fetchImpl = mock.fn(async () => fakeResponse(202));
    await client(fetchImpl).startAuxiliaryHeating({ spin: "0000" });
    assert.deepStrictEqual(JSON.parse(fetchImpl.mock.calls[0].arguments[1].body), { spin: "0000" });
  });

  it("startAuxiliaryHeating refuses to run without an S-PIN", async () => {
    const fetchImpl = mock.fn();
    await assert.rejects(async () => client(fetchImpl).startAuxiliaryHeating({ durationInSeconds: 600 }), /spin/);
    assert.strictEqual(fetchImpl.mock.callCount(), 0);
  });

  it("stop and ventilation/AC endpoints hit the right paths", async () => {
    const fetchImpl = mock.fn(async () => fakeResponse(202));
    const c = client(fetchImpl);
    await c.stopAuxiliaryHeating();
    await c.startActiveVentilation();
    await c.stopActiveVentilation();
    await c.startAirConditioning({ targetTemperature: { value: 21, unit: "CELSIUS" } });
    await c.stopAirConditioning();
    const paths = fetchImpl.mock.calls.map((call) => call.arguments[0].replace(`${BASE}/api/v1/vehicles/${VIN}`, ""));
    assert.deepStrictEqual(paths, ["/auxiliary-heating/stop", "/active-ventilation/start", "/active-ventilation/stop", "/air-conditioning/start", "/air-conditioning/stop"]);
    assert.deepStrictEqual(JSON.parse(fetchImpl.mock.calls[3].arguments[1].body), { targetTemperature: { value: 21, unit: "CELSIUS" } });
  });

  it("turns problem+json responses into SkodaApiError with the problem slug", async () => {
    const fetchImpl = mock.fn(async () => fakeResponse(401, { type: "https://public.api.connect.skoda-auto.cz/problems/api-key-expired", title: "Unauthorized", status: 401, detail: "The API key expired on 2026-09-01T00:00:00Z." }));
    await assert.rejects(client(fetchImpl).getVehicle(), (err) => {
      assert.ok(err instanceof SkodaApiError);
      assert.strictEqual(err.status, 401);
      assert.strictEqual(err.problemType, "api-key-expired");
      assert.match(err.message, /expired/);
      return true;
    });
  });

  it("carries Retry-After on 429 so callers can back off", async () => {
    const fetchImpl = mock.fn(async () => fakeResponse(429, { type: "https://public.api.connect.skoda-auto.cz/problems/vehicle-not-accepting-requests", status: 429 }, { "Retry-After": "10", "RateLimit-Remaining": "5" }));
    await assert.rejects(client(fetchImpl).stopAuxiliaryHeating(), (err) => {
      assert.strictEqual(err.problemType, "vehicle-not-accepting-requests");
      assert.strictEqual(err.retryAfterMs, 10000);
      assert.strictEqual(err.meta.rateLimit.remaining, 5);
      return true;
    });
  });

  it("handles non-JSON error bodies and network failures", async () => {
    const htmlFetch = mock.fn(async () => ({ status: 503, headers: fakeHeaders(), text: async () => "<html>down</html>" }));
    await assert.rejects(client(htmlFetch).getVehicle(), (err) => err.status === 503 && err.problemType === null);

    const failingFetch = mock.fn(async () => {
      throw new Error("ECONNRESET");
    });
    await assert.rejects(client(failingFetch).getVehicle(), (err) => err.status === null && err.problemType === "network" && /ECONNRESET/.test(err.message));
  });
});
