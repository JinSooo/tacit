package top.jinso.tacit

import android.os.Bundle
import android.content.Context
import android.content.Intent
import top.jinso.tacit.i18n.AppLocale
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import top.jinso.tacit.ui.applyTacitBars
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import top.jinso.tacit.ui.TacitRoot
import top.jinso.tacit.ui.ProvideUiLocalization
import top.jinso.tacit.ui.rememberTimelineClock
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.CallTrial

class MainActivity : ComponentActivity() {
    override fun attachBaseContext(newBase: Context) = super.attachBaseContext(AppLocale.wrapLegacy(newBase))

    private val resumed = mutableIntStateOf(0)
    private val openConnection = mutableStateOf(false)
    internal var callTrialOpen by mutableStateOf(false)

    internal companion object {
        const val OPEN_CONNECTION = "top.jinso.tacit.OPEN_CONNECTION"
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) openConnection.value = intent.getBooleanExtra(OPEN_CONNECTION, false)
        callTrialOpen = savedInstanceState?.getBoolean("callTrialOpen") ?: CallTrial.opensRecovery(intent)
        val app = application as TacitApp
        applyTacitBars(app.prefs.appearance.value.mode.dark)
        setContent {
            val timeline by app.sync.timelineSnapshots.collectAsState()
            val clock = rememberTimelineClock(resumed.intValue, timeline.days)
            ProvideUiLocalization(clock.zone) {
                TacitRoot(app, resumed.intValue, timeline, clock, openConnection.value) { openConnection.value = false }
            }
        }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.RESUMED) {
                app.sync.catchUp.foreground = true
                AudioRuntime.watched = true
                try {
                    app.sync.refreshTimeline(foreground = true)
                    while (true) {
                        delay(app.sync.timelineRefreshDelay())
                        app.sync.refreshTimeline()
                    }
                } finally {
                    app.sync.catchUp.foreground = false
                    AudioRuntime.watched = false
                }
            }
        }
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.getBooleanExtra(OPEN_CONNECTION, false)) openConnection.value = true
        if (CallTrial.opensRecovery(intent)) callTrialOpen = true
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("callTrialOpen", callTrialOpen)
        super.onSaveInstanceState(outState)
    }

    override fun onResume() {
        super.onResume()
        CallTrial.onResume()
        (application as TacitApp).captureState.sample(this)
        resumed.intValue++
    }
}
