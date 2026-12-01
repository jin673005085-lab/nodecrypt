package cc.meloddy.melodychat;

import java.net.URI;

final class OriginPolicy {
    static boolean allows(String url) {
        try {
            URI uri = new URI(url);
            return "https".equalsIgnoreCase(uri.getScheme())
                && "melody-chat.meloddy.ccwu.cc".equalsIgnoreCase(uri.getHost())
                && uri.getRawUserInfo() == null && (uri.getPort() == -1 || uri.getPort() == 443);
        } catch (Exception e) {
            return false;
        }
    }
}
