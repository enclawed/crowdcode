package com.enclawed.crowdcode;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.InputType;
import android.view.LayoutInflater;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import com.google.zxing.integration.android.IntentIntegrator;
import com.google.zxing.integration.android.IntentResult;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Home: the paired computers, finding computers on this network, scanning or typing a pairing link. */
public class MainActivity extends Activity implements Discovery.Listener {
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<String, Discovery.Found> found = new LinkedHashMap<>();
    private ComputerStore store;
    private Discovery discovery;
    private LinearLayout pairedList;
    private TextView pairedEmpty;
    private LinearLayout foundList;
    private TextView findStatus;
    private Button findButton;
    private AlertDialog dialog;
    private boolean alive;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        store = new ComputerStore(this);
        discovery = new Discovery(this, this);
        pairedList = findViewById(R.id.paired_list);
        pairedEmpty = findViewById(R.id.paired_empty);
        foundList = findViewById(R.id.found_list);
        findStatus = findViewById(R.id.find_status);
        findButton = findViewById(R.id.find);
        findButton.setOnClickListener(v -> toggleFind());
        findViewById(R.id.scan).setOnClickListener(v -> scan());
        findViewById(R.id.type_link).setOnClickListener(v -> typeLink());
        alive = true;
        if (savedInstanceState == null) {
            handleIntent(getIntent());
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIntent(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        showPaired();
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (discovery.running()) {
            discovery.stop();
            findButton.setText(R.string.find);
            findStatus.setText("");
        }
    }

    @Override
    protected void onDestroy() {
        alive = false;
        dismissDialog();
        super.onDestroy();
    }

    @Override
    public boolean onCreateOptionsMenu(Menu menu) {
        menu.add(0, 1, 0, R.string.about);
        return true;
    }

    @Override
    public boolean onOptionsItemSelected(MenuItem item) {
        if (item.getItemId() == 1) {
            startActivity(new Intent(this, AboutActivity.class));
            return true;
        }
        return super.onOptionsItemSelected(item);
    }

    // ---- paired computers ----

    private void showPaired() {
        pairedList.removeAllViews();
        List<Computer> all = store.all();
        pairedEmpty.setVisibility(all.isEmpty() ? View.VISIBLE : View.GONE);
        for (Computer c : all) {
            View row = row(pairedList, c.name, c.shownAddress());
            row.setOnClickListener(v -> open(c));
            row.setOnLongClickListener(v -> {
                forget(c);
                return true;
            });
            pairedList.addView(row);
        }
    }

    private View row(ViewGroup parent, String title, String subtitle) {
        View row = LayoutInflater.from(this).inflate(R.layout.item_computer, parent, false);
        ((TextView) row.findViewById(R.id.title)).setText(title);
        ((TextView) row.findViewById(R.id.subtitle)).setText(subtitle);
        return row;
    }

    private void open(Computer c) {
        Intent i = new Intent(this, WebActivity.class);
        i.putExtra(WebActivity.EXTRA_URL, c.url);
        startActivity(i);
    }

    private void forget(Computer c) {
        show(new AlertDialog.Builder(this)
                .setTitle(getString(R.string.forget_title, c.name))
                .setMessage(R.string.forget_message)
                .setPositiveButton(R.string.forget, (d, w) -> {
                    store.forget(c.url);
                    showPaired();
                })
                .setNegativeButton(android.R.string.cancel, null));
    }

    // ---- pairing links (QR code, typed, or opened from another app) ----

    private void handleIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null) {
            return;
        }
        String link = intent.getDataString();
        setIntent(new Intent(this, MainActivity.class));
        // Opened from elsewhere (a camera app, a web page): ask before pairing.
        pairWithLink(link, true);
    }

    private void pairWithLink(String link, boolean ask) {
        PairingLink p;
        try {
            p = PairingLink.parse(link);
        } catch (PairingLink.Invalid e) {
            error(getString(R.string.bad_link_title), e.getMessage());
            return;
        }
        Computer c = new Computer(p.name, p.url, p.fingerprint, p.token);
        if (!ask) {
            store.save(c);
            open(c);
            return;
        }
        show(new AlertDialog.Builder(this)
                .setTitle(getString(R.string.pair_with, p.name))
                .setMessage(getString(R.string.pair_link_message, c.shownAddress(), Pins.checkString(p.fingerprint)))
                .setPositiveButton(R.string.pair, (d, w) -> {
                    store.save(c);
                    open(c);
                })
                .setNegativeButton(android.R.string.cancel, null));
    }

    private void scan() {
        new IntentIntegrator(this)
                .setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
                .setPrompt(getString(R.string.scan_prompt))
                .setBeepEnabled(false)
                .setOrientationLocked(false)
                .initiateScan();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        IntentResult r = IntentIntegrator.parseActivityResult(requestCode, resultCode, data);
        if (r != null) {
            if (r.getContents() != null) {
                pairWithLink(r.getContents(), false);
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private void typeLink() {
        EditText edit = new EditText(this);
        edit.setHint("crowdcode://pair?…");
        edit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        ClipboardManager cb = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (cb != null && cb.hasPrimaryClip()) {
            ClipData clip = cb.getPrimaryClip();
            if (clip != null && clip.getItemCount() > 0) {
                CharSequence t = clip.getItemAt(0).coerceToText(this);
                if (t != null && t.toString().trim().startsWith("crowdcode://")) {
                    edit.setText(t.toString().trim());
                }
            }
        }
        show(new AlertDialog.Builder(this)
                .setTitle(R.string.type_link)
                .setMessage(R.string.type_link_message)
                .setView(padded(edit))
                .setPositiveButton(R.string.pair, (d, w) -> pairWithLink(edit.getText().toString(), false))
                .setNegativeButton(android.R.string.cancel, null));
    }

    // ---- computers on this network ----

    private void toggleFind() {
        if (discovery.running()) {
            discovery.stop();
            findButton.setText(R.string.find);
            findStatus.setText("");
            return;
        }
        found.clear();
        showFound();
        findButton.setText(R.string.stop_finding);
        findStatus.setText(R.string.finding);
        discovery.start();
    }

    @Override
    public void onFound(Discovery.Found f) {
        found.put(f.serviceName, f);
        showFound();
    }

    @Override
    public void onLost(String serviceName) {
        found.remove(serviceName);
        showFound();
    }

    @Override
    public void onStatus(String message) {
        findStatus.setText(message);
        if (!discovery.running()) {
            findButton.setText(R.string.find);
        }
    }

    private void showFound() {
        foundList.removeAllViews();
        for (Discovery.Found f : found.values()) {
            String sub = f.url.substring("https://".length()) + (f.version == null ? "" : " · CrowdCode™ " + f.version);
            View row = row(foundList, f.name, sub);
            row.setOnClickListener(v -> pairFound(f));
            foundList.addView(row);
        }
    }

    private void pairFound(Discovery.Found f) {
        Computer known = store.find(f.url);
        if (known != null && Pins.sameFingerprint(known.fingerprint, f.fingerprint)) {
            open(known);
            return;
        }
        String ours = Pins.checkString(f.fingerprint);
        show(new AlertDialog.Builder(this).setMessage(getString(R.string.asking, f.name)).setCancelable(false));
        PairClient client = new PairClient(f.url, f.fingerprint);
        IO.execute(() -> {
            try {
                PairClient.Request r = client.request();
                main.post(() -> {
                    if (!alive) {
                        return;
                    }
                    dismissDialog();
                    if (!Pins.sameCheck(ours, r.check)) {
                        error(getString(R.string.check_mismatch_title), getString(R.string.check_mismatch, ours, r.check));
                        return;
                    }
                    String name = r.name.trim().isEmpty() ? f.name : r.name.trim();
                    askCode(f, client, r.rid, name, ours, null);
                });
            } catch (PairClient.Failed e) {
                main.post(() -> {
                    if (alive) {
                        dismissDialog();
                        error(getString(R.string.pair_failed), e.getMessage());
                    }
                });
            }
        });
    }

    private void askCode(Discovery.Found f, PairClient client, String rid, String name, String check, String problem) {
        EditText code = new EditText(this);
        code.setInputType(InputType.TYPE_CLASS_NUMBER);
        code.setFilters(new InputFilter[] {new InputFilter.LengthFilter(6)});
        code.setHint("123456");
        code.setTextSize(24);
        String msg = getString(R.string.type_code, name) + "\n\n" + getString(R.string.check_shows, check);
        if (problem != null) {
            msg = problem + "\n\n" + msg;
        }
        AlertDialog d = show(new AlertDialog.Builder(this)
                .setTitle(getString(R.string.pair_with, name))
                .setMessage(msg)
                .setView(padded(code))
                .setPositiveButton(R.string.pair, null)
                .setNegativeButton(android.R.string.cancel, null));
        d.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String typed = code.getText().toString().trim();
            if (!typed.matches("\\d{6}")) {
                code.setError(getString(R.string.six_digits));
                return;
            }
            d.dismiss();
            show(new AlertDialog.Builder(this).setMessage(getString(R.string.asking, name)).setCancelable(false));
            IO.execute(() -> {
                try {
                    String token = client.confirm(rid, typed);
                    main.post(() -> {
                        if (!alive) {
                            return;
                        }
                        dismissDialog();
                        Computer c = new Computer(name, f.url, f.fingerprint, token);
                        store.save(c);
                        showPaired();
                        open(c);
                    });
                } catch (PairClient.Failed e) {
                    main.post(() -> {
                        if (!alive) {
                            return;
                        }
                        dismissDialog();
                        if (e.refused) {
                            askCode(f, client, rid, name, check, e.getMessage());
                        } else {
                            error(getString(R.string.pair_failed), e.getMessage());
                        }
                    });
                }
            });
        });
    }

    // ---- dialogs ----

    private View padded(View v) {
        LinearLayout box = new LinearLayout(this);
        int pad = Math.round(20 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, 0, pad, 0);
        box.addView(v, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return box;
    }

    private AlertDialog show(AlertDialog.Builder b) {
        dismissDialog();
        dialog = b.show();
        return dialog;
    }

    private void dismissDialog() {
        if (dialog != null && dialog.isShowing()) {
            dialog.dismiss();
        }
        dialog = null;
    }

    private void error(String title, String message) {
        show(new AlertDialog.Builder(this).setTitle(title).setMessage(message).setPositiveButton(android.R.string.ok, null));
    }
}
