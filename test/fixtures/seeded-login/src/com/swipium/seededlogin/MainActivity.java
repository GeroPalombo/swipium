package com.swipium.seededlogin;

import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

/** A login, a home and a details screen, with one bug chosen at build time (see README.md). */
public class MainActivity extends Activity {
    private static final String EMAIL = "qa@example.com";
    private static final String PASSWORD = "Passw0rd-XYZ";

    private final Handler handler = new Handler(Looper.getMainLooper());
    private String variant;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        variant = readVariant();
        if (variant.equals("crash-launch")) throw new IllegalStateException("seeded crash at launch");
        showLogin();
    }

    private String readVariant() {
        try {
            return getPackageManager()
                    .getApplicationInfo(getPackageName(), PackageManager.GET_META_DATA)
                    .metaData.getString("variant", "healthy");
        } catch (PackageManager.NameNotFoundException e) {
            throw new IllegalStateException(e);
        }
    }

    private void showLogin() {
        LinearLayout screen = newScreen("Log in");
        EditText email = addField(screen, R.id.email, "Email", InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        EditText password = addField(screen, R.id.password, "Password", InputType.TYPE_TEXT_VARIATION_PASSWORD);
        TextView error = new TextView(this);
        error.setId(R.id.error);
        addButton(screen, R.id.login, "Log in", v -> submit(screen, email, password, error));
        screen.addView(error);
    }

    private void submit(LinearLayout screen, EditText email, EditText password, TextView error) {
        if (variant.equals("dead")) return; // the seeded bug: the button does nothing
        ProgressBar spinner = new ProgressBar(this);
        screen.addView(spinner);
        if (variant.equals("spinner")) return; // the seeded bug: the answer never comes
        handler.postDelayed(() -> {
            screen.removeView(spinner);
            boolean valid = EMAIL.equals(email.getText().toString().trim())
                    && PASSWORD.equals(password.getText().toString());
            if (valid) showHome();
            else error.setText("Invalid email or password");
        }, variant.equals("slow") ? 6000 : 300);
    }

    private void showHome() {
        LinearLayout screen = newScreen(variant.equals("welcome") ? "Welcome back" : "Inbox");
        if (!variant.equals("welcome")) addText(screen, "Next meeting: 10:00");
        addButton(screen, R.id.details, "Details", v -> showDetails());
        addButton(screen, R.id.logout, "Log out", v -> showLogin());
    }

    private void showDetails() {
        if (variant.equals("crash-details")) throw new IllegalStateException("seeded crash on the second screen");
        LinearLayout screen = newScreen("Details");
        addText(screen, "Nothing to see here");
        addButton(screen, View.generateViewId(), "Go home", v -> showHome());
    }

    private LinearLayout newScreen(String title) {
        LinearLayout screen = new LinearLayout(this);
        screen.setOrientation(LinearLayout.VERTICAL);
        screen.setFitsSystemWindows(true);
        setContentView(screen);
        addText(screen, title).setTextSize(28);
        return screen;
    }

    private TextView addText(LinearLayout screen, String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setPadding(48, 48, 48, 48);
        screen.addView(view);
        return view;
    }

    private EditText addField(LinearLayout screen, int id, String hint, int variation) {
        EditText field = new EditText(this);
        field.setId(id);
        field.setHint(hint);
        field.setSingleLine(true);
        field.setInputType(InputType.TYPE_CLASS_TEXT | variation);
        screen.addView(field);
        return field;
    }

    private void addButton(LinearLayout screen, int id, String text, View.OnClickListener onClick) {
        Button button = new Button(this);
        button.setId(id);
        button.setText(text);
        button.setAllCaps(false);
        button.setOnClickListener(onClick);
        screen.addView(button);
    }
}
