package top.jinso.tacit.ui.components

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import top.jinso.tacit.R

/**
 * The interface icons, drawn from Phosphor (regular) like the Mac app. In the usual 24dp box the stroke is 1.5dp
 * and the glyph about 19dp, so a row of them lines up and matches the source icons beside them.
 */
internal object PhIcons {
    val Computer: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_computer)
    val Text: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_text)
    val Wave: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_wave)
    val UserSound: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_user_sound)
    val More: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_dots_three)
    val Phone: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_phone)
    val Add: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_add)
    val Ask: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_ask)
    val Attach: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_attach)
    val Send: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_share)
    val MicrophoneFill: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_microphone)
    val Microphone: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_microphone)
    val PhoneCall: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_phone_call)
    val Subtitles: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_subtitles)
    val Sparkle: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_sparkle)
    val Pulse: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_pulse)
    val Timer: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_timer)
    val Broom: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_broom)
    val CloudArrowUp: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_cloud_arrow_up)
    val Archive: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_archive)
    val ClockCounterClockwise: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_clock_counter_clockwise)
    val CircleHalf: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_circle_half)
    val ArrowsClockwise: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_arrows_clockwise)
    val Devices: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_devices)
    val Search: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_magnifying_glass)
    val Settings: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_gear_six)
    val Back: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_arrow_left)
    val Previous: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_caret_left)
    val Next: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_caret_right)
    val Down: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_caret_down)
    val Close: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_x)
    val Check: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_check)
    val Problem: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_warning_circle)
    val Play: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_play)
    val Pause: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_pause)
    val Stop: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_stop)
    val Copy: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.mobile_copy)
    val Share: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_share_network)
    val Lock: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_lock)
    val Export: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_upload_simple)
    val Import: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_download_simple)
}
