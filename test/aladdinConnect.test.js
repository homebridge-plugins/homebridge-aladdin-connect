// Tests run against the compiled plugin in dist/ with a fake Genie/Cognito API plugged in as the
// axios adapter, so the real retry and caching behaviour is exercised without network access.
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { AxiosError } = require("axios");
const { AladdinConnect } = require("../dist/aladdinConnect");

const log = { debug() {}, info() {}, warn() {}, error() {} };

function door(status = 4) {
  return {
    id: "ABCDEF123456_1",
    door_index: 1,
    name: "Garage Door",
    status,
    link_status: 3,
    battery_level: 0,
    fault: 0,
  };
}

function fakeApi() {
  const api = {
    calls: [],
    doorStatus: 4,
    authStatus: 200,
    devicesStatus: 200,
    expiresIn: 3600,
    refreshStatus: 200,
    rejectTokens: [],
  };
  api.adapter = async (config) => {
    const url = config.url;
    const target = config.headers?.["X-Amz-Target"] ?? "";
    const body =
      typeof config.data === "string"
        ? JSON.parse(config.data || "{}")
        : config.data;
    api.calls.push({
      method: config.method,
      url,
      flow: body?.AuthFlow,
      body,
      auth: config.headers?.Authorization,
    });
    const reply = (status, data) => {
      const response = {
        status,
        statusText: String(status),
        headers: {},
        config,
        data,
      };
      if (status >= 400) {
        throw new AxiosError(
          `HTTP ${status}`,
          AxiosError.ERR_BAD_RESPONSE,
          config,
          null,
          response,
        );
      }
      return response;
    };
    if (url.includes("cognito-idp") && target.endsWith("InitiateAuth")) {
      if (body.AuthFlow === "REFRESH_TOKEN_AUTH" && api.refreshStatus !== 200) {
        return reply(
          api.refreshStatus,
          api.refreshStatus === 400
            ? {
                __type: "NotAuthorizedException",
                message: "Invalid Refresh Token",
              }
            : {},
        );
      }
      return reply(api.authStatus, {
        AuthenticationResult: {
          AccessToken: `token-${api.calls.length}`,
          IdToken: "x.eyJjb2duaXRvOnVzZXJuYW1lIjoidXNlci1zdWIifQ.x",
          RefreshToken:
            body.AuthFlow === "REFRESH_TOKEN_AUTH" ? undefined : "refresh-1",
          ExpiresIn: api.expiresIn,
          TokenType: "Bearer",
        },
      });
    }
    if (url.endsWith("/devices")) {
      if (
        api.rejectTokens.length &&
        api.rejectTokens.includes(config.headers?.Authorization)
      ) {
        return reply(401, { message: "Unauthorized" });
      }
      return reply(api.devicesStatus, {
        devices: [
          {
            id: 42,
            serial_number: "ABCDEF123456",
            ownership: "owned",
            doors: [door(api.doorStatus)],
          },
        ],
      });
    }
    if (url.includes("/command/")) {
      return reply(200, {});
    }
    return reply(404, {});
  };
  return api;
}

let api;
let client;

const PubSub = require("pubsub-js");

beforeEach(() => {
  PubSub.clearAllSubscriptions();
  api = fakeApi();
  client = new AladdinConnect(log, {
    username: "me@example.com",
    password: "secret",
  });
  client.session.defaults.adapter = api.adapter;
  // Never let a real poll timer outlive its test.
  client.scheduled = [];
  client.schedulePoll = (ms) => {
    client.scheduled.push(ms);
    client.pollTimer = null;
  };
});

const count = (pred) => api.calls.filter(pred).length;
const logins = () => count((c) => c.url.includes("cognito-idp"));
const deviceFetches = () => count((c) => c.url.endsWith("/devices"));

test("access token is reused for its lifetime instead of logging in on every call", async () => {
  api.expiresIn = 120; // 60 s usable lifetime after the 60 s safety margin
  await client.getAllDoors();
  await new Promise((r) => setTimeout(r, 50));
  await client.getAllDoors();
  assert.equal(deviceFetches(), 2);
  assert.equal(logins(), 1);
});

