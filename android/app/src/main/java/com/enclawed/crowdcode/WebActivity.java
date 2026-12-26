package com.enclawed.crowdcode;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.TextView;
import java.net.URLEncoder;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/** One paired computer's CrowdCode™ session, in a WebView pinned to that computer's certificate. */
public class WebActivity extends Activity {
    public static final String EXTRA_URL = "url";
    private static final int REQ_MIC = 1;
    private static final int REQ_CAMERA = 2;
    private static final int REQ_FILES = 3;

    private Computer computer;
    private WebView web;
    private View errorPanel;
    private TextView errorTitle;
    private TextView errorText;
    private Button retry;
    private boolean certProblem;

    private PermissionRequest pendingPermission;
    private ValueCallback<Uri[]> fileCallback;
    private WebChromeClient.FileChooserParams fileParams;
    private Uri photoUri;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String url = getIntent().getStringExtra(EXTRA_URL);
        computer = url == null ? null : new ComputerStore(this).find(url);
        if (computer == null) {
            finish();
            return;
        }
        setTitle(computer.name);
        setContentView(R.layout.activity_web);
        web = findViewById(R.id.web);
        errorPanel = findViewById(R.id.error_panel);
        errorTitle = findViewById(R.id.error_title);
        errorText = findViewById(R.id.error_text);
        retry = findViewById(R.id.retry);
        retry.setOnClickListener(v -> load());
        findViewById(R.id.home).setOnClickListener(v -> finish());

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(web, false);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setGeolocationEnabled(false);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setMediaPlaybackRequiresUserGesture(false);

        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());

        if (savedInstanceState == null || web.restoreState(savedInstanceState) == null) {
            load();
        }
    }

    private void load() {
        certProblem = false;
        errorPanel.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        String t;
        try {
            t = URLEncoder.encode(computer.token, "UTF-8");
        } catch (Exception e) {
            t = computer.token;
        }
        // The computer trades the token for a cookie and redirects to "/".
        web.loadUrl(computer.url + "/?t=" + t);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (web != null) {
            web.saveState(outState);
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.destroy();
        }
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (web != null && errorPanel.getVisibility() != View.VISIBLE && web.canGoBack()) {
            web.goBack();
            return;
        }
        super.onBackPressed();
    }

    private void showProblem(String title, String text, boolean canRetry) {
        errorTitle.setText(title);
        errorText.setText(text);
        retry.setVisibility(canRetry ? View.VISIBLE : View.GONE);
        errorPanel.setVisibility(View.VISIBLE);
        web.setVisibility(View.INVISIBLE);
    }

    /** The DER bytes of the certificate an SSL error carries. */
    @SuppressWarnings("deprecation")
    private static byte[] der(SslCertificate cert) {
        if (cert == null) {
            return null;
        }
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                X509Certificate x = cert.getX509Certificate();
                if (x != null) {
                    return x.getEncoded();
                }
            }
            Bundle b = SslCertificate.saveState(cert);
            return b == null ? null : b.getByteArray("x509-certificate");
        } catch (Exception e) {
            return null;
        }
    }

    private boolean ours(String url) {
        return Origins.same(url, computer.url);
    }

    private final class Client extends WebViewClient {
        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            // Proceed only for this computer's address and only with the certificate it was paired with.
            if (ours(error.getUrl()) && Pins.matches(der(error.getCertificate()), computer.fingerprint)) {
                handler.proceed();
                return;
            }
            handler.cancel();
            if (ours(error.getUrl())) {
                certProblem = true;
                showProblem(getString(R.string.cert_changed_title), getString(R.string.cert_changed), false);
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (ours(uri.toString())) {
                return false;
            }
            // Everything else opens in the system browser (or the app for it).
            String scheme = uri.getScheme() == null ? "" : uri.getScheme();
            if (scheme.equals("https") || scheme.equals("http") || scheme.equals("mailto")) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
                } catch (ActivityNotFoundException e) {
                    // nothing to open it with
                }
            }
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame() && !certProblem) {
                showProblem(getString(R.string.offline_title, computer.name), getString(R.string.offline_hints), true);
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (request.isForMainFrame() && response.getStatusCode() == 403 && request.getUrl().getQueryParameter("t") != null) {
                showProblem(getString(R.string.token_refused_title), getString(R.string.token_refused), false);
            }
        }
    }

    private final class Chrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(PermissionRequest request) {
            boolean audio = Arrays.asList(request.getResources()).contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE);
            if (!audio || !ours(request.getOrigin().toString())) {
                request.deny();
                return;
            }
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                return;
            }
            if (pendingPermission != null) {
                pendingPermission.deny();
            }
            pendingPermission = request;
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_MIC);
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            if (request == pendingPermission) {
                pendingPermission = null;
            }
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) {
                fileCallback.onReceiveValue(null);
            }
            fileCallback = callback;
            fileParams = params;
            boolean hasCamera = getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY);
            if (hasCamera && checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[] {Manifest.permission.CAMERA}, REQ_CAMERA);
            } else {
                chooseFiles(hasCamera);
            }
            return true;
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        boolean granted = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        if (requestCode == REQ_MIC && pendingPermission != null) {
            if (granted) {
                pendingPermission.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                pendingPermission.deny();
            }
            pendingPermission = null;
        } else if (requestCode == REQ_CAMERA && fileCallback != null) {
            chooseFiles(granted);
        }
    }

    private void chooseFiles(boolean withCamera) {
        Intent files;
        try {
            files = fileParams.createIntent();
        } catch (RuntimeException e) {
            files = new Intent(Intent.ACTION_GET_CONTENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE);
        }
        if (fileParams.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            files.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        Intent chooser = Intent.createChooser(files, getString(R.string.choose_file));
        photoUri = null;
        if (withCamera) {
            photoUri = PhotoProvider.newPhoto(this);
            if (photoUri != null) {
                Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                camera.putExtra(MediaStore.EXTRA_OUTPUT, photoUri);
                camera.setClipData(ClipData.newRawUri("", photoUri));
                camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[] {camera});
            }
        }
        try {
            startActivityForResult(chooser, REQ_FILES);
        } catch (ActivityNotFoundException e) {
            fileCallback.onReceiveValue(null);
            fileCallback = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQ_FILES || fileCallback == null) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        Uri[] result = null;
        if (resultCode == RESULT_OK) {
            boolean picked = data != null && (data.getData() != null || data.getClipData() != null);
            if (picked) {
                List<Uri> uris = new ArrayList<>();
                ClipData clip = data.getClipData();
                if (clip != null) {
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        if (clip.getItemAt(i).getUri() != null) {
                            uris.add(clip.getItemAt(i).getUri());
                        }
                    }
                }
                if (uris.isEmpty() && data.getData() != null) {
                    uris.add(data.getData());
                }
                result = uris.toArray(new Uri[0]);
            } else if (photoUri != null && PhotoProvider.hasContent(this, photoUri)) {
                result = new Uri[] {photoUri};
            }
        }
        fileCallback.onReceiveValue(result);
        fileCallback = null;
        fileParams = null;
    }
}
