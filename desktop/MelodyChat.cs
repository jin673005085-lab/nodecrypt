using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Melody Chat")]
[assembly: AssemblyProduct("Melody Chat")]

internal sealed class MelodyChat : Form
{
    private static readonly Uri ChatUrl = new Uri("https://melody-chat.meloddy.ccwu.cc/");
    private static readonly string DataFolder = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Melody Chat");

    private readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = false };
    private readonly TableLayoutPanel statusPanel = new TableLayoutPanel { Dock = DockStyle.Fill };
    private readonly Label status = new Label { AutoSize = true, TextAlign = ContentAlignment.MiddleCenter, MaximumSize = new Size(310, 0), Visible = false };
    private readonly PictureBox portrait = new PictureBox { Size = new Size(80, 80), SizeMode = PictureBoxSizeMode.Zoom };
    private readonly Button retry = new Button { Text = "重试", AutoSize = true, Visible = false };
    private readonly Button proxy = new Button { Text = "网络代理", AutoSize = true, Visible = false };
    private readonly Icon appIcon;
    private bool showingProxy;

    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new MelodyChat());
    }

    private MelodyChat()
    {
        Text = "Melody Chat";
        ClientSize = new Size(1100, 740);
        MinimumSize = new Size(360, 400);
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;

        var resources = typeof(MelodyChat).Assembly;
        using (var stream = resources.GetManifestResourceStream("MelodyChat.ico")) appIcon = new Icon(stream);
        Icon = appIcon;
        using (var icon = new Icon(appIcon, 80, 80))
        using (var source = icon.ToBitmap())
        {
            var image = new Bitmap(80, 80);
            using (var graphics = Graphics.FromImage(image))
            using (var brush = new TextureBrush(source))
            {
                graphics.SmoothingMode = SmoothingMode.AntiAlias;
                brush.ScaleTransform(image.Width / (float)source.Width, image.Height / (float)source.Height);
                graphics.FillEllipse(brush, 0, 0, image.Width, image.Height);
            }
            portrait.Image = image;
        }

        BuildStartupScreen();
        Controls.Add(view);
        Controls.Add(statusPanel);
        statusPanel.BringToFront();
        retry.Click += (sender, args) => Connect();
        proxy.Click += (sender, args) => OpenProxySettings();
        Shown += async (sender, args) => await InitializeAsync();
    }

    private void BuildStartupScreen()
    {
        statusPanel.BackColor = SystemInformation.HighContrast ? SystemColors.Window : Color.FromArgb(235, 243, 251);
        view.DefaultBackgroundColor = statusPanel.BackColor;
        var card = new TableLayoutPanel { AutoSize = true, ColumnCount = 1, Anchor = AnchorStyles.None };
        status.Font = new Font("Segoe UI", 10F);
        status.ForeColor = SystemInformation.HighContrast ? SystemColors.WindowText : Color.FromArgb(65, 89, 110);
        var actions = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Anchor = AnchorStyles.None };
        actions.Controls.AddRange(new Control[] { retry, proxy });
        foreach (var control in new Control[] { portrait, status, actions })
        {
            control.Anchor = AnchorStyles.None;
            control.Margin = new Padding(0);
            card.Controls.Add(control);
        }
        statusPanel.ColumnCount = statusPanel.RowCount = 1;
        statusPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        statusPanel.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        statusPanel.Controls.Add(card, 0, 0);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && portrait.Image != null)
        {
            portrait.Image.Dispose();
            portrait.Image = null;
        }
        base.Dispose(disposing);
        if (disposing && appIcon != null) appIcon.Dispose();
    }

    private void OpenProxySettings()
    {
        if (showingProxy || IsDisposed) return;
        showingProxy = true;
        try
        {
            var browser = view.CoreWebView2;
            ProxySettings.Show(this, DataFolder, browser == null ? null : browser.Environment);
        }
        finally { showingProxy = false; }
    }

    private async Task InitializeAsync()
    {
        try
        {
            var proxy = ProxySettings.Load(DataFolder);
            var options = new CoreWebView2EnvironmentOptions
            {
                AdditionalBrowserArguments = proxy == null ? "--no-proxy-server" : "--proxy-server=http://" + proxy
            };
            var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(DataFolder, "WebView2"), options);
            if (IsDisposed) return;
            await view.EnsureCoreWebView2Async(environment);
            if (IsDisposed) return;

            var browser = view.CoreWebView2;
            browser.Settings.AreHostObjectsAllowed = false;
            browser.Settings.AreDevToolsEnabled = false;
            browser.Settings.IsPasswordAutosaveEnabled = false;
            browser.Settings.IsGeneralAutofillEnabled = false;
            browser.NavigationStarting += (sender, args) =>
            {
                if (IsProxySettingsUrl(args.Uri))
                {
                    args.Cancel = true;
                    if (args.IsUserInitiated && IsChatUrl(browser.Source)) BeginInvoke(new Action(OpenProxySettings));
                }
                else args.Cancel = !IsChatUrl(args.Uri);
            };
            browser.FrameNavigationStarting += (sender, args) => args.Cancel = !IsChatUrl(args.Uri);
            browser.NewWindowRequested += (sender, args) => args.Handled = true;
            browser.DownloadStarting += (sender, args) =>
            {
                var source = args.DownloadOperation.Uri;
                if (source.StartsWith("blob:", StringComparison.Ordinal)) source = source.Substring(5);
                args.Cancel = !IsChatUrl(source);
            };
            browser.NavigationCompleted += (sender, args) =>
            {
                if (args.IsSuccess && IsChatUrl(browser.Source))
                {
                    statusPanel.Hide();
                    browser.PostWebMessageAsString("melody:show");
                }
                else if (args.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                    ShowFailure("无法连接 Melody Chat。请检查网络或打开网络代理设置。", true, true);
            };
            using (var png = new MemoryStream())
            {
                portrait.Image.Save(png, ImageFormat.Png);
                string origin = ChatUrl.GetLeftPart(UriPartial.Authority);
                await browser.AddScriptToExecuteOnDocumentCreatedAsync(
                    "if (window === window.top && location.origin === '" + origin +
                    "') window.melodyDesktopPortrait = 'data:image/png;base64," + Convert.ToBase64String(png.ToArray()) + "';");
            }
            if (!IsDisposed) Connect();
        }
        catch (WebView2RuntimeNotFoundException)
        {
            ShowFailure("请安装 Microsoft Edge WebView2 Runtime，然后重新打开 Melody Chat。", false, false);
        }
        catch (FormatException error)
        {
            ShowFailure(error.Message + " 保存设置后请重新打开 Melody Chat。", false, true);
        }
        catch (Exception error)
        {
            ShowFailure("客户端启动失败。请关闭后重新打开。错误代码 " + error.HResult.ToString("X8"), false, false);
        }
    }

    private static bool IsChatUrl(string address)
    {
        Uri uri;
        return Uri.TryCreate(address, UriKind.Absolute, out uri) && uri.Scheme == ChatUrl.Scheme &&
            uri.IdnHost == ChatUrl.IdnHost && uri.Port == ChatUrl.Port && uri.UserInfo.Length == 0;
    }

    private static bool IsProxySettingsUrl(string address)
    {
        return IsChatUrl(address) && new Uri(address).PathAndQuery == "/_desktop/proxy-settings";
    }

    private void Connect()
    {
        status.Hide();
        retry.Hide();
        proxy.Hide();
        statusPanel.Show();
        view.CoreWebView2.Navigate(ChatUrl.AbsoluteUri);
    }

    private void ShowFailure(string message, bool canRetry, bool canConfigure)
    {
        status.Text = message;
        status.Show();
        retry.Visible = canRetry;
        proxy.Visible = canConfigure;
        statusPanel.Show();
    }
}
