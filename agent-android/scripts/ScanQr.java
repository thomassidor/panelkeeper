import android.content.ComponentName;
import android.content.Intent;
import android.os.IBinder;
import android.os.PersistableBundle;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.Iterator;
import org.json.JSONObject;

/**
 * Hands the JSON of a setup QR code to Android the way its QR scanner does. `am start` can't: the
 * admin extras are a bundle. emulator-qr.ts runs it on an emulator, as root, with app_process.
 */
public class ScanQr {
    public static void main(String[] args) throws Exception {
        String json = new String(Files.readAllBytes(Paths.get(args[0])), StandardCharsets.UTF_8);
        Intent intent =
                new Intent("android.app.action.PROVISION_MANAGED_DEVICE_FROM_TRUSTED_SOURCE")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        .putExtra("android.app.extra.PROVISIONING_TRIGGER", 2) // a QR code
                        // Without Google's own setup app, which the emulator can't update.
                        .putExtra("android.app.extra.PROVISIONING_ALLOW_OFFLINE", true);
        JSONObject qr = new JSONObject(json);
        for (Iterator<String> keys = qr.keys(); keys.hasNext(); ) {
            String key = keys.next();
            Object value = qr.get(key);
            if (value instanceof JSONObject) {
                JSONObject from = (JSONObject) value;
                PersistableBundle bundle = new PersistableBundle();
                for (Iterator<String> names = from.keys(); names.hasNext(); ) {
                    String name = names.next();
                    bundle.putString(name, from.getString(name));
                }
                intent.putExtra(key, bundle);
            } else if (value instanceof Boolean) {
                intent.putExtra(key, (Boolean) value);
            } else if (key.endsWith("_COMPONENT_NAME")) {
                intent.putExtra(key, ComponentName.unflattenFromString((String) value));
            } else {
                intent.putExtra(key, (String) value);
            }
        }
        // None of this has a public API. First, Android looks again whether the setup wizard is done.
        Object binder =
                Class.forName("android.os.ServiceManager")
                        .getMethod("getService", String.class)
                        .invoke(null, "device_policy");
        Object policy =
                Class.forName("android.app.admin.IDevicePolicyManager$Stub")
                        .getMethod("asInterface", IBinder.class)
                        .invoke(null, binder);
        try {
            policy.getClass().getMethod("forceUpdateUserSetupComplete", int.class).invoke(policy, 0);
        } catch (NoSuchMethodException e) {
            policy.getClass().getMethod("forceUpdateUserSetupComplete").invoke(policy); // Android 9 and 10
        }
        // Then what `am` calls.
        Object am = Class.forName("android.app.ActivityManager").getMethod("getService").invoke(null);
        for (Method m : am.getClass().getMethods()) {
            if (!m.getName().equals("startActivityWithFeature")) continue;
            try {
                Object result =
                        m.invoke(
                                am, null, "com.android.shell", null, intent, null, null, null, 0, 0,
                                null, null);
                System.out.println("started: " + result);
                return;
            } catch (InvocationTargetException e) {
                throw new Exception(e.getCause());
            }
        }
        for (Method m : am.getClass().getMethods()) {
            // Android 9 and 10
            if (!m.getName().equals("startActivity") || m.getParameterCount() != 10) continue;
            try {
                System.out.println("started: " + m.invoke(am, null, "com.android.shell", intent, null, null, null, 0, 0, null, null));
                return;
            } catch (InvocationTargetException e) {
                throw new Exception(e.getCause());
            }
        }
        throw new Exception("this Android has no startActivity to call");
    }
}
