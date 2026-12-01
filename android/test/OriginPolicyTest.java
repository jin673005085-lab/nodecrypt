package cc.meloddy.melodychat;

public class OriginPolicyTest {
    public static void main(String[] args) {
        String[] allowed = {"https://melody-chat.meloddy.ccwu.cc/", "HTTPS://MELODY-CHAT.MELODDY.CCWU.CC:443/path?q=1"};
        String[] denied = {"http://melody-chat.meloddy.ccwu.cc/", "https://melody-chat.meloddy.ccwu.cc:444/", "https://melody-chat.meloddy.ccwu.cc.evil.test/", "https://melody-chat.meloddy.ccwu.cc@evil.test/", "https://evil@melody-chat.meloddy.ccwu.cc/", "https://melody-chat.meloddy.ccwu.cc./", "file:///etc/passwd", "javascript:alert(1)", "https://melody-chat.meloddy.ccwu.cc:garbage/", ""};
        for (String url : allowed) if (!OriginPolicy.allows(url)) throw new AssertionError(url);
        for (String url : denied) if (OriginPolicy.allows(url)) throw new AssertionError(url);
        System.out.println("Origin policy tests passed");
    }
}
