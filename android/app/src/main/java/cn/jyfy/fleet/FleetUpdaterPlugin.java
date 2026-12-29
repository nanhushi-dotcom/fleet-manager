package cn.jyfy.fleet;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * APK 自更新插件。
 *
 * 为什么必须写原生：JS 只能下载文件，**没有任何办法调起系统安装器** ——
 * 安装 APK 要发一个 ACTION_VIEW 的 Intent 并带上 FileProvider 授权，
 * 这只能由原生代码完成。
 *
 * 另外这里也顺带解决了 CORS：APK 里 WebView 的 origin 是 https://localhost，
 * 而更新源在 NAS 的域名上，属于跨域。静态文件（version.json）不像 PostgREST
 * 那样自带宽松 CORS 头，所以版本清单也走原生取（fetchText），不受同源策略约束。
 *
 * 两条 Android 硬性约束（绕不过，已在 UI 里做引导）：
 *   · Android 8.0(API 26) 起安装未知来源应用需要用户**手动授权一次**
 *     （REQUEST_INSTALL_PACKAGES + canRequestPackageInstalls 为 true）
 *   · 新旧包必须**签名一致**才能覆盖安装
 */
@CapacitorPlugin(name = "FleetUpdater")
public class FleetUpdaterPlugin extends Plugin {

    private final ExecutorService pool = Executors.newSingleThreadExecutor();

    /** 网络与安装相关的动作都回到主线程再调，避免在非 UI 线程碰 Activity */
    private void runOnUi(Runnable action) {
        new Handler(Looper.getMainLooper()).post(action);
    }

    private static String err(Exception e, String fallback) {
        String m = e.getMessage();
        return (m == null || m.isEmpty()) ? fallback : m;
    }

    /** 本机已装版本的 versionCode / versionName，前端拿它和 NAS 上的清单比对 */
    @PluginMethod
    @SuppressWarnings("deprecation") // API 28 以下只能用已废弃的 versionCode 字段，没有替代品
    public void getVersion(PluginCall call) {
        try {
            Context ctx = getContext();
            PackageInfo info = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            JSObject ret = new JSObject();
            ret.put("versionCode", Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode);
            ret.put("versionName", info.versionName);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject(err(e, "读取本机版本号失败"));
        }
    }

    /** 是否已被允许「安装未知应用」。API 26 以下无需授权，恒为 true */
    @PluginMethod
    public void canInstall(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("allowed", isInstallAllowed());
        call.resolve(ret);
    }