test("every status request goes to Genie (there is no status cache)", async () => {
  await client.getAllDoors();
  api.doorStatus = 2;
  const [d] = await client.getAllDoors();
  assert.equal(deviceFetches(), 2);
  assert.equal(d.status, 2);
});

test("a rejected login is not retried", async () => {
  api.authStatus = 400;
  await assert.rejects(client.getAllDoors());
  assert.equal(logins(), 1);
});

test("server errors are retried", async () => {
  let failures = 1;
  const inner = api.adapter;
  client.session.defaults.adapter = async (config) => {
    if (config.url.endsWith("/devices") && failures-- > 0) {
      const response = {
        status: 503,
        statusText: "503",
        headers: {},
        config,
        data: {},
      };
      throw new AxiosError(
        "HTTP 503",
        AxiosError.ERR_BAD_RESPONSE,
        config,
        null,
        response,
      );
    }
    return inner(config);
  };
  const doors = await client.getAllDoors();
  assert.equal(doors.length, 1);
});

test("an expired access token is renewed with the refresh token, not the password", async () => {
  api.expiresIn = 60; // expires immediately once the 60 s safety margin is applied
  await client.getAllDoors();
  await client.getAllDoors();
  const flows = api.calls.filter((c) => c.flow).map((c) => c.flow);
  assert.deepEqual(flows, ["USER_PASSWORD_AUTH", "REFRESH_TOKEN_AUTH"]);
  const refresh = api.calls.find((c) => c.flow === "REFRESH_TOKEN_AUTH").body
    .AuthParameters;
  assert.equal(refresh.REFRESH_TOKEN, "refresh-1");
  assert.equal(refresh.PASSWORD, undefined);
  // The secret hash for refreshes is computed from Cognito's username (from the ID token).
  const { createHmac } = require("crypto");
  const expected = createHmac(
    "sha256",
    "7bokto0ep96055k42fnrmuth84k7jdcjablestb7j53o8lp63v5",
  )
    .update("user-sub" + "27iic8c3bvslqngl3hso83t74b")
    .digest("base64");
  assert.equal(refresh.SECRET_HASH, expected);
});

test("a refresh token Cognito rejects falls back to a password login", async () => {
  api.expiresIn = 60;
  api.refreshStatus = 400;
  await client.getAllDoors();
  await client.getAllDoors();
  const flows = api.calls.filter((c) => c.flow).map((c) => c.flow);
  assert.deepEqual(flows, [
    "USER_PASSWORD_AUTH",
    "REFRESH_TOKEN_AUTH",
    "USER_PASSWORD_AUTH",
  ]);
});

test("a refresh that fails for another reason keeps the refresh token and skips the password", async () => {
  api.expiresIn = 60;
  await client.getAllDoors();
  api.refreshStatus = 503; // outlasts the retries
  await assert.rejects(client.getAllDoors());
  api.refreshStatus = 200;
  await client.getAllDoors();
  const flows = api.calls.filter((c) => c.flow).map((c) => c.flow);
  assert.equal(flows.filter((f) => f === "USER_PASSWORD_AUTH").length, 1);
  assert.equal(flows.at(-1), "REFRESH_TOKEN_AUTH");
});

test("a token rejected by Genie (401) is replaced and the request retried once", async () => {
  await client.getAllDoors();
  api.rejectTokens = [api.calls.find((c) => c.auth)?.auth];
  const doors = await client.getAllDoors();
  assert.equal(doors.length, 1);
  assert.equal(logins(), 2);
});

// Poll scheduling: replace the timer with a recorder and drive poll() by hand.
function recordPolls() {
  const scheduled = client.scheduled;
  const sub = client.subscribe(
    { deviceId: 42, index: 1, name: "Garage Door" },
    (info) => (sub.last = info),
  );
  return { scheduled, sub };
}

test("polls every 15 s while the door is still", async () => {
  const { scheduled } = recordPolls();
  await client.poll();
  assert.equal(scheduled.at(-1), 15000);
});

test("polls every 3 s while the door is moving", async () => {
  const { scheduled } = recordPolls();
  api.doorStatus = 2; // OPENING
  await client.poll();
  assert.equal(scheduled.at(-1), 3000);
});

