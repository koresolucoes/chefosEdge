using System;
using System.Collections.Generic;
using System.Globalization;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Threading;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Security.Cryptography;
using System.Drawing;
using System.Windows.Forms;

namespace ChefOSEdge
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length == 1 && (args[0] == "--help" || args[0] == "-h"))
            {
                UseUtf8Output();
                Console.WriteLine("ChefOS Edge — launcher nativo Windows");
                Console.WriteLine("--smoke: verificar o runtime local sem abrir a janela.");
                Console.WriteLine("--data-dir=CAMINHO --db-port=55432 --port-base=4310 --database=chefos_edge_pilot");
                return 0;
            }
            LauncherOptions options;
            try { options = LauncherOptions.Parse(args); }
            catch (ArgumentException)
            {
                Console.Error.WriteLine("EDGE_ARGUMENTS_INVALID");
                return 2;
            }
            try
            {
                using (SingleInstance lease = SingleInstance.TryAcquire(options.DataDir))
                {
                    if (lease == null)
                    {
                        Console.Error.WriteLine("EDGE_INSTANCE_RUNNING");
                        if (!options.Smoke) MessageBox.Show("ChefOS Edge já está aberto para esta pasta de dados.\nUse a janela ou o ícone na bandeja da instância em execução.", "ChefOS Edge", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        return 4;
                    }
                    RuntimeLayout layout = new RuntimeLayout(AppDomain.CurrentDomain.BaseDirectory);
                    if (!layout.IsPresent())
                    {
                        Console.Error.WriteLine("EDGE_RUNTIME_MISSING");
                        if (!options.Smoke) MessageBox.Show("O runtime local está incompleto. Reinstale o pacote ChefOS Edge.\nCódigo: EDGE_RUNTIME_MISSING.", "ChefOS Edge", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        return 3;
                    }
                    if (options.Smoke)
                    {
                        UseUtf8Output();
                        using (RuntimeSession session = new RuntimeSession(layout, options))
                        {
                            session.RuntimeChanged += delegate(RuntimeEvent value) { Console.WriteLine(value.ToJson()); };
                            session.Error += delegate(string code) { Console.Error.WriteLine(code); };
                            session.Start();
                            session.WaitForExit(Timeout.Infinite);
                            return session.ExitCode;
                        }
                    }
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    using (RuntimeSession session = new RuntimeSession(layout, options))
                    using (LauncherForm form = new LauncherForm(layout, options, session))
                    {
                        StartOnShown(form, session);
                        Application.Run(form);
                        return session.ExitCode < 0 ? 0 : session.ExitCode;
                    }
                }
            }
            catch (Exception)
            {
                Console.Error.WriteLine("EDGE_START_FAILED");
                if (!options.Smoke) MessageBox.Show("Não foi possível iniciar ChefOS Edge.\nCódigo: EDGE_START_FAILED.", "ChefOS Edge", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }

        private static void UseUtf8Output()
        {
            // Set a UTF-8 pipe writer, not a console code page (GUI executables need no console).
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
        }

        internal static void StartOnShown(LauncherForm form, RuntimeSession session)
        {
            bool startAttempted = false;
            form.Shown += delegate
            {
                if (startAttempted) return;
                startAttempted = true;
                // Process.Start is brief; all database/HTTPS work runs in the owned child.
                try { session.Start(); }
                catch (Exception) { form.ShowFailure("EDGE_START_FAILED"); }
            };
        }
    }

    // Control/status shell only. Every business workflow remains in the real Portal.
    internal sealed class LauncherForm : Form
    {
        private static readonly Color Orange = Color.FromArgb(255, 107, 0);
        private static readonly Color Surface = Color.FromArgb(28, 28, 28);
        private static readonly Color Muted = Color.FromArgb(173, 173, 173);
        private readonly LauncherOptions options;
        private readonly RuntimeSession session;
        private readonly Label status = new Label();
        private readonly Label detail = new Label();
        private readonly ProgressBar progress = new ProgressBar();
        private readonly List<Button> portalButtons = new List<Button>();
        private readonly Button closeButton;
        private readonly NotifyIcon tray;
        private readonly ContextMenuStrip trayMenu;
        private readonly Action<RuntimeEvent> runtimeHandler;
        private readonly Action<string> errorHandler;
        private readonly Action<int> completedHandler;
        private string operationalUrl;
        private string lastError;
        private bool stoppedSeen;
        private bool runtimeFinished;
        private bool stopping;
        private bool allowClose;
        private Rectangle normalBounds;
        internal string StatusText { get { return status.Text; } }
        internal string DetailText { get { return detail.Text; } }
        internal bool PortalEnabled { get { return portalButtons.Count == 4 && portalButtons.TrueForAll(delegate(Button button) { return button.Enabled; }); } }
        internal int PortalButtonCount { get { return portalButtons.Count; } }
        internal bool TrayVisible { get { return tray.Visible; } }
        internal bool IsStopping { get { return stopping; } }

        internal LauncherForm(RuntimeLayout layout, LauncherOptions launcherOptions, RuntimeSession runtimeSession)
        {
            options = launcherOptions; session = runtimeSession;
            Text = "ChefOS Edge";
            Font = new Font("Segoe UI", 10F);
            BackColor = Color.FromArgb(16, 16, 16); ForeColor = Color.WhiteSmoke;
            ClientSize = new Size(680, 560); MinimumSize = new Size(680, 560);
            StartPosition = FormStartPosition.CenterScreen; AutoScaleMode = AutoScaleMode.Font;
            MaximizeBox = false;
            string iconSource = Path.Combine(layout.BaseDirectory, "ChefOSEdge.exe");
            try { Icon = Icon.ExtractAssociatedIcon(File.Exists(iconSource) ? iconSource : Application.ExecutablePath); }
            catch (Exception) { Icon = SystemIcons.Application; }
            if (Icon == null) Icon = SystemIcons.Application;

            TableLayoutPanel shell = new TableLayoutPanel();
            shell.Dock = DockStyle.Fill; shell.Padding = new Padding(24); shell.ColumnCount = 1; shell.RowCount = 5;
            shell.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 92));
            shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 128));
            shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 136));
            shell.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 52));
            Controls.Add(shell);

            Panel header = new Panel { Dock = DockStyle.Fill, Margin = new Padding(0) };
            PictureBox symbol = new PictureBox { Location = new Point(0, 10), Size = new Size(52, 52), SizeMode = PictureBoxSizeMode.Zoom, Image = Icon.ToBitmap() };
            header.Controls.Add(symbol);
            header.Controls.Add(new Label { Text = "ChefOS Edge", AutoSize = true, Location = new Point(68, 4), Font = new Font(Font.FontFamily, 25F, FontStyle.Bold) });
            header.Controls.Add(new Label { Text = "Runtime local • Controle da operação", AutoSize = true, Location = new Point(70, 54), ForeColor = Muted });
            shell.Controls.Add(header, 0, 0);

            TableLayoutPanel card = new TableLayoutPanel { Dock = DockStyle.Fill, BackColor = Surface, Padding = new Padding(18, 12, 18, 12), Margin = new Padding(0, 0, 0, 14), ColumnCount = 1, RowCount = 3 };
            card.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            card.RowStyles.Add(new RowStyle(SizeType.Absolute, 32));
            card.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            card.RowStyles.Add(new RowStyle(SizeType.Absolute, 4));
            status.Text = "Inicializando"; status.ForeColor = Orange; status.Font = new Font(Font.FontFamily, 17F, FontStyle.Bold);
            status.Dock = DockStyle.Fill; status.Margin = new Padding(0);
            detail.Text = "Preparando os serviços e o HTTPS local. Aguarde."; detail.ForeColor = Muted; detail.Dock = DockStyle.Fill; detail.Margin = new Padding(0, 4, 0, 2);
            progress.Dock = DockStyle.Fill; progress.Style = ProgressBarStyle.Marquee; progress.MarqueeAnimationSpeed = 25; progress.Margin = new Padding(0);
            card.Controls.Add(status, 0, 0); card.Controls.Add(detail, 0, 1); card.Controls.Add(progress, 0, 2);
            shell.Controls.Add(card, 0, 1);

            TableLayoutPanel actions = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 2, Margin = new Padding(0) };
            actions.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50)); actions.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
            actions.RowStyles.Add(new RowStyle(SizeType.Percent, 50)); actions.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
            string[] names = new string[] { "PDV", "KDS", "Caixa", "Ponto" };
            string[] routes = new string[] { "/pos", "/kds", "/cashier", "/my-rh" };
            for (int index = 0; index < names.Length; index++)
            {
                Button button = MakeButton(names[index], false);
                button.AccessibleName = names[index]; button.Tag = routes[index]; button.Enabled = false;
                button.Margin = new Padding(index % 2 == 0 ? 0 : 7, 0, index % 2 == 0 ? 7 : 0, 12);
                button.Click += delegate(object sender, EventArgs args) { OpenPortal((string)((Button)sender).Tag); };
                portalButtons.Add(button); actions.Controls.Add(button, index % 2, index / 2);
            }
            shell.Controls.Add(actions, 0, 2);
            shell.Controls.Add(new Label { Text = "Operação no Portal oficial • HTTPS somente neste computador.\nCertificado de desenvolvimento: o navegador pode exibir um aviso.", ForeColor = Muted, Dock = DockStyle.Fill, Margin = new Padding(0, 12, 0, 0) }, 0, 3);

            TableLayoutPanel bottom = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 1, Margin = new Padding(0) };
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100)); bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 146));
            Button minimize = MakeButton("Minimizar para a bandeja", false); minimize.Margin = new Padding(0, 0, 14, 0);
            minimize.Click += delegate { MinimizeToTray(); };
            closeButton = MakeButton("Encerrar", true); closeButton.Margin = new Padding(0);
            closeButton.Click += delegate { Close(); };
            bottom.Controls.Add(minimize, 0, 0); bottom.Controls.Add(closeButton, 1, 0); shell.Controls.Add(bottom, 0, 4);

            trayMenu = new ContextMenuStrip();
            trayMenu.Items.Add("Abrir ChefOS Edge", null, delegate { RestoreFromTray(); });
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add("Encerrar", null, delegate { RestoreFromTray(); Close(); });
            tray = new NotifyIcon { Icon = Icon, Text = "ChefOS Edge • Inicializando", ContextMenuStrip = trayMenu, Visible = false };
            tray.DoubleClick += delegate { RestoreFromTray(); };
            normalBounds = Bounds;
            Shown += delegate { if (WindowState == FormWindowState.Normal) normalBounds = Bounds; };
            Resize += delegate
            {
                if (WindowState == FormWindowState.Normal && Visible && !tray.Visible) normalBounds = Bounds;
                if (WindowState == FormWindowState.Minimized && !stopping && !tray.Visible) MinimizeToTray();
            };
            runtimeHandler = delegate(RuntimeEvent value) { Post(delegate { ApplyRuntimeEvent(value); }); };
            errorHandler = delegate(string code) { Post(delegate { ShowFailure(code); }); };
            completedHandler = delegate(int code) { Post(delegate { RuntimeCompleted(code); }); };
            session.RuntimeChanged += runtimeHandler; session.Error += errorHandler; session.Completed += completedHandler;
        }

        private Button MakeButton(string text, bool primary)
        {
            Button button = new Button { Text = text, Dock = DockStyle.Fill, FlatStyle = FlatStyle.Flat, Cursor = Cursors.Hand,
                BackColor = primary ? Orange : Surface, ForeColor = primary ? Color.Black : Color.WhiteSmoke, Font = new Font(Font.FontFamily, 10.5F, FontStyle.Bold), UseVisualStyleBackColor = false };
            button.FlatAppearance.BorderSize = 1; button.FlatAppearance.BorderColor = primary ? Orange : Color.FromArgb(68, 68, 68);
            button.FlatAppearance.MouseOverBackColor = primary ? Color.FromArgb(255, 136, 44) : Color.FromArgb(42, 42, 42);
            return button;
        }

        private void Post(Action action)
        {
            if (IsDisposed || !IsHandleCreated) return;
            try { BeginInvoke(action); }
            catch (InvalidOperationException) { }
        }

        private void EnablePortal(bool enabled) { foreach (Button button in portalButtons) button.Enabled = enabled; }

        internal void ApplyRuntimeEvent(RuntimeEvent value)
        {
            if (value == null || IsDisposed) return;
            if (value.Status == "ready" && !stopping && !runtimeFinished && lastError == null)
            {
                operationalUrl = PortalAddress.FromReady(value.OperationalUrl, options);
                status.Text = "Pronto"; status.ForeColor = Orange; progress.Visible = false;
                detail.Text = "Serviços locais prontos. Escolha uma área para abrir no navegador.";
                EnablePortal(true); tray.Text = "ChefOS Edge • Pronto";
            }
            else if (value.Status == "stopped")
            {
                stoppedSeen = true; EnablePortal(false);
                if (!stopping) { status.Text = "Encerrado"; detail.Text = "Os serviços locais foram encerrados."; progress.Visible = false; }
            }
        }

        internal string PortalUrl(string route)
        {
            if (!PortalEnabled || operationalUrl == null) throw new InvalidOperationException();
            return PortalAddress.ForRoute(PortalAddress.FromReady(operationalUrl, options), route);
        }

        private void OpenPortal(string route)
        {
            try { Process.Start(new ProcessStartInfo(PortalUrl(route)) { UseShellExecute = true }); }
            catch (Exception) { detail.Text = "Não foi possível abrir o navegador. Código: EDGE_BROWSER_FAILED."; }
        }

        internal void ShowFailure(string code)
        {
            lastError = SafeProtocol.ErrorCode(code); EnablePortal(false); progress.Visible = false;
            if (stopping) { detail.Text = "Aguardando o encerramento dos serviços locais. Código: " + lastError + "."; return; }
            status.Text = "Erro"; status.ForeColor = Color.FromArgb(255, 155, 125);
            detail.Text = "Não foi possível manter os serviços locais.\nCódigo: " + lastError + ".";
            tray.Text = "ChefOS Edge • Erro";
        }

        private void RuntimeCompleted(int code)
        {
            runtimeFinished = true; EnablePortal(false);
            if (stopping) { allowClose = true; Close(); return; }
            if (code != 0 || !stoppedSeen) ShowFailure(lastError ?? "EDGE_RUNTIME_EXITED");
            else { status.Text = "Encerrado"; detail.Text = "Os serviços locais foram encerrados. Você pode fechar esta janela."; progress.Visible = false; }
        }

        private void MinimizeToTray()
        {
            if (stopping) return;
            Rectangle restore = WindowState == FormWindowState.Minimized ? RestoreBounds : Bounds;
            if (restore.Width >= MinimumSize.Width && restore.Height >= MinimumSize.Height) normalBounds = restore;
            tray.Visible = true; Hide();
        }

        internal void RestoreFromTray()
        {
            if (IsDisposed) return;
            // Hide already removes the taskbar entry. Keep the HWND and its placement.
            Rectangle restore = normalBounds;
            Show(); WindowState = FormWindowState.Normal; Bounds = restore;
            Activate(); tray.Visible = false;
        }

        protected override void OnFormClosing(FormClosingEventArgs args)
        {
            if (allowClose || !session.IsRunning)
            {
                allowClose = true; session.RequestStop(); tray.Visible = false;
                base.OnFormClosing(args); return;
            }
            args.Cancel = true;
            if (!stopping)
            {
                stopping = true; EnablePortal(false); closeButton.Enabled = false;
                status.Text = "Encerrando"; status.ForeColor = Orange; progress.Visible = true;
                detail.Text = "Encerrando os serviços com segurança. Os dados serão preservados.";
                session.RequestStop();
            }
            base.OnFormClosing(args);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                session.RuntimeChanged -= runtimeHandler; session.Error -= errorHandler; session.Completed -= completedHandler;
                if (tray != null) tray.Dispose(); if (trayMenu != null) trayMenu.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class SingleInstance : IDisposable
    {
        private readonly Mutex mutex;
        private SingleInstance(Mutex value) { mutex = value; }

        internal static string NameFor(string dataDir)
        {
            string canonical = Path.GetFullPath(dataDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToUpperInvariant();
            byte[] hash;
            using (SHA256 algorithm = SHA256.Create()) { hash = algorithm.ComputeHash(Encoding.UTF8.GetBytes(canonical)); }
            string fingerprint = BitConverter.ToString(hash).Replace("-", "");
            return "Local\\ChefOSEdge_" + WindowsIdentity.GetCurrent().User.Value + "_" + fingerprint;
        }

        internal static SingleInstance TryAcquire(string dataDir)
        {
            MutexSecurity security = new MutexSecurity();
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(new MutexAccessRule(WindowsIdentity.GetCurrent().User, MutexRights.FullControl, AccessControlType.Allow));
            bool created;
            Mutex value = new Mutex(false, NameFor(dataDir), out created, security);
            bool owned;
            try { owned = value.WaitOne(0); }
            catch (AbandonedMutexException) { owned = true; }
            if (!owned) { value.Dispose(); return null; }
            return new SingleInstance(value);
        }

        public void Dispose() { mutex.ReleaseMutex(); mutex.Dispose(); }
    }

    internal sealed class RuntimeSession : IDisposable
    {
        private enum ProtocolStage { Starting, Ready, SmokePassed, Stopped }
        private readonly RuntimeLayout layout;
        private readonly LauncherOptions options;
        private readonly object gate = new object();
        private readonly ManualResetEvent completed = new ManualResetEvent(false);
        private Process child;
        private bool started;
        private bool running;
        private bool stopRequested;
        private string failureCode;
        private ProtocolStage protocolStage;
        private int exitCode = -1;
        internal event Action<RuntimeEvent> RuntimeChanged;
        internal event Action<string> Error;
        internal event Action<int> Completed;
        internal int ExitCode { get { lock (gate) { return exitCode; } } }
        internal bool IsRunning { get { lock (gate) { return running; } } }
        internal int ChildId { get { lock (gate) { return child == null ? 0 : child.Id; } } }

        internal RuntimeSession(RuntimeLayout runtimeLayout, LauncherOptions launcherOptions)
        {
            layout = runtimeLayout;
            options = launcherOptions;
        }

        internal void Start()
        {
            lock (gate)
            {
                if (started) throw new InvalidOperationException();
                started = true;
                if (stopRequested) { Complete(0); return; }
                child = new Process();
                child.StartInfo = ProcessSettings.Create(layout, options);
                child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs args) { ReceiveOutput(args.Data); };
                child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs args)
                {
                    if (args.Data != null && SafeProtocol.ErrorCode(args.Data) == args.Data) ReportError(args.Data);
                };
                try
                {
                    if (!child.Start()) throw new InvalidOperationException();
                    running = true;
                    child.BeginOutputReadLine();
                    child.BeginErrorReadLine();
                }
                catch { Complete(1); throw; }
                ThreadPool.QueueUserWorkItem(delegate
                {
                    child.WaitForExit(); // Also drains the asynchronous stdout/stderr readers.
                    Complete(child.ExitCode);
                });
            }
        }

        private void ReceiveOutput(string line)
        {
            RuntimeEvent value;
            try
            {
                value = SafeProtocol.Parse(line, options);
                if (value == null) return; // Raw/unknown log output is deliberately not a protocol event.
                lock (gate)
                {
                    if (failureCode != null) return;
                    if (value.Status == "ready")
                    {
                        if (protocolStage != ProtocolStage.Starting) throw new ArgumentException();
                        protocolStage = ProtocolStage.Ready;
                    }
                    else if (value.Status == "smoke-passed")
                    {
                        if (!options.Smoke || protocolStage != ProtocolStage.Ready) throw new ArgumentException();
                        protocolStage = ProtocolStage.SmokePassed;
                    }
                    else if (value.Status == "stopped")
                    {
                        bool expected = options.Smoke ? protocolStage == ProtocolStage.SmokePassed
                            : protocolStage == ProtocolStage.Ready || (protocolStage == ProtocolStage.Starting && stopRequested);
                        if (!expected) throw new ArgumentException();
                        protocolStage = ProtocolStage.Stopped;
                    }
                }
            }
            catch (Exception)
            {
                ReportError("EDGE_PROTOCOL_INVALID");
                RequestStop();
                return;
            }
            Action<RuntimeEvent> callback = RuntimeChanged;
            if (value != null && callback != null) callback(value);
        }

        private void ReportError(string code)
        {
            string safeCode = SafeProtocol.ErrorCode(code);
            lock (gate)
            {
                if (failureCode != null) return;
                failureCode = safeCode;
            }
            Action<string> callback = Error;
            if (callback != null) callback(safeCode);
        }

        private void Complete(int code)
        {
            bool incompleteSmoke;
            lock (gate) { incompleteSmoke = code == 0 && options.Smoke && protocolStage != ProtocolStage.Stopped && failureCode == null; }
            if (incompleteSmoke) ReportError("EDGE_PROTOCOL_INVALID");
            lock (gate)
            {
                if (code == 0 && failureCode != null) code = 1;
                running = false; exitCode = code;
            }
            completed.Set();
            Action<int> callback = Completed;
            if (callback != null) callback(code);
        }

        internal void RequestStop()
        {
            lock (gate)
            {
                if (stopRequested) return;
                stopRequested = true;
                if (!running || child == null) return;
                try { child.StandardInput.Write("stop\n"); child.StandardInput.Flush(); }
                catch (IOException) { }
                catch (InvalidOperationException) { }
                finally
                {
                    try { child.StandardInput.Close(); }
                    catch (IOException) { }
                    catch (InvalidOperationException) { }
                }
            }
        }

        internal bool WaitForExit(int milliseconds) { return completed.WaitOne(milliseconds); }

        public void Dispose()
        {
            RequestStop();
            bool hasStarted;
            lock (gate) { hasStarted = started; }
            if (hasStarted) completed.WaitOne();
            if (child != null) child.Dispose();
            completed.Dispose();
        }
    }

    internal sealed class RuntimeLayout
    {
        internal readonly string BaseDirectory;
        internal readonly string NodePath;
        internal readonly string ServerPath;
        internal readonly string OpenSslDirectory;

        internal RuntimeLayout(string baseDirectory)
        {
            BaseDirectory = Path.GetFullPath(baseDirectory);
            NodePath = Path.Combine(BaseDirectory, ".runtime", "node", "node.exe");
            ServerPath = Path.Combine(BaseDirectory, "dist", "src", "server.js");
            OpenSslDirectory = Path.Combine(BaseDirectory, ".runtime", "openssl");
        }

        internal bool IsPresent()
        {
            return File.Exists(NodePath) && File.Exists(ServerPath)
                && File.Exists(Path.Combine(BaseDirectory, "node_modules", "tsx", "package.json"))
                && File.Exists(Path.Combine(OpenSslDirectory, "openssl.exe"));
        }
    }

    internal static class PortalAddress
    {
        internal static string FromReady(string value, LauncherOptions options)
        {
            Uri uri = Validate(value);
            if (uri.Port != options.PortBase + 3) throw new ArgumentException();
            return "https://localhost:" + uri.Port.ToString(CultureInfo.InvariantCulture);
        }

        private static Uri Validate(string value)
        {
            Uri uri;
            if (value == null || !Regex.IsMatch(value, @"\Ahttps://localhost:[0-9]{1,5}/?\z", RegexOptions.IgnoreCase)
                || !Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.Port < 1024 || uri.Port > 65535
                || uri.Scheme != "https" || !String.Equals(uri.Host, "localhost", StringComparison.OrdinalIgnoreCase)
                || uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0) throw new ArgumentException();
            return uri;
        }

        internal static string ForRoute(string baseUrl, string route)
        {
            Uri uri = Validate(baseUrl);
            if (route != "/pos" && route != "/kds" && route != "/cashier" && route != "/my-rh") throw new ArgumentException();
            return "https://localhost:" + uri.Port.ToString(CultureInfo.InvariantCulture) + route;
        }
    }

    internal sealed class RuntimeEvent
    {
        internal string Status;
        internal string OperationalUrl;
        internal string Classification;
        internal string DataDir;
        internal int? BackupCount;

        internal string ToJson()
        {
            Dictionary<string, object> output = new Dictionary<string, object>();
            output["status"] = Status;
            if (Status == "ready")
            {
                output["classification"] = Classification;
                output["config"] = new Dictionary<string, object> { { "operationalUrl", OperationalUrl } };
                output["dataDir"] = DataDir;
            }
            else if (Status == "smoke-passed")
            {
                output["coreReady"] = true;
                output["portalReady"] = true;
                if (BackupCount.HasValue) output["backup"] = new Dictionary<string, object> {
                    { "receipt", new Dictionary<string, object> { { "count", BackupCount.Value } } } };
            }
            return new JavaScriptSerializer().Serialize(output);
        }
    }

    internal static class SafeProtocol
    {
        internal static string ErrorCode(string value)
        {
            return value != null && Regex.IsMatch(value, @"\A(?:EDGE_|PILOT_|NATIVE_POSTGRES_|ATTENDANCE_JOURNAL_)[A-Z0-9_]{1,96}\z")
                ? value : "EDGE_START_FAILED";
        }

        private static string Text(IDictionary<string, object> item, string key)
        {
            object value;
            return item != null && item.TryGetValue(key, out value) ? value as string : null;
        }

        private static IDictionary<string, object> Object(IDictionary<string, object> item, string key)
        {
            object value;
            return item != null && item.TryGetValue(key, out value) ? value as IDictionary<string, object> : null;
        }

        internal static RuntimeEvent Parse(string line, LauncherOptions options)
        {
            if (String.IsNullOrEmpty(line) || line.Length > 65536) return null;
            IDictionary<string, object> item;
            try { item = new JavaScriptSerializer { MaxJsonLength = 65536, RecursionLimit = 16 }.DeserializeObject(line) as IDictionary<string, object>; }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
            string status = Text(item, "status");
            if (status != "ready" && status != "stopped" && status != "smoke-passed") return null;
            RuntimeEvent result = new RuntimeEvent();
            result.Status = status;
            if (status == "ready")
            {
                result.OperationalUrl = PortalAddress.FromReady(Text(Object(item, "config"), "operationalUrl"), options);
                string dataDir = Text(item, "dataDir");
                if (dataDir == null || !String.Equals(Path.GetFullPath(dataDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
                    options.DataDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) throw new ArgumentException();
                result.DataDir = options.DataDir;
                result.Classification = Text(item, "classification") == "SYNTHETIC_LOCAL_PILOT" ? "SYNTHETIC_LOCAL_PILOT" : "LOCAL_RUNTIME";
            }
            else if (status == "smoke-passed")
            {
                object core, portal, count;
                if (!item.TryGetValue("coreReady", out core) || !System.Object.Equals(core, true)
                    || !item.TryGetValue("portalReady", out portal) || !System.Object.Equals(portal, true)) throw new ArgumentException();
                IDictionary<string, object> receipt = Object(Object(item, "backup"), "receipt");
                if (receipt != null && receipt.TryGetValue("count", out count) && count is int && (int)count >= 0) result.BackupCount = (int)count;
            }
            return result;
        }
    }

    internal static class ProcessSettings
    {
        internal static ProcessStartInfo Create(RuntimeLayout layout, LauncherOptions options)
        {
            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = layout.NodePath;
            info.WorkingDirectory = layout.BaseDirectory;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardInput = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            string[] args = new string[] { "--import", "tsx", layout.ServerPath, options.Smoke ? "--smoke" : "--desktop",
                "--data-dir=" + options.DataDir, "--db-port=" + options.DbPort.ToString(CultureInfo.InvariantCulture),
                "--port-base=" + options.PortBase.ToString(CultureInfo.InvariantCulture), "--database=" + options.Database };
            List<string> quoted = new List<string>();
            foreach (string arg in args) quoted.Add(Quote(arg));
            info.Arguments = String.Join(" ", quoted.ToArray());
            info.EnvironmentVariables["PATH"] = layout.OpenSslDirectory + ";" + Environment.SystemDirectory;
            foreach (string key in new string[] { "NODE_OPTIONS", "NODE_PATH", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS",
                "OPENSSL_CONF", "OPENSSL_MODULES", "OPENSSL_ENGINES", "SSL_CERT_FILE", "SSL_CERT_DIR" }) info.EnvironmentVariables.Remove(key);
            return info;
        }

        // Quote for CommandLineToArgvW / the Windows C runtime, without a shell.
        internal static string Quote(string value)
        {
            StringBuilder result = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char character in value)
            {
                if (character == '\\') { backslashes++; continue; }
                if (character == '"') result.Append('\\', backslashes * 2 + 1);
                else result.Append('\\', backslashes);
                result.Append(character);
                backslashes = 0;
            }
            result.Append('\\', backslashes * 2);
            return result.Append('"').ToString();
        }
    }

    internal sealed class LauncherOptions
    {
        internal bool Smoke;
        internal string DataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ChefOS Edge", "Data");
        internal int DbPort = 55432;
        internal int PortBase = 4310;
        internal string Database = "chefos_edge_pilot";

        internal static LauncherOptions Parse(string[] args)
        {
            LauncherOptions options = new LauncherOptions();
            HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (string arg in args)
            {
                if (arg == "--smoke" && seen.Add("smoke")) { options.Smoke = true; continue; }
                Match match = Regex.Match(arg, @"\A--(data-dir|db-port|port-base|database)=(.+)\z", RegexOptions.Singleline);
                if (!match.Success || !seen.Add(match.Groups[1].Value)) throw new ArgumentException();
                string key = match.Groups[1].Value;
                string value = match.Groups[2].Value;
                if (key == "data-dir")
                {
                    if (value.IndexOfAny(Path.GetInvalidPathChars()) >= 0 || Regex.IsMatch(value, @"[\x00-\x1f\x7f]")) throw new ArgumentException();
                    try { options.DataDir = Path.GetFullPath(value); }
                    catch (Exception error)
                    {
                        if (error is ArgumentException || error is NotSupportedException || error is PathTooLongException) throw new ArgumentException();
                        throw;
                    }
                }
                else if (key == "database")
                {
                    // Keep the launcher identifier rules and require the backend's local pilot/test namespace.
                    if (!Regex.IsMatch(value, @"\A[a-z][a-z0-9_]{0,62}\z")
                        || !Regex.IsMatch(value, @"\Achefos_edge_(?:pilot|test)")) throw new ArgumentException();
                    options.Database = value;
                }
                else
                {
                    int port;
                    if (!Regex.IsMatch(value, @"\A[0-9]+\z") || !Int32.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out port)
                        || port < 1024 || port > (key == "port-base" ? 65532 : 65535)) throw new ArgumentException();
                    if (key == "db-port") options.DbPort = port; else options.PortBase = port;
                }
            }
            if (options.DbPort >= options.PortBase && options.DbPort <= options.PortBase + 3) throw new ArgumentException();
            options.DataDir = Path.GetFullPath(options.DataDir);
            return options;
        }
    }
}
