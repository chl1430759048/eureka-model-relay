// Composition root: config → session → platform → upstream → routes → server.
import { loadConfig } from "./config.mjs";
import { createSession, SessionExpiredError } from "./session.mjs";
import { createPlatform } from "./platform.mjs";
import { createUpstream } from "./upstream.mjs";
import { createOpenAiRoutes } from "./openai.mjs";
import { createAnthropicRoutes } from "./anthropic.mjs";
import { createRelayServer } from "./server.mjs";
import { exitWhenParentGone } from "./parent-watch.mjs";
import { createUsage } from "./usage.mjs";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CATALOG_REFRESH_MS = 10 * 60 * 1000;

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`[eureka-relay] 配置错误：${error.message}`);
  process.exit(1);
}

const session = createSession({ userDataDir: config.userDataDir, origin: config.origin });
const platform = createPlatform({ session });
const upstream = createUpstream({ baseUrl: config.mopassBaseUrl, platform });

let prices = {};
try {
  prices = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "prices.json"), "utf8"));
} catch {
  console.warn("[eureka-relay] 价目表读取失败，只统计 token，不折算金额");
}
const usage = createUsage({ baseDir: join(dirname(fileURLToPath(import.meta.url)), ".."), prices, limit: config.limitTokens, enforce: config.limitEnforce });

const health = {
  method: "GET",
  path: "/health",
  public: true,
  async handle({ res }) {
    try {
      const models = await platform.catalog();
      json(res, 200, {
        ok: true, session: "ok", models: models.length, catalog: "ok",
        credential: "unchecked", ephemeral: "unchecked", upstream: "unchecked",
        defaultModel: config.defaultModel ?? platform.defaultModel()?.code ?? null,
      });
    } catch (error) {
      const expired = error instanceof SessionExpiredError;
      json(res, 503, { ok: false, session: expired ? "expired" : "unknown", message: error.message });
    }
  },
};

const routes = [
  ...createOpenAiRoutes({ config, platform, upstream, usage }),
  ...createAnthropicRoutes({ config, platform, upstream, usage }),
  health,
];

function statusRoute(path, run) {
  return {
    method: "GET", path, public: true,
    async handle({ res }) {
      const catalog = await platform.catalogStatus();
      const next = catalog.ok ? await run() : { ok: false, stage: "catalog", message: catalog.message };
      json(res, next.ok ? 200 : 503, {
        ...catalog, ...next,
        defaultModel: config.defaultModel ?? platform.defaultModel()?.code ?? null,
      });
    },
  };
}
routes.push(statusRoute("/health/auth", () => upstream.checkCredential()));
routes.push(statusRoute("/health/upstream", () => upstream.check()));

const server = createRelayServer({ config, routes });

// The Anthropic face reads the cached catalog synchronously, so warm it before listening.
let models = [];
try {
  models = await platform.catalog();
} catch (error) {
  console.warn(`[eureka-relay] 模型目录暂不可用：${error.message}`);
}

server.on("error", (error) => {
  console.error(`[eureka-relay] 监听失败：${error.message}`);
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const base = `http://${config.host}:${config.port}`;
  console.log(`[eureka-relay] listening on ${base}`);
  console.log(`[eureka-relay] local key: ${config.key}`);
  console.log(`[eureka-relay] OpenAI    base url: ${base}/v1`);
  console.log(`[eureka-relay] Anthropic base url: ${base}`);
  const preferred = config.defaultModel ?? platform.defaultModel()?.code;
  console.log(`[eureka-relay] models: ${models.map((model) => model.code + (model.code === preferred ? " (default)" : "")).join(", ")}`);
});

// The account catalog changes over time; keep the cache fresh without touching the handlers.
setInterval(() => {
  platform.catalog({ refresh: true }).catch((error) => {
    console.warn(`[eureka-relay] 模型目录刷新失败：${error.message}`);
  });
}, CATALOG_REFRESH_MS).unref();

exitWhenParentGone();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