test("uses the configured poll interval while the door is still", async () => {
  client.config.doorStatusPollInterval = 5000;
  const { scheduled } = recordPolls();
  await client.poll();
  assert.equal(scheduled.at(-1), 5000);
});

test("polls fast right after a command, before Genie reports movement", async () => {
  const { scheduled } = recordPolls();
  const [d] = await client.getAllDoors();
  await client.setDoorStatus(d, 1);
  assert.equal(scheduled.at(-1), 1000);
  await client.poll(); // Genie still says CLOSED
  assert.equal(scheduled.at(-1), 3000);
});

test("stops fast polling as soon as the door reaches the commanded position", async () => {
  const { scheduled } = recordPolls();
  const [d] = await client.getAllDoors();
  await client.setDoorStatus(d, 1); // OPEN
  api.doorStatus = 2; // OPENING
  await client.poll();
  assert.equal(scheduled.at(-1), 3000);
  api.doorStatus = 1; // OPEN
  await client.poll();
  assert.equal(scheduled.at(-1), 15000);
});

test("a door that times out keeps fast polling until the deadline", async (t) => {
  const { scheduled } = recordPolls();
  const [d] = await client.getAllDoors();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await client.setDoorStatus(d, 1); // OPEN
  api.doorStatus = 3; // TIMEOUT_OPENING
  await client.poll();
  assert.equal(scheduled.at(-1), 3000);
  t.mock.timers.tick(60 * 1000);
  await client.poll();
  assert.equal(scheduled.at(-1), 15000);
});

test("a retry after a timeout stops fast polling once the door arrives", async () => {
  const { scheduled } = recordPolls();
  api.doorStatus = 3; // TIMEOUT_OPENING from the failed first attempt
  const [d] = await client.getAllDoors();
  await client.setDoorStatus(d, 1); // OPEN again
  await client.poll(); // Genie still shows the old timeout
  assert.equal(scheduled.at(-1), 3000);
  api.doorStatus = 1; // OPEN
  await client.poll();
  assert.equal(scheduled.at(-1), 15000);
});

test("stops fast polling when a command the door never acts on times out", async (t) => {
  const { scheduled } = recordPolls();
  const [d] = await client.getAllDoors();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await client.setDoorStatus(d, 1); // Genie keeps saying CLOSED
  await client.poll();
  assert.equal(scheduled.at(-1), 3000);
  t.mock.timers.tick(60 * 1000);
  await client.poll();
  assert.equal(scheduled.at(-1), 15000);
});

test("backs off while Genie is unreachable and recovers", async () => {
  const { scheduled } = recordPolls();
  api.devicesStatus = 503;
  await client.poll();
  await client.poll();
  assert.deepEqual(scheduled.slice(-2), [30000, 60000]);
  api.devicesStatus = 200;
  await client.poll();
  assert.equal(scheduled.at(-1), 15000);
});

// ---- passwordFile and the login kept across restarts -------------------------------------------

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpDirs = [];
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aladdin-test-"));
  tmpDirs.push(dir);
  return dir;
}
require("node:test").after(() =>
  tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })),
);

function secretFile(content, mode = 0o600) {
  const file = path.join(tmpDir(), "password");
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  return file;
}

// A client like the plugin makes, with its own fake API and captured log lines.
function makeClient(config, storagePath) {
  const lines = [];
  const capture =
    (lvl) =>
    (...a) =>
      lines.push(`${lvl}: ${a.map(String).join(" ")}`);
  const logger = {
    debug: capture("debug"),
    info: capture("info"),
    warn: capture("warn"),
    error: capture("error"),
  };
  const fake = fakeApi();
  const c = new AladdinConnect(
    logger,
    { username: "me@example.com", ...config },
    storagePath,
  );
  c.session.defaults.adapter = fake.adapter;
  c.schedulePoll = () => {
    c.pollTimer = null;
  };
  return { c, fake, lines };
}
const flowsOf = (fake) => fake.calls.filter((x) => x.flow).map((x) => x.flow);
const passwordSent = (fake) =>
  fake.calls
    .filter((x) => x.flow === "USER_PASSWORD_AUTH")
    .map((x) => x.body.AuthParameters.PASSWORD);
