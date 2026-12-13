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
import com.thomassidor.panelkeeper.kiosk.Kiosk
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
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

    /** Starts the agent once the tablet has something to connect with. */
    @Synchronized
    fun startAgent() {
        if (agent != null) return
        val credentials = store.credentials
        val bootstrap = store.bootstrap
        if (credentials == null && bootstrap == null) {
            kiosk.showStatus("Not set up", "Factory reset the tablet, then scan an enrollment code from the controller.")
            return
        }
        kiosk.showStatus(null, "")
        val listener = object : AgentListener {
            override fun onEnrolled(credentials: Credentials) {
                store.credentials = credentials
                store.bootstrap = null
            }

            override fun onConfig(config: JsonObject, version: Int) {
                store.config = config to version
            }

            override fun onStatus(status: Status, detail: String) = when (status) {
                Status.ENROLL_FAILED -> kiosk.showStatus("Enrollment failed", detail)
                Status.NOT_REGISTERED -> kiosk.showStatus("Device not registered", "The controller doesn't know this tablet.")
                Status.UPDATE_REQUIRED -> kiosk.showStatus("Update required", detail)
                else -> kiosk.showStatus(null, "")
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

    /** Runs [action] on the main thread and waits for it. */
    fun <T> onMain(action: () -> T): T {
        if (Looper.myLooper() == Looper.getMainLooper()) return action()
        var result: Result<T>? = null
        val done = CountDownLatch(1)
        main.post {
            result = runCatching(action)
            done.countDown()
        }
        check(done.await(8, TimeUnit.SECONDS)) { "the app is not responding" }
        return result!!.getOrThrow()
    }
}
