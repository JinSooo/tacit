package top.jinso.tacit

import android.os.Bundle
import android.content.Context
import top.jinso.tacit.i18n.AppLocale
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import top.jinso.tacit.ui.TacitRoot
import top.jinso.tacit.ui.ProvideUiLocalization
import top.jinso.tacit.ui.rememberTimelineClock

class MainActivity : ComponentActivity() {
    override fun attachBaseContext(newBase: Context) = super.attachBaseContext(AppLocale.wrapLegacy(newBase))

    private val resumed = mutableStateOf(0)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState); enableEdgeToEdge()
        val app = application as TacitApp
        setContent {
            val timeline by app.sync.timelineSnapshots.collectAsState()
            val clock = rememberTimelineClock(resumed.value, timeline.days)
            ProvideUiLocalization(clock.zone) { TacitRoot(app, resumed.value, timeline, clock) }
        }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.RESUMED) {
                app.sync.catchUp.foreground = true
                try {
                    app.sync.refreshTimeline(foreground = true)
                    while (true) {
                        delay(app.sync.timelineRefreshDelay())
                        app.sync.refreshTimeline()
                    }
                } finally {
                    app.sync.catchUp.foreground = false
                }
            }
        }
    }
    override fun onResume() {
        super.onResume()
        (application as TacitApp).captureState.sample(this)
        resumed.value++
    }
}