const posix = process.platform !== "win32";

test("passwordFile: the file's password is used, not the password setting", async () => {
  const { c, fake, lines } = makeClient({
    password: "inline",
    passwordFile: secretFile("from-file\n"),
  });
  await c.getAllDoors();
  assert.deepEqual(passwordSent(fake), ["from-file"]);
  assert.deepEqual(
    lines.filter((l) => /^(warn|error)/.test(l)),
    [],
  );
});

test("passwordFile that can't be used: an error, no login sent, no fallback to the password setting", async () => {
  const missing = path.join(tmpDir(), "nope");
  for (const [file, expect] of [
    [missing, `passwordFile ${missing} can't be read (no such file)`],
    [secretFile("\n"), "is empty"],
    [
      "relative/pw",
      "passwordFile must be the full path of a file (~/ is allowed)",
    ],
  ]) {
    const { c, fake, lines } = makeClient({
      password: "inline",
      passwordFile: file,
    });
    await assert.rejects(c.getAllDoors(), (e) => e.message.includes(expect));
    assert.equal(fake.calls.length, 0, `${file}: nothing sent to Cognito`);
    assert.ok(
      lines.some((l) => l.startsWith("error:") && l.includes(expect)),
      lines.join("\n"),
    );
    assert.ok(
      !lines.some((l) => l.includes("relative/pw")),
      "the setting's value is never logged",
    );
  }
});

test("passwordFile is read again at each login, so a fixed file works without a restart", async () => {
  const file = path.join(tmpDir(), "later");
  const { c, fake } = makeClient({ passwordFile: file });
  await assert.rejects(c.getAllDoors());
  fs.writeFileSync(file, "fixed", { mode: 0o600 });
  await c.getAllDoors();
  assert.deepEqual(passwordSent(fake), ["fixed"]);
});

test(
  "passwordFile every user can read: a warning with the fix, still used; group-readable is fine",
  { skip: !posix },
  async () => {
    const file = secretFile("pw", 0o644);
    const { c, fake, lines } = makeClient({ passwordFile: file });
    await c.getAllDoors();
    assert.deepEqual(passwordSent(fake), ["pw"]);
    assert.ok(
      lines.some(
        (l) => l.startsWith("warn:") && l.includes(`chmod 600 ${file}`),
      ),
      lines.join("\n"),
    );
    fs.chmodSync(file, 0o640);
    assert.ok(
      !makeClient({ passwordFile: file }).lines.some((l) =>
        l.startsWith("warn:"),
      ),
    );
  },
);

test("no password at all: a clear error and nothing sent", async () => {
  const { c, fake } = makeClient({});
  await assert.rejects(c.getAllDoors(), /No password set/);
  assert.equal(fake.calls.length, 0);
});

test("the login is kept across restarts: the next run refreshes instead of sending the password", async () => {
  const storage = tmpDir();
  const first = makeClient({ password: "secret" }, storage);
  await first.c.getAllDoors();
  const file = path.join(storage, ".aladdin-connect-login.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(
    [saved.username, saved.cognitoUsername, saved.refreshToken],
    ["me@example.com", "user-sub", "refresh-1"],
  );
  if (posix) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(
    !JSON.stringify(saved).includes("secret"),
    "the password is never saved",
  );

  const second = makeClient({ password: "secret" }, storage);
  await second.c.getAllDoors();
  assert.deepEqual(flowsOf(second.fake), ["REFRESH_TOKEN_AUTH"]);
  // The refresh uses Cognito's own username, kept with the token, for the secret hash
  const { createHmac } = require("crypto");
  const expected = createHmac(
    "sha256",
    "7bokto0ep96055k42fnrmuth84k7jdcjablestb7j53o8lp63v5",
  )
    .update("user-sub" + "27iic8c3bvslqngl3hso83t74b")
    .digest("base64");
  assert.equal(second.fake.calls[0].body.AuthParameters.SECRET_HASH, expected);
});

