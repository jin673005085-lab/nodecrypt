# Melody Chat Windows 客户端

1. 解压整个压缩包，双击 `Melody Chat.exe`。启动时显示头像，加载完成后自动淡入聊天界面。
2. 用原来的恢复密钥登录。已有登录状态的设备可直接进入，群聊与私聊都在左侧会话列表里。
3. 按 Enter 发送，Shift + Enter 换行。点笑脸选表情，点回形针添加附件，或直接粘贴剪贴板里的图片和文件。图片、GIF 和浏览器支持的视频可在会话内查看。附件也可以下载，单个最多 8 MiB，支持 `.exe` 等程序文件。
4. 点左上角头像打开菜单，可进入我的账户、创建群聊、查看联系人或更换壁纸。「我的账户」可更换 JPG、PNG 或 GIF 头像，最大 1 MiB，最长边 1024 像素。
5. 群聊右上角的「⋯」可展开和收起。群主可通过「群聊操作 → 删除群聊」删除该群及其服务端历史消息和附件。

客户端默认直连。要使用 HTTP 代理，点左上角头像，选「网络代理 → HTTP 代理」，填 IP 和端口，保存后重新打开客户端。网络连接失败时，启动页也会显示「网络代理」入口。登录状态保存在当前 Windows 用户的 `%LOCALAPPDATA%\Melody Chat` 中。

本包适用于 Windows x64，需要 Microsoft Edge WebView2 Runtime。若客户端提示缺少运行库，可安装 [微软的 Evergreen WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/#download-section)。

## 从源码构建

在 Windows PowerShell 中运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\build.ps1`。压缩包生成在 `desktop\dist\MelodyChat-Windows-x64.zip`。
