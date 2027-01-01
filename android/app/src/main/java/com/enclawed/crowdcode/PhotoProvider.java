package com.enclawed.crowdcode;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.util.UUID;

/**
 * Where the camera app writes a photo taken for the page: one file per photo in the app's
 * cache, reachable only through a URI the app grants for that one capture (not exported).
 */
public class PhotoProvider extends ContentProvider {
    static final String AUTHORITY = "com.enclawed.crowdcode.photos";
    private static final long DAY_MS = 24L * 60 * 60 * 1000;

    private static File dir(Context context) {
        return new File(context.getCacheDir(), "photos");
    }

    /** A new, empty photo's URI (and old photos cleaned up). */
    static Uri newPhoto(Context context) {
        File d = dir(context);
        if (!d.isDirectory() && !d.mkdirs()) {
            return null;
        }
        File[] old = d.listFiles();
        if (old != null) {
            long now = System.currentTimeMillis();
            for (File f : old) {
                if (now - f.lastModified() > DAY_MS) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                }
            }
        }
        String name = "photo-" + UUID.randomUUID() + ".jpg";
        return new Uri.Builder().scheme("content").authority(AUTHORITY).appendPath(name).build();
    }

    static boolean hasContent(Context context, Uri uri) {
        File f = file(context, uri);
        return f != null && f.length() > 0;
    }

    private static File file(Context context, Uri uri) {
        String name = uri.getLastPathSegment();
        if (name == null || !name.matches("photo-[0-9a-f-]{36}\\.jpg") || uri.getPathSegments().size() != 1) {
            return null;
        }
        return new File(dir(context), name);
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = file(getContext(), uri);
        if (f == null) {
            throw new FileNotFoundException(uri.toString());
        }
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.parseMode(mode));
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File f = file(getContext(), uri);
        if (f == null) {
            return null;
        }
        String[] cols = projection == null ? new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : projection;
        MatrixCursor c = new MatrixCursor(cols, 1);
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) {
                row[i] = f.getName();
            } else if (OpenableColumns.SIZE.equals(cols[i])) {
                row[i] = f.length();
            }
        }
        c.addRow(row);
        return c;
    }

    @Override
    public String getType(Uri uri) {
        return "image/jpeg";
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException();
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        File f = file(getContext(), uri);
        return f != null && f.delete() ? 1 : 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException();
    }
}