test("a kept login Genie rejects is removed and replaced by a password login", async () => {
  const storage = tmpDir();
  await makeClient({ password: "secret" }, storage).c.getAllDoors();
  const next = makeClient({ password: "secret" }, storage);
  next.fake.refreshStatus = 400;
  await next.c.getAllDoors();
  assert.deepEqual(flowsOf(next.fake), [
    "REFRESH_TOKEN_AUTH",
    "USER_PASSWORD_AUTH",
  ]);
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(storage, ".aladdin-connect-login.json"),
        "utf8",
      ),
    ).refreshToken,
    "refresh-1",
  );
  // And if the password login then fails too, no stale login is left behind
  const third = makeClient({ password: "secret" }, storage);
  third.fake.refreshStatus = 400;
  third.fake.authStatus = 400;
  await assert.rejects(third.c.getAllDoors());
  assert.equal(
    fs.existsSync(path.join(storage, ".aladdin-connect-login.json")),
    false,
  );
});

test("a refresh that fails for another reason keeps the kept login", async () => {
  const storage = tmpDir();
  await makeClient({ password: "secret" }, storage).c.getAllDoors();
  const next = makeClient({ password: "secret" }, storage);
  next.fake.refreshStatus = 503;
  await assert.rejects(next.c.getAllDoors());
  assert.ok(fs.existsSync(path.join(storage, ".aladdin-connect-login.json")));
});

test("a kept login for another account, or a damaged file, is ignored", async () => {
  const storage = tmpDir();
  await makeClient({ password: "secret" }, storage).c.getAllDoors();
  const other = makeClient(
    { username: "someone@example.com", password: "x" },
    storage,
  );
  await other.c.getAllDoors();
  assert.deepEqual(flowsOf(other.fake), ["USER_PASSWORD_AUTH"]);
  fs.writeFileSync(
    path.join(storage, ".aladdin-connect-login.json"),
    "not json",
  );
  const damaged = makeClient(
    { username: "someone@example.com", password: "x" },
    storage,
  );
  await damaged.c.getAllDoors();
  assert.deepEqual(flowsOf(damaged.fake), ["USER_PASSWORD_AUTH"]);
});

test("the account name is matched without regard to case", async () => {
  const storage = tmpDir();
  await makeClient({ password: "secret" }, storage).c.getAllDoors();
  const next = makeClient(
    { username: "Me@Example.com", password: "secret" },
    storage,
  );
  await next.c.getAllDoors();
  assert.deepEqual(flowsOf(next.fake), ["REFRESH_TOKEN_AUTH"]);
});

test("rememberLogin false: nothing kept, and a login kept earlier is removed", async () => {
  const storage = tmpDir();
  await makeClient({ password: "secret" }, storage).c.getAllDoors();
  const file = path.join(storage, ".aladdin-connect-login.json");
  assert.ok(fs.existsSync(file));
  const off = makeClient({ password: "secret", rememberLogin: false }, storage);
  assert.equal(fs.existsSync(file), false, "removed at startup");
  await off.c.getAllDoors();
  assert.deepEqual(flowsOf(off.fake), ["USER_PASSWORD_AUTH"]);
  assert.equal(fs.existsSync(file), false, "not written");
});

test("without a storage folder (as before) nothing is written", async () => {
  const { c, fake } = makeClient({ password: "secret" });
  await c.getAllDoors();
  assert.deepEqual(flowsOf(fake), ["USER_PASSWORD_AUTH"]);
});

test("a refresh that hands out a new refresh token (rotation) keeps the new one", async () => {
  const storage = tmpDir();
  await makeClient({ password: "secret" }, storage).c.getAllDoors();
  const next = makeClient({ password: "secret" }, storage);
  const original = next.fake.adapter;
  next.c.session.defaults.adapter = async (config) => {
    const response = await original(config);
    const body = JSON.parse(config.data || "{}");
    if (body.AuthFlow === "REFRESH_TOKEN_AUTH") {
      response.data.AuthenticationResult.RefreshToken = "refresh-rotated";
    }
    return response;
  };
  await next.c.getAllDoors();
  const saved = JSON.parse(
    fs.readFileSync(path.join(storage, ".aladdin-connect-login.json"), "utf8"),
  );
  assert.equal(saved.refreshToken, "refresh-rotated");
});
