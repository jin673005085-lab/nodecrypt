using System;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class ProxySettings
{
    private const string FileName = "proxy.txt";
    private const string InvalidEndpoint = "请输入有效的代理 IP 和端口（1–65535）。";

    internal static IPEndPoint Load(string folder)
    {
        string path = Path.Combine(folder, FileName);
        if (!File.Exists(path)) return null;
        string[] lines = File.ReadAllLines(path);
        if (lines.Length != 2) throw new FormatException(InvalidEndpoint);
        return Parse(lines[0], lines[1]);
    }

    private static IPEndPoint Parse(string address, string portText)
    {
        IPAddress ip;
        int port;
        if (!IPAddress.TryParse(address.Trim(), out ip) ||
            !int.TryParse(portText.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out port) ||
            port < 1 || port > 65535)
            throw new FormatException(InvalidEndpoint);
        return new IPEndPoint(ip, port);
    }

    private static void Save(string folder, IPEndPoint proxy)
    {
        string path = Path.Combine(folder, FileName);
        if (proxy == null)
        {
            if (File.Exists(path)) File.Delete(path);
            return;
        }

        Directory.CreateDirectory(folder);
        string temporary = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            File.WriteAllLines(temporary, new[] { proxy.Address.ToString(), proxy.Port.ToString(CultureInfo.InvariantCulture) });
            if (File.Exists(path)) File.Replace(temporary, path, null);
            else File.Move(temporary, path);
        }
        finally { File.Delete(temporary); }
    }

    internal static void Show(Form owner, string folder, CoreWebView2Environment environment)
    {
        using (var dialog = new Form
        {
            Text = "网络代理", FormBorderStyle = FormBorderStyle.FixedDialog,
            ClientSize = new Size(430, 405), AutoScaleMode = AutoScaleMode.Dpi,
            MaximizeBox = false, MinimizeBox = false, ShowInTaskbar = false, StartPosition = FormStartPosition.CenterParent
        })
        using (var view = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = false })
        {
            dialog.Controls.Add(view);
            dialog.Shown += async (sender, args) =>
            {
                try
                {
                    if (environment == null)
                        environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(folder, "SettingsWebView2"),
                            new CoreWebView2EnvironmentOptions { AdditionalBrowserArguments = "--no-proxy-server" });
                    if (dialog.IsDisposed) return;
                    await view.EnsureCoreWebView2Async(environment);
                    if (dialog.IsDisposed) return;
                    var browser = view.CoreWebView2;
                    browser.Settings.AreHostObjectsAllowed = false;
                    browser.Settings.AreDevToolsEnabled = false;
                    browser.Settings.AreDefaultContextMenusEnabled = false;
                    browser.Settings.IsPasswordAutosaveEnabled = false;
                    browser.Settings.IsGeneralAutofillEnabled = false;
                    string settingsUri = null;
                    browser.NavigationStarting += (s, e) =>
                    {
                        // NavigateToString can report a data URL even when the document's source is about:blank.
                        e.Cancel = settingsUri != null || (e.Uri != "about:blank" &&
                            !e.Uri.StartsWith("data:text/html;charset=utf-8;base64,", StringComparison.Ordinal));
                        if (!e.Cancel) settingsUri = e.Uri;
                    };
                    browser.FrameNavigationStarting += (s, e) => e.Cancel = true;
                    browser.NewWindowRequested += (s, e) => e.Handled = true;
                    browser.DownloadStarting += (s, e) => e.Cancel = true;
                    browser.WebMessageReceived += (s, e) =>
                    {
                        if (settingsUri != null && (e.Source == "about:blank" || e.Source == settingsUri))
                            Receive(browser, dialog, folder, e);
                    };
                    using (var resource = typeof(ProxySettings).Assembly.GetManifestResourceStream("MelodyChat.ProxySettings.html"))
                    using (var html = new StreamReader(resource)) browser.NavigateToString(html.ReadToEnd());
                }
                catch (Exception error)
                {
                    if (dialog.IsDisposed) return;
                    MessageBox.Show(dialog, "无法打开网络设置。错误代码 " + error.HResult.ToString("X8"), dialog.Text,
                        MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    dialog.Close();
                }
            };
            dialog.ShowDialog(owner);
        }
    }

    private static void Receive(CoreWebView2 browser, Form dialog, string folder, CoreWebView2WebMessageReceivedEventArgs args)
    {
        string message;
        try { message = args.TryGetWebMessageAsString(); }
        catch (ArgumentException) { return; }
        if (message == "close") { dialog.Close(); return; }
        try
        {
            if (message == "read")
            {
                var current = Load(folder);
                browser.PostWebMessageAsString(current == null ? "current\n\n" :
                    "current\n" + current.Address + "\n" + current.Port.ToString(CultureInfo.InvariantCulture));
                return;
            }
            if (message == null || message.Length > 80) return;
            string[] fields = message.Split('\n');
            if (fields.Length != 3 || fields[0] != "save") return;
            Save(folder, fields[1] == "" && fields[2] == "" ? null : Parse(fields[1], fields[2]));
            browser.PostWebMessageAsString("saved");
        }
        catch (FormatException error) { browser.PostWebMessageAsString("error\n" + error.Message); }
        catch (Exception error)
        {
            if (!(error is IOException) && !(error is UnauthorizedAccessException)) throw;
            browser.PostWebMessageAsString("error\n无法读写代理设置，请检查磁盘空间和文件权限。");
        }
    }
}
