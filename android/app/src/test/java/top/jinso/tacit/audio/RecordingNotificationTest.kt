package top.jinso.tacit.audio

import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.R

class RecordingNotificationTest {
    @Test fun notificationDistinguishesStartingRecordingAndPlaybackPause() {
        assertEquals(R.string.recording_notification_starting, recordingNotificationTitle(false, false, false))
        assertEquals(R.string.recording_notification_title, recordingNotificationTitle(true, false, false))
        assertEquals(R.string.recording_notification_paused, recordingNotificationTitle(true, false, true))
    }

    @Test fun microphoneInUseTakesPriorityOverPlaybackPause() {
        assertEquals(R.string.recording_notification_mic_busy, recordingNotificationTitle(true, true, false))
        assertEquals(R.string.recording_notification_mic_busy, recordingNotificationTitle(true, true, true))
    }
}
