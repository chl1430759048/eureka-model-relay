// EurekaRelayTray — system-tray launcher for the Eureka relay console. Shows no window.
//
// It starts the Node console server (console.mjs --no-open) hidden, then talks to the console's
// local API to start and stop the relay. Everything listens on 127.0.0.1 only.
//
// Build with tray\build.cmd (uses the C# compiler that ships with Windows).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

static class EurekaRelayTray
{
    static string root;
    static string urlFile;
    static int consolePort = 8788;
    static string startupFolder;
    static string shortcutPath;
    static Process server;
    static NotifyIcon icon;
    static Bitmap iconBitmap;
    static ToolStripMenuItem itemStart;
    static ToolStripMenuItem itemStop;
    static ToolStripMenuItem itemRestart;
    static ToolStripMenuItem itemAuto;
    static bool exiting;
    static bool consoleStarting;
    static bool consoleWasRunning;
    static int consoleFailures;
    static int consoleMisses;
    static DateTime consoleRetryAt = DateTime.MinValue;
    static string consoleBlockReason;

    sealed class ConsoleInfo
    {
        public string Url;
        public string Base;
        public string Token;
    }

    [STAThread]
    static int Main(string[] args)
    {
        root = AppDomain.CurrentDomain.BaseDirectory;
        urlFile = Environment.GetEnvironmentVariable("RELAY_CONSOLE_URL_FILE");
        if (string.IsNullOrEmpty(urlFile)) urlFile = Path.Combine(root, ".console-url");
        string portText = Environment.GetEnvironmentVariable("CONSOLE_PORT");
        int parsedPort;
        if (!string.IsNullOrEmpty(portText) && int.TryParse(portText, out parsedPort)) consolePort = parsedPort;
        startupFolder = Environment.GetEnvironmentVariable("RELAY_TRAY_STARTUP");
        if (string.IsNullOrEmpty(startupFolder)) startupFolder = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
        shortcutPath = Path.Combine(startupFolder, "尤里卡中转站.lnk");

        if (args.Length >= 2 && args[0] == "--self-test") return SelfTest(args[1]);

        bool createdNew;
        using (Mutex mutex = new Mutex(true, @"Local\EurekaRelayTray", out createdNew))
        {
            if (!createdNew) return 0;

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += (s, e) => Balloon(e.Exception.Message);

            try
            {
                StartConsoleServer();
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "尤里卡中转站");
                return 1;
            }

            icon = new NotifyIcon();
            icon.Icon = CreateTrayIcon();
            icon.ContextMenuStrip = CreateMenu();
            icon.Text = "尤里卡中转站";
            icon.Visible = true;
            icon.DoubleClick += (s, e) => OpenConsole();
            itemAuto.Checked = GetAutoStart();

            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = 2000;
            timer.Tick += (s, e) => { try { UpdateUi(); } catch { } };
            timer.Start();
            UpdateUi();

            Application.Run();
            StopConsoleServer();
            if (icon != null)
            {
                icon.Visible = false;
                icon.Dispose();
                icon = null;
            }
            return 0;
        }
    }

    static ConsoleInfo GetConsoleInfo()
    {
        try
        {
            if (!File.Exists(urlFile)) return null;
            string raw = File.ReadAllText(urlFile).Trim();
            Uri uri = new Uri(raw);
            string token = uri.Query.StartsWith("?token=") ? uri.Query.Substring(7) : "";
            if (token.Length == 0) return null;
            ConsoleInfo info = new ConsoleInfo();
            info.Url = uri.AbsoluteUri;
            info.Base = uri.Scheme + "://" + uri.Authority;
            info.Token = token;
            return info;
        }
        catch
        {
            return null;
        }
    }

    static string InvokeConsole(string path, string method, int timeoutMs)
    {
        ConsoleInfo info = GetConsoleInfo();
        if (info == null) throw new Exception("控制台没有在运行。");
        HttpWebRequest request = (HttpWebRequest)WebRequest.Create(info.Base + path);
        request.Method = method;
        request.Headers.Add("X-Console-Token", info.Token);
        request.Timeout = timeoutMs;
        if (method == "POST") request.ContentLength = 0;
        using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
        using (StreamReader reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
        {
            return reader.ReadToEnd();
        }
    }

    static bool IsConsoleAlive()
    {
        try
        {
            InvokeConsole("/api/state", "GET", 3000);
            return true;
        }
        catch
        {
            return false;
        }
    }

    static bool IsPortOpen(int port)
    {
        try
        {
            using (TcpClient client = new TcpClient())
            {
                client.Connect("127.0.0.1", port);
                return true;
            }
        }
        catch
        {
            return false;
        }
    }

    static string FindNode()
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string part in path.Split(Path.PathSeparator))
        {
            string dir = part.Trim().Trim('"');
            if (dir.Length == 0) continue;
            try
            {
                string candidate = Path.Combine(dir, "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch
            {
                // malformed PATH entry; try the next one
            }
        }
        return null;
    }

    // Starts the console server hidden unless one is already answering. Returns true when we started it.
    static bool StartConsoleServer()
    {
        if (IsConsoleAlive()) return false;
        if (IsPortOpen(consolePort))
        {
            throw new Exception(string.Format("端口 {0} 上已经有程序在运行（可能是旧版控制台）。请先关掉它，再启动托盘。", consolePort));
        }
        string node = FindNode();
        if (node == null) throw new Exception("找不到 node。请先安装 Node.js，或把它加进 PATH。");
        if (File.Exists(urlFile)) File.Delete(urlFile);

        ProcessStartInfo startInfo = new ProcessStartInfo(node, "console.mjs --no-open");
        startInfo.WorkingDirectory = root;
        startInfo.UseShellExecute = false;
        startInfo.CreateNoWindow = true;
        startInfo.WindowStyle = ProcessWindowStyle.Hidden;
        startInfo.EnvironmentVariables["RELAY_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();
        server = Process.Start(startInfo);

        for (int i = 0; i < 150; i++)
        {
            if (server.HasExited) throw new Exception(string.Format("控制台启动失败（退出码 {0}）。", server.ExitCode));
            if (IsConsoleAlive()) return true;
            Thread.Sleep(100);
        }
        throw new Exception("控制台启动超时。");
    }

    // Stops only a console server we started ourselves; the relay it owns stops with it.
    static void StopConsoleServer()
    {
        exiting = true;
        if (server == null) return;
        try
        {
            if (!server.HasExited) server.Kill();
            server.WaitForExit(3000);
        }
        catch
        {
            // already gone
        }
        try
        {
            if (File.Exists(urlFile)) File.Delete(urlFile);
        }
        catch
        {
            // best effort
        }
        server = null;
    }

    static void Balloon(string message)
    {
        if (icon == null) return;
        string text = message.Length > 240 ? message.Substring(0, 240) : message;
        icon.BalloonTipTitle = "尤里卡中转站";
        icon.BalloonTipText = text;
        icon.ShowBalloonTip(4000);
    }

    static void OpenConsole()
    {
        try
        {
            ConsoleInfo info = GetConsoleInfo();
            if (info == null)
            {
                Balloon("控制台没有在运行。");
                return;
            }
            ProcessStartInfo startInfo = new ProcessStartInfo(info.Url);
            startInfo.UseShellExecute = true;
            Process.Start(startInfo);
        }
        catch (Exception ex)
        {
            Balloon(ex.Message);
        }
    }

    static void InvokeAction(string path)
    {
        try
        {
            InvokeConsole(path, "POST", 60000);
        }
        catch (Exception ex)
        {
            Balloon(ex.Message);
        }
        try
        {
            UpdateUi();
        }
        catch
        {
            // the next tick retries
        }
    }

    static bool GetAutoStart()
    {
        return File.Exists(shortcutPath);
    }

    static void SetAutoStart(bool enable)
    {
        if (!enable)
        {
            if (File.Exists(shortcutPath)) File.Delete(shortcutPath);
            return;
        }
        Directory.CreateDirectory(startupFolder);
        string script = string.Format(
            "$s = New-Object -ComObject WScript.Shell; $l = $s.CreateShortcut('{0}'); $l.TargetPath = '{1}'; $l.WorkingDirectory = '{2}'; $l.Description = '尤里卡中转站托盘'; $l.Save()",
            shortcutPath.Replace("'", "''"),
            Application.ExecutablePath.Replace("'", "''"),
            root.Replace("'", "''"));
        ProcessStartInfo startInfo = new ProcessStartInfo("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command \"" + script + "\"");
        startInfo.UseShellExecute = false;
        startInfo.CreateNoWindow = true;
        startInfo.WindowStyle = ProcessWindowStyle.Hidden;
        Process helper = Process.Start(startInfo);
        helper.WaitForExit(15000);
    }

    static Icon CreateTrayIcon()
    {
        iconBitmap = new Bitmap(32, 32);
        using (Graphics graphics = Graphics.FromImage(iconBitmap))
        using (SolidBrush blue = new SolidBrush(Color.FromArgb(37, 99, 235)))
        using (SolidBrush white = new SolidBrush(Color.White))
        {
            graphics.SmoothingMode = SmoothingMode.AntiAlias;
            graphics.Clear(Color.Transparent);
            graphics.FillEllipse(blue, 2, 2, 28, 28);
            graphics.FillEllipse(white, 11, 11, 10, 10);
        }
        return Icon.FromHandle(iconBitmap.GetHicon());
    }

    static ContextMenuStrip CreateMenu()
    {
        ContextMenuStrip menu = new ContextMenuStrip();

        ToolStripMenuItem open = new ToolStripMenuItem("打开控制台");
        open.Font = new Font(menu.Font, FontStyle.Bold);
        menu.Items.Add(open);
        menu.Items.Add(new ToolStripSeparator());

        itemStart = new ToolStripMenuItem("启动中转站");
        itemStop = new ToolStripMenuItem("停止中转站");
        itemRestart = new ToolStripMenuItem("重启中转站");
        menu.Items.Add(itemStart);
        menu.Items.Add(itemStop);
        menu.Items.Add(itemRestart);
        menu.Items.Add(new ToolStripSeparator());

        itemAuto = new ToolStripMenuItem("开机自启");
        itemAuto.CheckOnClick = true;
        menu.Items.Add(itemAuto);
        menu.Items.Add(new ToolStripSeparator());

        ToolStripMenuItem exit = new ToolStripMenuItem("退出");
        menu.Items.Add(exit);

        open.Click += (s, e) => OpenConsole();
        itemStart.Click += (s, e) => InvokeAction("/api/start");
        itemStop.Click += (s, e) => InvokeAction("/api/stop");
        itemRestart.Click += (s, e) => InvokeAction("/api/restart");
        itemAuto.Click += (s, e) =>
        {
            try
            {
                SetAutoStart(itemAuto.Checked);
            }
            catch (Exception ex)
            {
                Balloon(ex.Message);
            }
        };
        exit.Click += (s, e) =>
        {
            StopConsoleServer();
            icon.Visible = false;
            icon.Dispose();
            icon = null;
            Application.Exit();
        };
        return menu;
    }

    static object Get(Dictionary<string, object> dict, string key)
    {
        if (dict == null) return null;
        object value;
        return dict.TryGetValue(key, out value) ? value : null;
    }

    static Dictionary<string, object> GetDict(Dictionary<string, object> dict, string key)
    {
        return Get(dict, key) as Dictionary<string, object>;
    }

    static bool ToBool(object value)
    {
        return value is bool && (bool)value;
    }

    static Dictionary<string, object> ParseState(string json)
    {
        return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(json);
    }

    // Hidden diagnostic: exercises the same methods the menu items call, without the GUI, and writes a report file.
    static int SelfTest(string reportPath)
    {
        List<string> report = new List<string>();
        bool failed = false;
        DateTime selfTestDeadline = DateTime.UtcNow.AddSeconds(45);
        Action save = () => File.WriteAllLines(reportPath, report.ToArray(), new UTF8Encoding(false));
        Action<bool, string> check = (ok, name) =>
        {
            report.Add((ok ? "PASS  " : "FAIL  ") + name);
            if (!ok) failed = true;
            save();
        };
        Func<Func<Dictionary<string, object>, bool>, int, bool> waitState = (condition, tries) =>
        {
            for (int i = 0; i < tries; i++)
            {
                if (DateTime.UtcNow >= selfTestDeadline) throw new TimeoutException("自检等待超时，已中止并清理。");
                if (condition(ParseState(InvokeConsole("/api/state", "GET", 5000)))) return true;
                Thread.Sleep(200);
            }
            return false;
        };
        Action<string> appendLogSummary = (stage) =>
        {
            try
            {
                object raw;
                if (!ParseState(InvokeConsole("/api/state", "GET", 5000)).TryGetValue("logs", out raw)) return;
                foreach (object item in (System.Collections.IEnumerable)raw) report.Add("LOG " + stage + " " + item);
            }
            catch { }
        };
        try
        {
            check(StartConsoleServer(), "启动控制台");
            consoleWasRunning = true;
            check(GetConsoleInfo() != null, "读到地址文件");
            check(waitState(s =>
            {
                Dictionary<string, object> relay = GetDict(s, "relay");
                Dictionary<string, object> health = GetDict(relay, "health");
                return ToBool(Get(relay, "running")) && health != null && ToBool(Get(health, "ok"));
            }, 50), "控制台启动后自动守护中转站");

            InvokeConsole("/api/stop", "POST", 60000);
            check(waitState(s => !ToBool(Get(GetDict(s, "relay"), "running")), 50), "停止中转站");
            Thread.Sleep(1500);
            check(waitState(s => !ToBool(Get(GetDict(s, "relay"), "running")), 5), "手动停止后守护不复活");

            InvokeConsole("/api/start", "POST", 60000);
            check(waitState(s =>
            {
                Dictionary<string, object> relay = GetDict(s, "relay");
                Dictionary<string, object> health = GetDict(relay, "health");
                return ToBool(Get(relay, "running")) && health != null && ToBool(Get(health, "ok"));
            }, 100), "启动中转站");
            if (failed) appendLogSummary("启动中转站");

            InvokeConsole("/api/stop", "POST", 60000);
            check(waitState(s => !ToBool(Get(GetDict(s, "relay"), "running")), 50), "停止中转站");

            SetAutoStart(true);
            check(GetAutoStart(), "创建开机自启快捷方式");
            SetAutoStart(false);
            check(!GetAutoStart(), "删除开机自启快捷方式");

            StopConsoleServer();
            check(!IsPortOpen(consolePort), "控制台已关闭");
            check(!File.Exists(urlFile), "地址文件已删除");
        }
        catch (Exception ex)
        {
            report.Add("FAIL  异常：" + ex.Message);
            failed = true;
            StopConsoleServer();
        }
        save();
        return failed ? 1 : 0;
    }

    static void EnsureConsoleServer()
    {
        if (exiting || consoleStarting) return;
        if (consoleBlockReason != null) return;
        if (server != null)
        {
            try { if (!server.HasExited) return; }
            catch { }
            server = null;
            consoleMisses = 0;
        }
        if (DateTime.UtcNow < consoleRetryAt) return;
        consoleStarting = true;
        try
        {
            bool running = IsConsoleAlive();
            if (running)
            {
                if (consoleWasRunning) consoleFailures = 0;
                consoleMisses = 0;
                return;
            }
            consoleMisses++;
            // 地址文件更新期间允许短暂未响应，连续三次才真正恢复控制台。
            if (consoleMisses < 3) return;
            consoleFailures++;
            consoleRetryAt = DateTime.UtcNow.AddSeconds(Math.Min(60, 2 * consoleFailures));
            if (IsPortOpen(consolePort))
            {
                // 占用端口的不一定是自己的控制台，绝不能杀掉它。
                consoleBlockReason = "8788 被其他程序占用，请关闭占用程序后重启托盘";
                Log("控制台恢复暂停：" + consoleBlockReason);
                return;
            }
            Log("控制台未响应，自动恢复（第 " + consoleFailures + " 次）");
            StartConsoleServer();
            consoleWasRunning = true;
            consoleMisses = 0;
        }
        catch (Exception ex)
        {
            Log("控制台自动恢复失败：" + ex.Message);
        }
        finally
        {
            consoleStarting = false;
        }
    }

    static void Log(string message)
    {
        try
        {
            string safe = message.Replace("\r", " ").Replace("\n", " ");
            if (safe.Length > 1000) safe = safe.Substring(0, 1000);
            Directory.CreateDirectory(Path.Combine(root, "logs"));
            File.AppendAllText(Path.Combine(root, "logs", "tray.log"),
                DateTime.UtcNow.ToString("o") + " [tray] " + safe + Environment.NewLine,
                new UTF8Encoding(false));
        }
        catch { }
    }

    static void UpdateUi()
    {
        if (icon == null) return;
        Dictionary<string, object> state = null;
        try
        {
            state = ParseState(InvokeConsole("/api/state", "GET", 3000));
        }
        catch
        {
            state = null;
        }

        string text;
        EnsureConsoleServer();
        bool startEnabled;
        bool stopEnabled;
        bool restartEnabled;
        if (state == null)
        {
            text = "尤里卡中转站：控制台未运行";
            startEnabled = false;
            stopEnabled = false;
            restartEnabled = false;
        }
        else
        {
            Dictionary<string, object> relay = GetDict(state, "relay");
            Dictionary<string, object> health = GetDict(relay, "health");
            bool running = ToBool(Get(relay, "running"));
            bool owned = ToBool(Get(relay, "owned"));
            if (!running)
            {
                text = "尤里卡中转站：已停止";
                startEnabled = true;
                stopEnabled = false;
                restartEnabled = false;
            }
            else if (health != null && ToBool(Get(health, "ok")))
            {
                text = "尤里卡中转站：运行中";
                startEnabled = false;
                stopEnabled = owned;
                restartEnabled = owned;
            }
            else
            {
                text = "尤里卡中转站：会话或目录异常";
                startEnabled = false;
                stopEnabled = owned;
                restartEnabled = owned;
            }
        }

        if (icon.Text != text) icon.Text = text;
        itemStart.Enabled = startEnabled;
        itemStop.Enabled = stopEnabled;
        itemRestart.Enabled = restartEnabled;
    }
}
