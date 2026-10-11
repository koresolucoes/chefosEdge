using System;
using System.Diagnostics;
using System.IO;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using System.Threading;

namespace ChefOSEdge
{
    internal static class LauncherTests
    {
        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                if (args.Length > 1 && args[1] == "protocol")
                {
                    TestProtocol(args[0]);
                    Console.WriteLine("launcher-tests: protocol passed");
                }
                else if (args.Length > 1 && args[1] == "session-probe")
                {
                    ProbeRuntimeSession(args[0], args[2], args[3], args[4]);
                }
                else if (args.Length > 1 && args[1] == "mutex")
                {
                    TestMutex(args[0], args[2]);
                    Console.WriteLine("launcher-tests: mutex passed");
                }
                else if (args.Length > 1 && args[1] == "ui-view")
                {
                    TestUiView(args[0]);
                    Console.WriteLine("launcher-tests: ui-view passed");
                }
                else if (args.Length > 1 && args[1] == "ui")
                {
                    TestRealDesktopUi(args[0], args[2]);
                    Console.WriteLine("launcher-tests: desktop-ui passed");
                }
                else
                {
                    TestProcessConfiguration(args[0]);
                    Console.WriteLine("launcher-tests: process-config passed");
                }
                return 0;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error.Message);
                return 1;
            }
        }

        private static void Check(bool condition, string message)
        {
            if (!condition) throw new Exception(message);
        }

        private static void ProbeRuntimeSession(string stage, string data, string mode, string control)
        {
            // Logic/supervision probe only: real Node, controlled protocol, no Core/Portal/PG.
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false)) { AutoFlush = true });
            System.Collections.Generic.List<string> events = new System.Collections.Generic.List<string>();
            System.Collections.Generic.List<string> errors = new System.Collections.Generic.List<string>();
            object observed = new object();
            int completedCode = -1, completedCount = 0, childExitCode = -1;
            LauncherOptions options = LauncherOptions.Parse(new string[] { "--data-dir=" + data, "--database=chefos_edge_test_launcher" });
            options.Smoke = mode == "smoke";
            using (ManualResetEvent callbackDone = new ManualResetEvent(false))
            using (RuntimeSession session = new RuntimeSession(new RuntimeLayout(stage), options))
            {
                session.RuntimeChanged += delegate(RuntimeEvent value)
                {
                    lock (observed) { events.Add(value.ToJson()); }
                    if (control == "stop-on-ready" && value.Status == "ready") session.RequestStop();
                };
                session.Error += delegate(string code) { lock (observed) { errors.Add(code); } };
                session.Completed += delegate(int code)
                {
                    lock (observed) { completedCode = code; completedCount++; }
                    callbackDone.Set();
                };
                if (control == "cancel-before-start") session.RequestStop();
                session.Start();
                if (session.ChildId != 0)
                {
                    using (Process owned = Process.GetProcessById(session.ChildId))
                    {
                        // Keep a real OS process handle before letting the probe emit/exit.
                        IntPtr handle = owned.Handle;
                        if (control == "stop-after-start") session.RequestStop();
                        File.WriteAllText(Path.Combine(stage, "probe-go"), "go");
                        if (!session.WaitForExit(10000)) session.RequestStop();
                        Check(session.WaitForExit(5000), "controlled Node probe must exit after stop/EOF");
                        owned.WaitForExit();
                        childExitCode = owned.ExitCode;
                    }
                }
                Check(session.WaitForExit(1000) && callbackDone.WaitOne(1000), "session and completion callback must finish");
                Check(!session.IsRunning, "session stops only after its owned child exits");
                lock (observed)
                {
                    Console.WriteLine(new JavaScriptSerializer().Serialize(new {
                        scope = "launcher-protocol-supervision-only", childStarted = session.ChildId != 0,
                        childExitCode = childExitCode, exitCode = session.ExitCode, completedCode = completedCode,
                        completedCount = completedCount, events = events.ToArray(), errors = errors.ToArray()
                    }));
                }
            }
        }

        private static void TestUiView(string root)
        {
            // Native view-only evidence: no server substitute and no child is started.
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            LauncherOptions options = LauncherOptions.Parse(new string[0]);
            using (RuntimeSession session = new RuntimeSession(new RuntimeLayout(root), options))
            using (LauncherForm form = new LauncherForm(new RuntimeLayout(root), options, session))
            {
                Check(form.Text == "ChefOS Edge" && form.Icon != null, "native shell uses the official name and embedded icon");
                Check(form.StatusText == "Inicializando" && !form.PortalEnabled && form.PortalButtonCount == 4, "initial controls reflect startup, not invented domain UI");
                form.Show();
                Application.DoEvents();
                string ready = new JavaScriptSerializer().Serialize(new { status = "ready", classification = "SYNTHETIC_LOCAL_PILOT", config = new { operationalUrl = "https://localhost:4313" }, dataDir = options.DataDir });
                form.ApplyRuntimeEvent(SafeProtocol.Parse(ready, options));
                Check(form.StatusText == "Pronto" && form.PortalEnabled, "validated event enables browser controls");
                Check(form.PortalUrl("/my-rh") == "https://localhost:4313/my-rh", "Ponto is a real Portal route");
                form.WindowState = FormWindowState.Minimized;
                Check(!form.Visible && form.TrayVisible, "native minimize uses the tray");
                form.RestoreFromTray();
                Check(form.Visible && !form.TrayVisible && form.WindowState == FormWindowState.Normal, "tray restores the view: visible=" + form.Visible + ", tray=" + form.TrayVisible + ", state=" + form.WindowState + ", size=" + form.Size + ", restore=" + form.RestoreBounds);
                Check(form.ClientSize.Width >= 600 && form.ClientSize.Height >= 400, "restoring the tray must restore the full client area");
                using (System.Drawing.Bitmap image = new System.Drawing.Bitmap(form.Width, form.Height))
                {
                    form.DrawToBitmap(image, new System.Drawing.Rectangle(0, 0, form.Width, form.Height));
                    image.Save(Path.Combine(root, "test-results", "windows-launcher", "launcher-ui.png"), System.Drawing.Imaging.ImageFormat.Png);
                }
                form.ShowFailure("must-not-appear-in-ui");
                Check(form.StatusText == "Erro" && !form.PortalEnabled && !form.DetailText.Contains("must-not-appear"), "UI shows safe codes, never raw process output");
                form.Close();
                Check(session.ChildId == 0, "view tests do not start a fake or real backend");
            }
            using (RuntimeSession cancelled = new RuntimeSession(new RuntimeLayout(Path.Combine(root, "test-results", "no-such-runtime")), options))
            {
                cancelled.RequestStop(); cancelled.Start();
                Check(cancelled.WaitForExit(1000) && cancelled.ExitCode == 0 && cancelled.ChildId == 0, "closing before startup never creates a child");
            }
        }

        private static void TestRealDesktopUi(string stage, string data)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            LauncherOptions options = LauncherOptions.Parse(new string[] { "--data-dir=" + data, "--db-port=55471", "--port-base=4620", "--database=chefos_edge_test_launcher_ui" });
            bool ready = false, stopped = false;
            string failure = null;
            using (RuntimeSession session = new RuntimeSession(new RuntimeLayout(stage), options))
            using (LauncherForm form = new LauncherForm(new RuntimeLayout(stage), options, session))
            using (System.Windows.Forms.Timer deadline = new System.Windows.Forms.Timer())
            {
                Check(form.Text == "ChefOS Edge" && form.Icon != null, "native shell uses the official name and embedded icon");
                Check(form.StatusText == "Inicializando" && !form.PortalEnabled, "Portal buttons stay disabled during startup");
                Check(form.PortalButtonCount == 4, "launcher has PDV, KDS, Caixa and Ponto controls, not cloned domain UI");
                session.RuntimeChanged += delegate(RuntimeEvent value)
                {
                    if (value.Status == "stopped") stopped = true;
                    if (value.Status != "ready") return;
                    ready = true;
                    form.BeginInvoke(new Action(delegate
                    {
                        try
                        {
                            Check(form.StatusText == "Pronto" && form.PortalEnabled, "real readiness enables domain links");
                            Check(form.PortalUrl("/pos") == "https://localhost:4623/pos", "PDV opens only the validated local Portal");
                            form.WindowState = FormWindowState.Minimized;
                            Check(!form.Visible && form.TrayVisible, "minimizing hides the window in the tray");
                            form.RestoreFromTray();
                            Check(form.Visible && form.WindowState == FormWindowState.Normal, "tray restores the native window");
                            form.Close();
                            Check(form.IsStopping && !form.PortalEnabled, "closing requests shutdown rather than hiding the runtime");
                            Check(!form.IsDisposed, "window stays alive while the owned Node drains");
                        }
                        catch (Exception error) { failure = error.Message; session.RequestStop(); form.Close(); }
                    }));
                };
                deadline.Interval = 150000;
                deadline.Tick += delegate { failure = "real desktop lifecycle timed out"; session.RequestStop(); form.Close(); };
                Program.StartOnShown(form, session);
                deadline.Start();
                Application.Run(form);
                deadline.Stop();
                Check(failure == null, failure ?? "desktop assertion");
                Check(ready && stopped && session.ExitCode == 0 && !session.IsRunning, "stop stdin is acknowledged before WinForms exits");
                try { using (Process ended = Process.GetProcessById(session.ChildId)) Check(ended.HasExited, "owned Node has really exited"); }
                catch (ArgumentException) { /* Windows has already released the exited PID. */ }
            }
        }

        private static void TestMutex(string root, string executable)
        {
            string data = Path.Combine(root, "test-results", "windows-launcher", "mutex-data");
            string name = SingleInstance.NameFor(data);
            Check(name.StartsWith("Local\\ChefOSEdge_", StringComparison.Ordinal), "mutex is session-local, never global");
            Check(name.Contains(System.Security.Principal.WindowsIdentity.GetCurrent().User.Value), "mutex belongs to the current Windows user");
            Check(name == SingleInstance.NameFor(data.ToUpperInvariant() + "\\"), "same Windows directory has a single mutex");
            Check(name != SingleInstance.NameFor(data + "-other"), "different data directories are independent");
            using (SingleInstance lease = SingleInstance.TryAcquire(data))
            {
                Check(lease != null, "first launcher acquires the lease");
                ProcessStartInfo info = new ProcessStartInfo(executable, ProcessSettings.Quote("--smoke") + " " + ProcessSettings.Quote("--data-dir=" + data));
                info.UseShellExecute = false; info.CreateNoWindow = true;
                info.RedirectStandardOutput = true; info.RedirectStandardError = true;
                using (Process duplicate = Process.Start(info))
                {
                    string output = duplicate.StandardOutput.ReadToEnd();
                    string errors = duplicate.StandardError.ReadToEnd();
                    Check(duplicate.WaitForExit(10000) && duplicate.ExitCode == 4, "duplicate exits before starting another Node");
                    Check(output.Length == 0 && errors.Trim() == "EDGE_INSTANCE_RUNNING", "duplicate warning exposes no private data");
                }
            }
            using (SingleInstance again = SingleInstance.TryAcquire(data)) Check(again != null, "closing releases the lease");
            Check(!Directory.Exists(data), "locking alone creates no data");
        }

        private static void TestProtocol(string root)
        {
            LauncherOptions options = LauncherOptions.Parse(new string[] { "--data-dir=" + Path.Combine(root, "test-results", "protocol-data") });
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            string ready = serializer.Serialize(new { status = "ready", classification = "SYNTHETIC_LOCAL_PILOT", config = new { operationalUrl = "https://localhost:4313", privateValue = "must-not-appear" }, dataDir = options.DataDir, operator_token = "must-not-appear" });
            RuntimeEvent parsed = SafeProtocol.Parse(ready, options);
            Check(parsed.Status == "ready" && parsed.OperationalUrl == "https://localhost:4313", "only validated readiness enables the Portal");
            Check(!parsed.ToJson().Contains("must-not-appear") && !parsed.ToJson().Contains("operator_token"), "protocol output is projected, never echoed raw");
            Check(SafeProtocol.Parse("raw must-not-appear", options) == null, "non-JSON output is not displayed");
            Check(SafeProtocol.Parse("{\"status\":\"unexpected\",\"secret\":\"must-not-appear\"}", options) == null, "unknown events are discarded");
            Check(SafeProtocol.Parse("{\"status\":\"stopped\",\"secret\":\"must-not-appear\"}", options).ToJson() == "{\"status\":\"stopped\"}", "stopped contains no extra fields");
            Check(SafeProtocol.ErrorCode("EDGE_START_FAILED") == "EDGE_START_FAILED", "safe error codes remain usable");
            Check(SafeProtocol.ErrorCode("Error: must-not-appear") == "EDGE_START_FAILED", "free-form stderr is not exposed");
            string[] forbidden = new string[] { "http://localhost:4313", "https://127.0.0.1:4313", "https://example.com:4313", "https://localhost:4314", "https://localhost:4313.evil.test", "https://user@localhost:4313", "https://localhost:4313/pos?token=value", "https://localhost:4313#value", "file:///C:/Windows", "https://localhost" };
            foreach (string url in forbidden)
            {
                bool rejected = false;
                try { PortalAddress.FromReady(url, options); }
                catch (ArgumentException) { rejected = true; }
                Check(rejected, "untrusted browser destination must be rejected");
            }
            string baseUrl = PortalAddress.FromReady("https://localhost:4313/", options);
            Check(PortalAddress.ForRoute(baseUrl, "/pos") == "https://localhost:4313/pos", "PDV uses the real Portal route");
            Check(PortalAddress.ForRoute(baseUrl, "/kds") == "https://localhost:4313/kds", "KDS uses the real Portal route");
            Check(PortalAddress.ForRoute(baseUrl, "/cashier") == "https://localhost:4313/cashier", "Caixa uses the real Portal route");
            Check(PortalAddress.ForRoute(baseUrl, "/my-rh") == "https://localhost:4313/my-rh", "Ponto uses the real Portal route");
            bool blockedRoute = false;
            try { PortalAddress.ForRoute(baseUrl, "//evil.test"); }
            catch (ArgumentException) { blockedRoute = true; }
            Check(blockedRoute, "only domain route allowlist may open the browser");
        }

        private static void TestProcessConfiguration(string root)
        {
            LauncherOptions defaults = LauncherOptions.Parse(new string[0]);
            Check(defaults.DataDir == Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ChefOS Edge", "Data"), "default data must be outside the installation");
            foreach (string database in new string[] { "chefos_edge_pilot", "chefos_edge_pilot_local", "chefos_edge_test", "chefos_edge_test_launcher" })
                Check(LauncherOptions.Parse(new string[] { "--database=" + database }).Database == database, "backend pilot/test names remain valid");
            foreach (string database in new string[] { "chefos_edge_launcher", "chefos_edge_prod", "postgres" })
            {
                bool rejected = false;
                try { LauncherOptions.Parse(new string[] { "--database=" + database }); }
                catch (ArgumentException) { rejected = true; }
                Check(rejected, "non-pilot/test database names are rejected before startup");
            }
            LauncherOptions options = LauncherOptions.Parse(new string[] { "--smoke", "--data-dir=" + Path.Combine(root, "test-results", "Dados com espaço & ação"), "--db-port=55470", "--port-base=4610", "--database=chefos_edge_test_launcher" });
            Environment.SetEnvironmentVariable("NODE_OPTIONS", "--inspect=127.0.0.1:0");
            Environment.SetEnvironmentVariable("NODE_TLS_REJECT_UNAUTHORIZED", "0");
            RuntimeLayout layout = new RuntimeLayout(root);
            ProcessStartInfo info = ProcessSettings.Create(layout, options);
            Check(info.FileName == Path.Combine(root, ".runtime", "node", "node.exe"), "bundled absolute Node path");
            Check(info.WorkingDirectory == root, "installation working directory");
            Check(!info.UseShellExecute && info.CreateNoWindow, "Node must not open a terminal");
            Check(info.RedirectStandardInput && info.RedirectStandardOutput && info.RedirectStandardError, "owned child has redirected protocol pipes");
            Check(info.EnvironmentVariables["PATH"] == layout.OpenSslDirectory + ";" + Environment.SystemDirectory, "child PATH must contain only bundled OpenSSL and System32");
            Check(info.EnvironmentVariables["NODE_OPTIONS"] == null && info.EnvironmentVariables["NODE_TLS_REJECT_UNAUTHORIZED"] == null, "inherited Node overrides must be removed");
            Check(info.Arguments.Contains("--smoke") && !info.Arguments.Contains("--desktop"), "headless uses only smoke mode");
            options.Smoke = false;
            Check(ProcessSettings.Create(layout, options).Arguments.Contains("--desktop"), "GUI uses desktop protocol");

            // Exercise Windows quoting against the real bundled Node, not a stand-in server.
            string[] expected = new string[] { "--data-dir=" + options.DataDir, "ends-in-slash\\", "contains \"quote\"", "", "--database=chefos_edge_test_launcher" };
            ProcessStartInfo quoteProbe = new ProcessStartInfo(layout.NodePath);
            quoteProbe.UseShellExecute = false; quoteProbe.CreateNoWindow = true;
            quoteProbe.RedirectStandardOutput = true; quoteProbe.RedirectStandardError = true;
            quoteProbe.StandardOutputEncoding = System.Text.Encoding.UTF8;
            quoteProbe.StandardErrorEncoding = System.Text.Encoding.UTF8;
            quoteProbe.Arguments = ProcessSettings.Quote("--eval") + " " + ProcessSettings.Quote("process.stdout.write(JSON.stringify(process.argv.slice(1)))") + " " + ProcessSettings.Quote("--");
            foreach (string value in expected) quoteProbe.Arguments += " " + ProcessSettings.Quote(value);
            quoteProbe.EnvironmentVariables.Remove("NODE_OPTIONS");
            quoteProbe.EnvironmentVariables.Remove("NODE_TLS_REJECT_UNAUTHORIZED");
            using (Process child = Process.Start(quoteProbe))
            {
                string output = child.StandardOutput.ReadToEnd();
                string errors = child.StandardError.ReadToEnd();
                Check(child.WaitForExit(10000) && child.ExitCode == 0 && errors.Length == 0, "real Node quoting probe succeeds");
                string[] actual = new JavaScriptSerializer().Deserialize<string[]>(output);
                Check(actual.Length == expected.Length, "quoting argument count");
                for (int index = 0; index < actual.Length; index++) Check(actual[index] == expected[index], "Windows argument quoting preserves values");
            }
        }
    }
}
