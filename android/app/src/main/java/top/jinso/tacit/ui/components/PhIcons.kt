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
    val Copy: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_copy)
    val Share: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_share_network)
    val Lock: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_lock)
    val Export: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_upload_simple)
    val Import: ImageVector @Composable get() = ImageVector.vectorResource(R.drawable.ph_download_simple)
}