    private boolean isInstallAllowed() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        return getContext().getPackageManager().canRequestPackageInstalls();
    }

    /** 跳到系统「安装未知应用」授权页；用户回来后前端用 visibilitychange 重查 */
    @PluginMethod
    public void openInstallSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            call.resolve();
            return;
        }
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject(err(e, "无法打开授权页面，请到「设置 → 应用 → 特殊权限」里手动允许"));
        }
    }

    /**
     * 取一段文本（版本清单用）。
     * 走原生 HTTP 是为了绕开 WebView 的跨域限制 —— 静态文件没有 CORS 头。
     */
    @PluginMethod
    public void fetchText(final PluginCall call) {
        final String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("缺少 url");
            return;
        }
        pool.execute(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                try {
                    conn = open(url);
                    int code = conn.getResponseCode();
                    if (code != 200) throw new Exception("HTTP " + code);
                    InputStream in = conn.getInputStream();
                    java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                    in.close();
                    final String text = new String(bos.toByteArray(), "UTF-8");
                    runOnUi(new Runnable() {
                        @Override
                        public void run() {
                            JSObject ret = new JSObject();
                            ret.put("text", text);
                            call.resolve(ret);
                        }
                    });
                } catch (final Exception e) {
                    runOnUi(new Runnable() {
                        @Override
                        public void run() {
                            call.reject(err(e, "获取版本清单失败"));
                        }
                    });
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }
        });
    }

    /**
     * 下载 APK → 校验 sha256 → 拉起系统安装器。
     * 进度通过 "progress" 事件回传（received / total / percent）。
     *
     * 下载目录用 cacheDir/updates：file_paths.xml 里的 `<cache-path path="."/>`
     * 已覆盖整个 cacheDir，FileProvider 因此能授权这个文件给安装器。
     */
    @PluginMethod
    public void downloadAndInstall(final PluginCall call) {
        final String url = call.getString("url");
        final String fileName = call.getString("fileName", "fleet-update.apk");
        final String expectSha = call.getString("sha256");
        Long sizeOpt = call.getLong("size");
        final long expectSize = sizeOpt == null ? 0L : sizeOpt;

        if (url == null || url.isEmpty()) {
            call.reject("缺少下载地址");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !isInstallAllowed()) {
            call.reject("尚未允许安装未知应用，请先授权");
            return;
        }

        pool.execute(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                File apk = null;
                try {
                    File dir = new File(getContext().getCacheDir(), "updates");
                    if (!dir.exists() && !dir.mkdirs()) throw new Exception("无法创建缓存目录");
                    // 清掉上一版残留，避免缓存目录越攒越大
                    File[] olds = dir.listFiles();
                    if (olds != null) {
                        for (File f : olds) f.delete();
                    }
                    apk = new File(dir, fileName);

                    conn = open(url);
                    int code = conn.getResponseCode();
                    if (code != 200) throw new Exception("下载失败（HTTP " + code + "）");

                    long total = expectSize > 0 ? expectSize : conn.getContentLength();
                    MessageDigest digest = MessageDigest.getInstance("SHA-256");
                    InputStream in = conn.getInputStream();
                    FileOutputStream out = new FileOutputStream(apk);
                    byte[] buf = new byte[64 * 1024];
                    long got = 0;
                    int lastPercent = -1;
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        out.write(buf, 0, n);
                        digest.update(buf, 0, n);
                        got += n;
                        int percent = total > 0 ? (int) (got * 100 / total) : -1;
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            final JSObject p = new JSObject();
                            p.put("received", got);
                            p.put("total", total);
                            p.put("percent", percent);
                            runOnUi(new Runnable() {
                                @Override
                                public void run() {
                                    notifyListeners("progress", p);
                                }
                            });
                        }
                    }
                    out.flush();
                    out.close();
                    in.close();

                    if (expectSha != null && !expectSha.isEmpty()) {
                        StringBuilder sb = new StringBuilder();
                        for (byte b : digest.digest()) {
                            sb.append(String.format("%02x", b));
                        }
                        if (!sb.toString().equalsIgnoreCase(expectSha.trim())) {
                            apk.delete();
                            throw new Exception("安装包校验失败，可能下载不完整，请重试");
                        }
                    }

                    final File target = apk;
                    runOnUi(new Runnable() {
                        @Override
                        public void run() {
                            try {
                                launchInstaller(target);
                                JSObject ret = new JSObject();
                                ret.put("path", target.getAbsolutePath());
                                ret.put("size", target.length());
                                call.resolve(ret);
                            } catch (Exception e) {
                                call.reject(err(e, "无法调起安装器"));
                            }
                        }
                    });
                } catch (final Exception e) {
                    if (apk != null && apk.exists()) apk.delete();
                    runOnUi(new Runnable() {
                        @Override
                        public void run() {
                            call.reject(err(e, "更新失败"));
                        }
                    });
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }
        });
    }

    private HttpURLConnection open(String url) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(30000);
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("Accept", "*/*");
        return conn;
    }

    /**
     * 调起系统安装器。
     * FileProvider 的 authority 必须与 AndroidManifest 里声明的一致
     * （AndroidManifest 用的是 ${applicationId}.fileprovider）。
     */
    private void launchInstaller(File apk) {
        Context ctx = getContext();
        Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", apk);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(intent);
    }
}
