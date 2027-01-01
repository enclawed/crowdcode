package com.enclawed.crowdcode;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The paired computers, in the app's private storage (excluded from backups: the tokens
 * sign in to the computers).
 */
public final class ComputerStore {
    private static final String PREFS = "computers";
    private static final String KEY = "list";

    private final SharedPreferences prefs;

    public ComputerStore(Context context) {
        prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public synchronized List<Computer> all() {
        List<Computer> out = new ArrayList<>();
        try {
            JSONArray a = new JSONArray(prefs.getString(KEY, "[]"));
            for (int i = 0; i < a.length(); i++) {
                JSONObject o = a.getJSONObject(i);
                out.add(new Computer(o.getString("name"), o.getString("u"), o.getString("fp"), o.getString("t")));
            }
        } catch (JSONException e) {
            // damaged: start over
        }
        return out;
    }

    public synchronized Computer find(String url) {
        for (Computer c : all()) {
            if (c.url.equals(url)) {
                return c;
            }
        }
        return null;
    }

    /** Saves the computer, replacing one at the same address. */
    public synchronized void save(Computer computer) {
        List<Computer> list = all();
        List<Computer> next = new ArrayList<>();
        next.add(computer);
        for (Computer c : list) {
            if (!Origins.same(c.url, computer.url)) {
                next.add(c);
            }
        }
        write(next);
    }

    public synchronized void forget(String url) {
        List<Computer> next = new ArrayList<>();
        for (Computer c : all()) {
            if (!c.url.equals(url)) {
                next.add(c);
            }
        }
        write(next);
    }

    private void write(List<Computer> list) {
        JSONArray a = new JSONArray();
        try {
            for (Computer c : list) {
                a.put(new JSONObject().put("name", c.name).put("u", c.url).put("fp", c.fingerprint).put("t", c.token));
            }
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
        prefs.edit().putString(KEY, a.toString()).apply();
    }
}
