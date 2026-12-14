package com.thomassidor.panelkeeper.agent

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.thomassidor.panelkeeper.BuildConfig
import com.thomassidor.panelkeeper.admin.Policies
import com.thomassidor.panelkeeper.core.Agent
import com.thomassidor.panelkeeper.core.AgentListener
import com.thomassidor.panelkeeper.core.AgentOptions
import com.thomassidor.panelkeeper.core.Credentials
import com.thomassidor.panelkeeper.core.Status
import com.thomassidor.panelkeeper.core.runPosted
import com.thomassidor.panelkeeper.kiosk.Kiosk
import java.io.File
import kotlinx.serialization.json.JsonObject

/** Everything the app has one of. Lives as long as the process. */
@SuppressLint("StaticFieldLeak") // the application context only
object Panel {
    const val TAG = "panelkeeper"

    lateinit var context: Context
        private set
    lateinit var store: Store
        private set
    lateinit var policies: Policies
        private set

    val kiosk = Kiosk()
    val main = Handler(Looper.getMainLooper())

    @Volatile
    var agent: Agent? = null
        private set

    fun init(app: Context) {
        context = app
        store = Store(app)
        policies = Policies(app, store)
    }

    /** After provisioning: policies that don't wait for the controller. */
    fun setUp() {
        policies.applyBase().forEach { Log.w(TAG, "policy failed: $it") }
    }

    /**
     * Opens the kiosk the way the home button does. Naming the activity instead would get a
     * second one next to Android's home screen, and unlocking one leaves the other locked.
     */
    fun launchKiosk() {
        val intent = Intent(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_HOME)
            .setPackage(context.packageName)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(intent) }.onFailure { Log.e(TAG, "can't open the kiosk", it) }
    }

    /** The setup code the agent is enrolling with; null once it has credentials. */
    private var enrollingWith: Bootstrap? = null

    /** Shown until the app restarts: the credentials weren't saved, so a restart loses them. */
    @Volatile
    private var unsaved: Pair<String, String>? = null

    /** Shows [unsaved], or no status if there's nothing to say. */
    private fun showUnsaved() = unsaved.let { kiosk.showStatus(it?.first, it?.second.orEmpty()) }

    /**
     * Starts the agent once the tablet has something to connect with. An agent that is still
     * enrolling makes way for another setup code saved meanwhile (by dev-provision.sh, after a
     * wrong one), as Android may keep the process running between the two.
     */
    @Synchronized
    fun startAgent() {
        agent?.let { running ->
            val bootstrap = enrollingWith?.let { store.bootstrap }
            if (bootstrap == null || bootstrap == enrollingWith || store.credentials != null) return
            Log.i(TAG, "a new setup code was saved; starting again with it")
            running.stop()
            agent = null
        }
        val credentials = store.credentials
        val bootstrap = store.bootstrap
        if (credentials == null && bootstrap == null) {
            if (store.credentialsLost) {
                kiosk.showStatus(
                    "Set up again",
                    "This tablet can't read its saved keys. Remove the panel in the controller, factory reset the tablet, then add it again."
                )
            } else {
                kiosk.showStatus("Not set up", "Factory reset the tablet, then scan a setup code from the controller.")
            }
            return
        }
        enrollingWith = if (credentials == null) bootstrap else null
        kiosk.showStatus(null, "")
        val listener = object : AgentListener {
            override fun onEnrolled(credentials: Credentials) {
                // The setup code is spent, so a failure here can't be fixed by trying again: the
                // agent keeps the credentials until the app restarts, which loses them.
                if (store.writeCredentials(credentials)) {
                    store.writeBootstrap(null)
                } else {
                    unsaved = "Panel not saved" to
                        "This tablet couldn't save its keys, so it will need to be set up again after a restart."
                    showUnsaved()
                }
                synchronized(this@Panel) { enrollingWith = null }
            }

            override fun onConfig(config: JsonObject, version: Int) {
                store.config = config to version
            }

            override fun onStatus(status: Status, detail: String) = when (status) {
                Status.ENROLL_FAILED -> kiosk.showStatus("Setup failed", detail)
                Status.NOT_REGISTERED -> kiosk.showStatus("Panel not registered", "The controller doesn't know this tablet.")
                Status.UPDATE_REQUIRED -> kiosk.showStatus("Update required", detail)
                else -> showUnsaved()
            }

            override fun onLog(line: String) {
                Log.i(TAG, line)
            }
        }
        // The URL and name only matter for enrolling; after that there are credentials.
        val options = AgentOptions(
            controllerUrl = bootstrap?.controllerUrl.orEmpty(),
            name = bootstrap?.name ?: "tablet",
            enrollmentToken = bootstrap?.enrollmentToken,
            credentials = credentials,
            config = store.config,
            allowPlainHttp = BuildConfig.DEBUG,
            updateDir = File(context.noBackupFilesDir, "update")
        )
        agent = Agent(AndroidDriver(context), options, listener).also { it.start() }
    }

    /**
     * Runs [action] on the main thread and waits for it. After 8 s it gives up, and an action
     * still queued by then never runs.
     */
    fun <T> onMain(action: () -> T): T {
        if (Looper.myLooper() == Looper.getMainLooper()) return action()
        return runPosted({ main.post(it) }, 8000, action)
    }
}
