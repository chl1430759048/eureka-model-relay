import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const relayDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// 编译验证只在临时副本中进行，不替换或触碰正在运行的托盘。
test("托盘源码可编译并运行自检（独立端口、假中转站，不触碰线上）", { skip: process.platform !== "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-tray-build-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trayDir = join(dir, "tray");
  mkdirSync(trayDir);
  copyFileSync(join(relayDir, "console.mjs"), join(dir, "console.mjs"));
  const srcDir = join(dir, "src");
  mkdirSync(srcDir);
  for (const name of ["config.mjs", "parent-watch.mjs", "usage.mjs", "log.mjs"]) {
    copyFileSync(join(relayDir, "src", name), join(srcDir, name));
  }
  writeFileSync(join(dir, "prices.json"), "{}");
  mkdirSync(join(dir, "console"));
  writeFileSync(join(dir, "console", "index.html"), "<!doctype html><title>隔离测试</title>");
  const source = readFileSync(join(relayDir, "tray", "Tray.cs"), "utf8");
  // csc 要求 BOM 才能稳定识别中文源码。
  writeFileSync(join(trayDir, "Tray.cs"), "﻿" + source.replace(/^﻿/, ""), "utf8");
  for (const name of ["icon.ico", "app.manifest"]) copyFileSync(join(relayDir, "tray", name), join(trayDir, name));
  const output = join(dir, "EurekaRelayTray.exe");
  execFileSync(join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), [
    "/nologo", "/target:winexe", "/optimize+", "/codepage:65001", `/out:${output}`,
    "/win32icon:tray\\icon.ico", "/win32manifest:tray\\app.manifest",
    "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.Web.Extensions.dll", "tray\\Tray.cs",
  ], { cwd: dir, encoding: "utf8", timeout: 60000 });
  assert.ok(readFileSync(output).length > 10000);

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const consolePort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const relayProbe = createServer();
  await new Promise((resolve) => relayProbe.listen(0, "127.0.0.1", resolve));
  const relayPort = relayProbe.address().port;
  await new Promise((resolve) => relayProbe.close(resolve));
  writeFileSync(join(srcDir, "main.mjs"), `
    import { createServer } from "node:http";
    import { readFileSync } from "node:fs";
    createServer((req,res) => {
      res.writeHead(200, {"Content-Type":"application/json"});
      const body = req.url === "/v1/models" ? {data: []} : {ok:true,session:"ok",models:0,defaultModel:"fake"};
      res.end(JSON.stringify(body));
    }).listen(JSON.parse(readFileSync("config.json", "utf8")).port, "127.0.0.1");
  `);
  const startup = join(dir, "startup");
  mkdirSync(startup);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ port: relayPort }));
  const report = join(dir, "self-test.txt");
  const result = spawnSync(output, ["--self-test", report], {
    cwd: dir,
    env: {
      ...process.env, CONSOLE_PORT: String(consolePort), RELAY_CONSOLE_URL_FILE: join(dir, "console-url"),
      RELAY_TRAY_STARTUP: startup, RELAY_KEY: "isolated-test",
      EUREKA_ORIGIN: "https://platform.example.test", MOPASS_BASE_URL: "https://gateway.example.test/v1",
    },
    encoding: "utf8", timeout: 60000,
  });
  const text = readFileSync(report, "utf8");
  assert.equal(result.status, 0, text);
  assert.ok(!text.includes("FAIL"), text);
  assert.match(text, /PASS  启动控制台/);
  assert.match(text, /PASS  启动中转站/);
  assert.match(text, /PASS  停止中转站/);
  assert.match(text, /PASS  控制台已关闭/);
});
