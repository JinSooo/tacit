package top.jinso.tacit.audio

import android.app.AppOpsManager
import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.data.CaptureState

class MicrophonePermissionTest {
    @Test fun firstObservationDenialAndRegrantAreDistinct() {
        assertEquals(CaptureState.UNDETERMINED, microphonePermission(false, false, null))
        assertEquals(CaptureState.DENIED, microphonePermission(false, true, null))
        assertEquals(CaptureState.GRANTED, microphonePermission(true, true, AppOpsManager.MODE_ALLOWED))
        assertEquals(CaptureState.DENIED, microphonePermission(true, true, AppOpsManager.MODE_IGNORED))
        assertEquals(CaptureState.GRANTED, microphonePermission(true, true, AppOpsManager.MODE_FOREGROUND))
        assertEquals(CaptureState.UNKNOWN, microphonePermission(true, true, null))
    }
}
